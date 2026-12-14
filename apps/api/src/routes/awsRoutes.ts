import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AwsConnection } from '@connect-ai/shared';
import { env } from '../config/env.js';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { supabase } from '../lib/supabase.js';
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

interface AwsConnectionRow {
  id: string;
  user_id: string;
  external_id: string;
  aws_account_id: string | null;
  iam_role_arn: string | null;
  aws_region: string;
  status: AwsConnection['status'];
}

interface ContactCenterRow {
  id: string;
  status: string;
  instance_alias: string;
  connect_instance_id: string | null;
  access_url: string | null;
  claimed_phone_number: string | null;
  updated_at: string;
}

const toAwsConnection = (row: AwsConnectionRow): AwsConnection => ({
  id: row.id,
  userId: row.user_id,
  externalId: row.external_id,
  awsAccountId: row.aws_account_id ?? undefined,
  iamRoleArn: row.iam_role_arn ?? undefined,
  awsRegion: row.aws_region,
  status: row.status,
});

const toContactCenterSummary = (row: ContactCenterRow) => ({
  id: row.id,
  status: row.status,
  instanceAlias: row.instance_alias,
  connectInstanceId: row.connect_instance_id,
  accessUrl: row.access_url,
  claimedPhoneNumber: row.claimed_phone_number,
  updatedAt: row.updated_at,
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
    connection.external_id,
    region,
  );

  const { data, error } = await supabase
    .from('aws_connections')
    .update({
      iam_role_arn: roleArn,
      aws_account_id: accountIdFromRoleArn(roleArn),
      aws_region: region,
      status: validation.hasPermissions ? 'VERIFIED' : 'INVALID_PERMISSIONS',
      last_checked_at: new Date().toISOString(),
    })
    .eq('id', connection.id)
    .select('*')
    .single<AwsConnectionRow>();

  if (error) {
    throw new Error(`Failed to update aws_connections: ${error.message}`);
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

    const { data, error } = await supabase
      .from('aws_connections')
      .upsert(
        {
          user_id: req.user!.id,
          external_id: externalId,
          aws_region: region,
          aws_account_id: null,
          iam_role_arn: null,
          last_checked_at: null,
          status: 'PENDING_SYNC',
        },
        { onConflict: 'user_id' },
      )
      .select('*')
      .single<AwsConnectionRow>();

    if (error) {
      throw new Error(`Failed to initialise onboarding: ${error.message}`);
    }

    res.status(200).json({
      connection: toAwsConnection(data),
      quickCreateUrl: buildQuickCreateUrl(externalId, region),
    });
  },
);

// Called by the customer's CloudFormation custom resource, so it is not behind user auth.
// The unguessable ExternalId is the shared secret that authorises the request.
awsRouter.post('/webhook', async (req: Request, res: Response) => {
  const body = parseBody(webhookSchema, req, res);
  if (!body) return;

  const { data: connection, error } = await supabase
    .from('aws_connections')
    .select('*')
    .eq('external_id', body.externalId)
    .maybeSingle<AwsConnectionRow>();

  if (error) {
    throw new Error(`Failed to look up aws_connections: ${error.message}`);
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
    body.region ?? connection.aws_region,
  );
  res.status(200).json(result);
});

awsRouter.post(
  '/manual-sync',
  requireVerifiedUser,
  async (req: Request, res: Response) => {
    const body = parseBody(manualSyncSchema, req, res);
    if (!body) return;

    const { data: connection, error } = await supabase
      .from('aws_connections')
      .select('*')
      .eq('user_id', req.user!.id)
      .maybeSingle<AwsConnectionRow>();

    if (error) {
      throw new Error(`Failed to load aws_connections: ${error.message}`);
    }
    if (!connection) {
      res.status(409).json({ code: 'ONBOARDING_NOT_STARTED' });
      return;
    }

    const result = await verifyAndPersist(
      connection,
      body.roleArn,
      body.region ?? connection.aws_region,
    );
    res.status(200).json(result);
  },
);

awsRouter.get(
  '/status',
  requireVerifiedUser,
  async (req: Request, res: Response) => {
    const userId = req.user!.id;

    const { data: connection, error: connectionError } = await supabase
      .from('aws_connections')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle<AwsConnectionRow>();

    if (connectionError) {
      throw new Error(`Failed to load aws_connections: ${connectionError.message}`);
    }

    const { data: contactCenter, error: contactCenterError } = await supabase
      .from('contact_centers')
      .select(
        'id, status, instance_alias, connect_instance_id, access_url, claimed_phone_number, updated_at',
      )
      .eq('user_id', userId)
      .maybeSingle<ContactCenterRow>();

    if (contactCenterError) {
      throw new Error(`Failed to load contact_centers: ${contactCenterError.message}`);
    }

    res.status(200).json({
      connection: connection ? toAwsConnection(connection) : null,
      contactCenter: contactCenter ? toContactCenterSummary(contactCenter) : null,
    });
  },
);
