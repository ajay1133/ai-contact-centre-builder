import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  DiagnosticReportSchema,
  RevealCredentialsResponseSchema,
  type ProvisioningJob,
  type ProvisioningJobType,
  type RevealCredentialsResponse,
} from '@connect-ai/shared';
import { CompilableBlueprintSchema } from '@connect-ai/shared';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { decryptSecret } from '../lib/secretBox.js';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { consumeProvisioningSecrets } from '../lib/provisioningSecrets.js';
import { sendProvisioningMessage } from '../lib/queue.js';
import { validateCustomerAwsAccess } from '../services/awsStsService.js';
import type { ProvisioningPayload } from '../workers/provisioningWorker.js';

const startSchema = z.object({
  sessionId: z.uuid(),
  action: z.enum(['CREATE', 'RECREATE']),
});

const jobIdParamSchema = z.object({
  jobId: z.uuid(),
});

/** Statuses that own the connection's single in-flight slot. Mirrors the partial unique index in migration 004. */
const ACTIVE_STATUSES = ['QUEUED', 'RUNNING', 'DIAGNOSING', 'AUTO_FIXING'] as const;
/** Statuses the founder can resume from. FAILED is only resumable when a diagnosis was recorded. */
const RESUMABLE_STATUSES = ['NEEDS_USER_ACTION', 'FAILED'] as const;

const jobSelect = {
  id: true,
  awsConnectionId: true,
  chatSessionId: true,
  jobType: true,
  status: true,
  currentStep: true,
  progressPercent: true,
  provisionedArtifacts: true,
  errorMessage: true,
  diagnosticReport: true,
  retryCount: true,
} as const;

interface JobRow {
  id: string;
  awsConnectionId: string;
  chatSessionId: string | null;
  jobType: ProvisioningJobType;
  status: ProvisioningJob['status'];
  currentStep: string;
  progressPercent: number;
  provisionedArtifacts: Record<string, unknown> | null;
  errorMessage: string | null;
  diagnosticReport: unknown | null;
  retryCount: number;
}

