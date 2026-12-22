import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AwsConnection } from '@connect-ai/shared';
import type { AwsConnection as AwsConnectionRow } from '@prisma/client';
import { env } from '../config/env.js';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { prisma } from '../lib/prisma.js';
import { validateCustomerAwsAccess } from '../services/awsStsService.js';

const ROLE_ARN_PATTERN = /^arn:aws[a-zA-Z-]*:iam::(\d{12}):role\/.+$/;
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d$/;

const roleArnSchema = z.string().regex(ROLE_ARN_PATTERN);
const regionSchema = z.string().regex(REGION_PATTERN);

const initOnboardingSchema = z.object({
  region: regionSchema.optional(),
});

const webhookSchema = z.object({
  externalId: z.uuid(),
  roleArn: roleArnSchema,
  awsAccountId: z
    .string()
    .regex(/^\d{12}$/)
    .optional(),
  region: regionSchema.optional(),
});

const manualSyncSchema = z.object({
  roleArn: roleArnSchema,
  region: regionSchema.optional(),
});

interface ContactCenterRow {
  id: string;
  status: string;
  instanceAlias: string;
  connectInstanceId: string | null;
  accessUrl: string | null;
  claimedPhoneNumber: string | null;
  updatedAt: Date;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const toAwsConnection = (row: AwsConnectionRow): AwsConnection => ({
  id: row.id,
  userId: row.userId,
  externalId: row.externalId,
  awsAccountId: row.awsAccountId ?? undefined,
  iamRoleArn: row.iamRoleArn ?? undefined,
  awsRegion: row.awsRegion,
  status: row.status as AwsConnection['status'],
});

const toContactCenterSummary = (row: ContactCenterRow) => ({
  id: row.id,
  status: row.status,
  instanceAlias: row.instanceAlias,
  connectInstanceId: row.connectInstanceId,
  accessUrl: row.accessUrl,
  claimedPhoneNumber: row.claimedPhoneNumber,
  updatedAt: row.updatedAt,
});

function buildQuickCreateUrl(externalId: string, region: string): string {
  const webhookUrl = `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/api/aws/webhook`;
  const params = new URLSearchParams({
    templateURL: env.CFN_TEMPLATE_S3_URL,
    stackName: 'connect-ai-onboarding',
    param_ExternalId: externalId,
    param_PlatformAccountId: env.PLATFORM_AWS_ACCOUNT_ID,
    param_WebhookUrl: webhookUrl,
  });
  return `https://console.aws.amazon.com/cloudformation/home?region=${region}#/stacks/create/review?${params.toString()}`;
}

function accountIdFromRoleArn(roleArn: string): string {
  const match = ROLE_ARN_PATTERN.exec(roleArn);
  if (!match) {
    throw new Error('Invalid role ARN');
  }
  return match[1];
}

async function verifyAndPersist(
  connection: AwsConnectionRow,
  roleArn: string,
  region: string,
) {
  const validation = await validateCustomerAwsAccess(
    roleArn,
    connection.externalId,
    region,
  );

  const awsAccountId = accountIdFromRoleArn(roleArn);
  let data: AwsConnectionRow;
  try {
    // Throws if the row is missing, matching the previous single() error behaviour.
    data = await prisma.awsConnection.update({
      where: { id: connection.id },
      data: {
        iamRoleArn: roleArn,
        awsAccountId,
        awsRegion: region,
        status: validation.hasPermissions ? 'VERIFIED' : 'INVALID_PERMISSIONS',
        lastCheckedAt: new Date(),
      },
    });
  } catch (err) {
    throw new Error(`Failed to update aws_connections: ${messageOf(err)}`);
  }

  return {
    connection: toAwsConnection(data),
    existingInstances: validation.existingInstances,
    validationError: validation.error,
  };
}

function parseBody<T extends z.ZodType>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    res.status(400).json({
      code: 'INVALID_REQUEST',
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return undefined;
  }
  return result.data;
}

export const awsRouter = Router();

awsRouter.post(
  '/init-onboarding',
  requireVerifiedUser,
  async (req: Request, res: Response) => {
    const body = parseBody(initOnboardingSchema, req, res);
    if (!body) return;

    const region = body.region ?? 'us-east-1';
    const externalId = randomUUID();

    const values = {
      userId: req.user!.id,
      externalId,
      awsRegion: region,
      awsAccountId: null,
      iamRoleArn: null,
      lastCheckedAt: null,
      status: 'PENDING_SYNC',
    };

    let connection: AwsConnectionRow;
    try {
      connection = await prisma.awsConnection.upsert({
        where: { userId: req.user!.id },
        create: values,
        update: values,
      });
    } catch (err) {
      throw new Error(`Failed to initialise onboarding: ${messageOf(err)}`);
    }

    res.status(200).json({
      connection: toAwsConnection(connection),
      quickCreateUrl: buildQuickCreateUrl(externalId, region),
    });
  },
);

// Returns the Quick-Create link for the existing stack without rotating the ExternalId,
// so the customer can update the IAM stack after a MISSING_IAM_PERMISSION failure.
awsRouter.get('/update-stack-url', requireVerifiedUser, async (req: Request, res: Response) => {
  let data: { externalId: string; awsRegion: string } | null;
  try {
    data = await prisma.awsConnection.findUnique({
      where: { userId: req.user!.id },
      select: { externalId: true, awsRegion: true },
    });
  } catch (err) {
    throw new Error(`Failed to load AWS connection: ${messageOf(err)}`);
  }
  if (!data) {
    res.status(404).json({ code: 'ONBOARDING_NOT_STARTED' });
    return;
  }

  res.status(200).json({ quickCreateUrl: buildQuickCreateUrl(data.externalId, data.awsRegion) });
});

// Called by the customer's CloudFormation custom resource, so it is not behind user auth.
// The unguessable ExternalId is the shared secret that authorises the request.
awsRouter.post('/webhook', async (req: Request, res: Response) => {
  const body = parseBody(webhookSchema, req, res);
  if (!body) return;

  let connection: AwsConnectionRow | null;
  try {
    connection = await prisma.awsConnection.findUnique({
      where: { externalId: body.externalId },
    });
  } catch (err) {
    throw new Error(`Failed to look up aws_connections: ${messageOf(err)}`);
  }
  if (!connection) {
    res.status(404).json({ code: 'UNKNOWN_EXTERNAL_ID' });
    return;
  }

  const roleAccountId = accountIdFromRoleArn(body.roleArn);
  if (body.awsAccountId && body.awsAccountId !== roleAccountId) {
    res.status(400).json({ code: 'ACCOUNT_MISMATCH' });
    return;
  }

  const result = await verifyAndPersist(
    connection,
    body.roleArn,
    body.region ?? connection.awsRegion,
  );
  res.status(200).json(result);
});

awsRouter.post(
  '/manual-sync',
  requireVerifiedUser,
  async (req: Request, res: Response) => {
    const body = parseBody(manualSyncSchema, req, res);
    if (!body) return;

    let connection: AwsConnectionRow | null;
    try {
      connection = await prisma.awsConnection.findUnique({
        where: { userId: req.user!.id },
      });
    } catch (err) {
      throw new Error(`Failed to load aws_connections: ${messageOf(err)}`);
    }
    if (!connection) {
      res.status(409).json({ code: 'ONBOARDING_NOT_STARTED' });
      return;
    }

    const result = await verifyAndPersist(
      connection,
      body.roleArn,
      body.region ?? connection.awsRegion,
    );
    res.status(200).json(result);
  },
);

awsRouter.get(
  '/status',
  requireVerifiedUser,
  async (req: Request, res: Response) => {
    const userId = req.user!.id;

    let connection: AwsConnectionRow | null;
    try {
      connection = await prisma.awsConnection.findUnique({
        where: { userId },
      });
    } catch (err) {
      throw new Error(`Failed to load aws_connections: ${messageOf(err)}`);
    }

    let contactCenter: ContactCenterRow | null;
    try {
      contactCenter = await prisma.contactCenter.findFirst({
        where: { userId },
        select: {
          id: true,
          status: true,
          instanceAlias: true,
          connectInstanceId: true,
          accessUrl: true,
          claimedPhoneNumber: true,
          updatedAt: true,
        },
      });
    } catch (err) {
      throw new Error(`Failed to load contact_centers: ${messageOf(err)}`);
    }

    res.status(200).json({
      connection: connection ? toAwsConnection(connection) : null,
      contactCenter: contactCenter ? toContactCenterSummary(contactCenter) : null,
    });
  },
);