interface ConnectionRow {
  id: string;
  externalId: string;
  iamRoleArn: string | null;
  awsRegion: string;
  status: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function withDbError<T>(context: string, query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (err) {
    throw new Error(`${context}: ${errorMessage(err)}`);
  }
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

function toJob(row: JobRow): ProvisioningJob {
  const report = row.diagnosticReport ? DiagnosticReportSchema.safeParse(row.diagnosticReport) : null;
  return {
    id: row.id,
    jobType: row.jobType,
    status: row.status,
    currentStep: row.currentStep,
    progressPercent: row.progressPercent,
    provisionedArtifacts: row.provisionedArtifacts ?? {},
    errorMessage: row.errorMessage ?? undefined,
    diagnosticReport: report?.success ? report.data : undefined,
    retryCount: row.retryCount,
  };
}

/**
 * Returns each temporary password exactly once. The consume function overwrites the stored
 * ciphertext, so a second call finds nothing and the passwords cannot be recovered.
 */
async function revealTempPasswords(job: JobRow): Promise<RevealCredentialsResponse | null> {
  const secrets = await withDbError('Failed to load temporary passwords', () =>
    consumeProvisioningSecrets(job.id),
  );
  if (secrets.length === 0) {
    return null;
  }

  const passwords = new Map(secrets.map((s) => [s.username, decryptSecret(s.encryptedPassword)]));
  const artifactUsers = Array.isArray(job.provisionedArtifacts?.users)
    ? (job.provisionedArtifacts.users as Array<{ username: string; roleName: string }>)
    : [];
  const users = artifactUsers.map((user) => ({
    username: user.username,
    roleName: user.roleName,
    tempPassword: passwords.get(user.username) ?? null,
  }));
  // A password without a matching artifact entry must still be returned, so it is never lost.
  const listed = new Set(artifactUsers.map((user) => user.username));
  for (const [username, tempPassword] of passwords) {
    if (!listed.has(username)) {
      users.push({ username, roleName: 'Contact centre user', tempPassword });
    }
  }
  return { users };
}

async function loadVerifiedConnection(userId: string) {
  const data = await withDbError('Failed to load AWS connection', () =>
    prisma.awsConnection.findUnique({ where: { userId }, select: { id: true, status: true } }),
  );
  return data?.status === 'VERIFIED' ? data : null;
}

async function loadReadySession(
  userId: string,
  sessionId: string,
): Promise<{ ok: true; id: string } | { ok: false; status: number; code: string }> {
  const session = await withDbError('Failed to load chat session', () =>
    prisma.chatSession.findFirst({
      where: { id: sessionId, userId },
      select: { id: true, isApproved: true, isReadyToCompile: true, compiledFlowJson: true, latestIr: true },
    }),
  );
  if (!session) {
    return { ok: false, status: 404, code: 'SESSION_NOT_FOUND' };
  }
  if (!session.isApproved || !session.compiledFlowJson) {
    return { ok: false, status: 409, code: 'SESSION_NOT_APPROVED' };
  }
  if (!session.isReadyToCompile) {
    return { ok: false, status: 409, code: 'NOT_READY_TO_COMPILE' };
  }
  if (!CompilableBlueprintSchema.safeParse(session.latestIr).success) {
    return { ok: false, status: 409, code: 'INVALID_BLUEPRINT' };
  }
  return { ok: true, id: session.id };
}

async function loadOwnedJob(jobId: string, userId: string): Promise<JobRow | null> {
  const job = await withDbError('Failed to load provisioning job', () =>
    prisma.provisioningJob.findFirst({ where: { id: jobId, userId }, select: jobSelect }),
  );
  return job as JobRow | null;
}

async function loadConnectionById(connectionId: string, userId: string): Promise<ConnectionRow | null> {
  return withDbError('Failed to load AWS connection', () =>
    prisma.awsConnection.findFirst({
      where: { id: connectionId, userId },
      select: { id: true, externalId: true, iamRoleArn: true, awsRegion: true, status: true },
    }),
  );
}

async function loadContactCenterId(awsConnectionId: string) {
  const data = await withDbError('Failed to load contact center', () =>
    prisma.contactCenter.findUnique({ where: { awsConnectionId }, select: { id: true } }),
  );
  return data?.id ?? null;
}

async function hasActiveJob(awsConnectionId: string) {
  const data = await withDbError('Failed to check active jobs', () =>
    prisma.provisioningJob.findFirst({
      where: { awsConnectionId, status: { in: [...ACTIVE_STATUSES] } },
      select: { id: true },
    }),
  );
  return data !== null;
}

async function loadInheritableArtifacts(awsConnectionId: string, chatSessionId: string) {
  const data = await withDbError('Failed to load previous job artifacts', () =>
    prisma.provisioningJob.findFirst({
      where: {
        awsConnectionId,
        chatSessionId,
        status: { in: ['FAILED', 'NEEDS_USER_ACTION'] },
        jobType: { in: ['CREATE', 'RECREATE'] },
      },
      orderBy: { createdAt: 'desc' },
      select: { provisionedArtifacts: true },
    }),
  );
  return (data?.provisionedArtifacts ?? {}) as Record<string, unknown>;
}

async function insertJob(row: {
  userId: string;
  awsConnectionId: string;
  chatSessionId: string | null;
  jobType: ProvisioningJobType;
  artifacts: Record<string, unknown>;
}) {
  try {
    const job = await prisma.provisioningJob.create({
      data: {
        userId: row.userId,
        awsConnectionId: row.awsConnectionId,
        chatSessionId: row.chatSessionId,
        jobType: row.jobType,
        status: 'QUEUED',
        currentStep: 'QUEUED',
        progressPercent: 0,
        provisionedArtifacts: row.artifacts as Prisma.InputJsonValue,
      },
      select: jobSelect,
    });
    return { conflict: false as const, job: job as JobRow };
  } catch (err) {
    // P2002 is the unique violation from provisioning_jobs_one_active_per_connection.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { conflict: true as const };
    }
    throw new Error(`Failed to insert provisioning job: ${errorMessage(err)}`);
  }
}

async function enqueueJob(jobId: string, payload: ProvisioningPayload): Promise<boolean> {
  try {
    await sendProvisioningMessage(payload);
    return true;
  } catch (err) {
    console.error(`Failed to enqueue provisioning job ${jobId}:`, errorMessage(err));
    // Best-effort, matching the previous behaviour: a failure to mark the job is not surfaced.
    await prisma.provisioningJob
      .updateMany({
        where: { id: jobId },
        data: { status: 'FAILED', errorMessage: 'Failed to enqueue provisioning job' },
      })
      .catch(() => undefined);
    return false;
  }
}

export const provisionRouter = Router();

provisionRouter.post('/start', requireVerifiedUser, async (req: Request, res: Response) => {
  const body = parseBody(startSchema, req, res);
  if (!body) return;

  const userId = req.user!.id;
  const connection = await loadVerifiedConnection(userId);
  if (!connection) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }

  const session = await loadReadySession(userId, body.sessionId);
  if (!session.ok) {
    res.status(session.status).json({ code: session.code });
    return;
  }

  const contactCenterId = await loadContactCenterId(connection.id);
  if (body.action === 'CREATE' && contactCenterId) {
    res.status(409).json({ code: 'INSTANCE_ALREADY_EXISTS' });
    return;
  }
  if (body.action === 'RECREATE' && !contactCenterId) {
    res.status(409).json({ code: 'CONTACT_CENTER_NOT_FOUND' });
    return;
  }

  if (await hasActiveJob(connection.id)) {
    res.status(409).json({ code: 'JOB_IN_PROGRESS' });
    return;
  }

  const artifacts = await loadInheritableArtifacts(connection.id, session.id);
  const inserted = await insertJob({
    userId,
    awsConnectionId: connection.id,
    chatSessionId: session.id,
    jobType: body.action,
    artifacts,
  });
  if (inserted.conflict) {
    res.status(409).json({ code: 'JOB_IN_PROGRESS' });
    return;
  }

  const payload: ProvisioningPayload = {
    jobId: inserted.job.id,
    userId,
    awsConnectionId: connection.id,
    chatSessionId: session.id,
    action: body.action,
  };
  if (!(await enqueueJob(inserted.job.id, payload))) {
    res.status(503).json({ code: 'QUEUE_UNAVAILABLE' });
    return;
  }

  res.status(202).json(toJob(inserted.job));
});

provisionRouter.post('/delete', requireVerifiedUser, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const connection = await loadVerifiedConnection(userId);
  if (!connection) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }

  if (!(await loadContactCenterId(connection.id))) {
    res.status(404).json({ code: 'CONTACT_CENTER_NOT_FOUND' });
    return;
  }

  if (await hasActiveJob(connection.id)) {
    res.status(409).json({ code: 'JOB_IN_PROGRESS' });
    return;
  }

  const inserted = await insertJob({
    userId,
    awsConnectionId: connection.id,
    chatSessionId: null,
    jobType: 'DELETE',
    artifacts: {},
  });
  if (inserted.conflict) {
    res.status(409).json({ code: 'JOB_IN_PROGRESS' });
    return;
  }

  const payload: ProvisioningPayload = {
    jobId: inserted.job.id,
    userId,
    awsConnectionId: connection.id,
    chatSessionId: null,
    action: 'DELETE',
  };
  if (!(await enqueueJob(inserted.job.id, payload))) {
    res.status(503).json({ code: 'QUEUE_UNAVAILABLE' });
    return;
  }

  res.status(202).json(toJob(inserted.job));
});

provisionRouter.get('/jobs/:jobId', requireVerifiedUser, async (req: Request, res: Response) => {
  const params = jobIdParamSchema.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ code: 'INVALID_REQUEST' });
    return;
  }

  const job = await loadOwnedJob(params.data.jobId, req.user!.id);
  if (!job) {
    res.status(404).json({ code: 'JOB_NOT_FOUND' });
    return;
  }

  res.status(200).json(toJob(job));
});

provisionRouter.post('/jobs/:jobId/resume', requireVerifiedUser, async (req: Request, res: Response) => {
  const params = jobIdParamSchema.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ code: 'INVALID_REQUEST' });
    return;
  }

  const userId = req.user!.id;
  const job = await loadOwnedJob(params.data.jobId, userId);
  if (!job) {
    res.status(404).json({ code: 'JOB_NOT_FOUND' });
    return;
  }
  const isResumable =
    job.status === 'NEEDS_USER_ACTION' || (job.status === 'FAILED' && job.diagnosticReport !== null);
  if (!isResumable) {
    res.status(409).json({ code: 'JOB_NOT_RESUMABLE' });
    return;
  }

  // Re-check the AWS side before queueing: the founder may have fixed the IAM stack.
  const connection = await loadConnectionById(job.awsConnectionId, userId);
  if (!connection?.iamRoleArn) {
    res.status(409).json({ code: 'AWS_NOT_VERIFIED' });
    return;
  }
  const validation = await validateCustomerAwsAccess(connection.iamRoleArn, connection.externalId, connection.awsRegion);
  if (!validation.hasPermissions) {
    res.status(409).json({ code: 'AWS_PERMISSIONS_MISSING', message: validation.error });
    return;
  }
  await withDbError('Failed to update AWS connection', () =>
    prisma.awsConnection.updateMany({
      where: { id: connection.id },
      data: { status: 'VERIFIED', lastCheckedAt: new Date() },
    }),
  );

  if (job.jobType !== 'DELETE') {
    if (!job.chatSessionId) {
      res.status(409).json({ code: 'SESSION_NOT_FOUND' });
      return;
    }
    const session = await loadReadySession(userId, job.chatSessionId);
    if (!session.ok) {
      res.status(session.status).json({ code: session.code });
      return;
    }
  }

  let resumedRow: JobRow;
  try {
    // The status filter makes the update conditional; a non-resumable job matches no row (P2025).
    resumedRow = (await prisma.provisioningJob.update({
      where: { id: job.id, status: { in: [...RESUMABLE_STATUSES] } },
      data: {
        status: 'QUEUED',
        currentStep: 'QUEUED',
        errorMessage: null,
        diagnosticReport: Prisma.DbNull,
        retryCount: 0,
        updatedAt: new Date(),
      },
      select: jobSelect,
    })) as JobRow;
  } catch (err) {
    // P2002 is the unique violation from provisioning_jobs_one_active_per_connection.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      res.status(409).json({ code: 'JOB_IN_PROGRESS' });
      return;
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      res.status(409).json({ code: 'JOB_NOT_RESUMABLE' });
      return;
    }
    throw new Error(`Failed to resume provisioning job: ${errorMessage(err)}`);
  }

  const payload: ProvisioningPayload = {
    jobId: resumedRow.id,
    userId,
    awsConnectionId: resumedRow.awsConnectionId,
    chatSessionId: resumedRow.chatSessionId,
    action: resumedRow.jobType as ProvisioningPayload['action'],
  };
  if (!(await enqueueJob(resumedRow.id, payload))) {
    res.status(503).json({ code: 'QUEUE_UNAVAILABLE' });
    return;
  }

  res.status(202).json(toJob(resumedRow));
});

provisionRouter.post(
  '/jobs/:jobId/reveal-credentials',
  requireVerifiedUser,
  async (req: Request, res: Response) => {
    const params = jobIdParamSchema.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }

    const job = await loadOwnedJob(params.data.jobId, req.user!.id);
    if (!job) {
      res.status(404).json({ code: 'JOB_NOT_FOUND' });
      return;
    }
    if (job.status !== 'COMPLETED') {
      res.status(409).json({ code: 'JOB_NOT_COMPLETED' });
      return;
    }

    const revealed = await revealTempPasswords(job);
    res.set('Cache-Control', 'no-store');
    if (!revealed) {
      res.status(410).json({ code: 'CREDENTIALS_ALREADY_REVEALED' });
      return;
    }
    res.status(200).json(revealed);
  },
);
