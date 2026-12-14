import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { ProvisioningJob, ProvisioningJobType } from '@connect-ai/shared';
import { requireVerifiedUser } from '../middleware/requireVerifiedUser.js';
import { supabase } from '../lib/supabase.js';
import type { ProvisioningPayload } from '../workers/provisioningWorker.js';

const startSchema = z.object({
  sessionId: z.uuid(),
  action: z.enum(['CREATE', 'RECREATE']),
});

const jobIdParamSchema = z.object({
  jobId: z.uuid(),
});

const ACTIVE_STATUSES = ['QUEUED', 'RUNNING'] as const;

interface JobRow {
  id: string;
  job_type: ProvisioningJobType;
  status: ProvisioningJob['status'];
  current_step: string;
  progress_percent: number;
  provisioned_artifacts: Record<string, unknown> | null;
  error_message: string | null;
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
  return {
    id: row.id,
    jobType: row.job_type,
    status: row.status,
    currentStep: row.current_step,
    progressPercent: row.progress_percent,
    provisionedArtifacts: row.provisioned_artifacts ?? {},
    errorMessage: row.error_message ?? undefined,
  };
}

async function loadVerifiedConnection(userId: string) {
  const { data, error } = await supabase
    .from('aws_connections')
    .select('id, status')
    .eq('user_id', userId)
    .maybeSingle<{ id: string; status: string }>();

  if (error) {
    throw new Error(`Failed to load AWS connection: ${error.message}`);
  }
  return data?.status === 'VERIFIED' ? data : null;
}

async function loadContactCenterId(awsConnectionId: string) {
  const { data, error } = await supabase
    .from('contact_centers')
    .select('id')
    .eq('aws_connection_id', awsConnectionId)
    .maybeSingle<{ id: string }>();

  if (error) {
    throw new Error(`Failed to load contact center: ${error.message}`);
  }
  return data?.id ?? null;
}

async function hasActiveJob(awsConnectionId: string) {
  const { data, error } = await supabase
    .from('provisioning_jobs')
    .select('id')
    .eq('aws_connection_id', awsConnectionId)
    .in('status', ACTIVE_STATUSES)
    .limit(1)
    .maybeSingle<{ id: string }>();

  if (error) {
    throw new Error(`Failed to check active jobs: ${error.message}`);
  }
  return data !== null;
}

async function loadInheritableArtifacts(awsConnectionId: string, chatSessionId: string) {
  const { data, error } = await supabase
    .from('provisioning_jobs')
    .select('provisioned_artifacts')
    .eq('aws_connection_id', awsConnectionId)
    .eq('chat_session_id', chatSessionId)
    .eq('status', 'FAILED')
    .in('job_type', ['CREATE', 'RECREATE'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle<{ provisioned_artifacts: Record<string, unknown> | null }>();

  if (error) {
    throw new Error(`Failed to load previous job artifacts: ${error.message}`);
  }
  return data?.provisioned_artifacts ?? {};
}

async function insertJob(row: {
  userId: string;
  awsConnectionId: string;
  chatSessionId: string | null;
  jobType: ProvisioningJobType;
  artifacts: Record<string, unknown>;
}) {
  const { data, error } = await supabase
    .from('provisioning_jobs')
    .insert({
      user_id: row.userId,
      aws_connection_id: row.awsConnectionId,
      chat_session_id: row.chatSessionId,
      job_type: row.jobType,
      status: 'QUEUED',
      current_step: 'QUEUED',
      progress_percent: 0,
      provisioned_artifacts: row.artifacts,
    })
    .select('id, job_type, status, current_step, progress_percent, provisioned_artifacts, error_message')
    .single<JobRow>();

  if (error) {
    // 23505 is the unique violation from provisioning_jobs_one_active_per_connection.
    if (error.code === '23505') {
      return { conflict: true as const };
    }
    throw new Error(`Failed to insert provisioning job: ${error.message}`);
  }
  return { conflict: false as const, job: data };
}

async function enqueueJob(job: JobRow, payload: ProvisioningPayload): Promise<boolean> {
  const { error } = await supabase.rpc('enqueue_provisioning_job', { p_payload: payload });
  if (error) {
    console.error(`Failed to enqueue provisioning job ${job.id}:`, error.message);
    await supabase
      .from('provisioning_jobs')
      .update({ status: 'FAILED', error_message: 'Failed to enqueue provisioning job' })
      .eq('id', job.id);
    return false;
  }
  return true;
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

  const { data: session, error: sessionError } = await supabase
    .from('chat_sessions')
    .select('id, is_approved, compiled_flow_json')
    .eq('id', body.sessionId)
    .eq('user_id', userId)
    .maybeSingle<{ id: string; is_approved: boolean; compiled_flow_json: unknown }>();

  if (sessionError) {
    throw new Error(`Failed to load chat session: ${sessionError.message}`);
  }
  if (!session) {
    res.status(404).json({ code: 'SESSION_NOT_FOUND' });
    return;
  }
  if (!session.is_approved || !session.compiled_flow_json) {
    res.status(409).json({ code: 'SESSION_NOT_APPROVED' });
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
  if (!(await enqueueJob(inserted.job, payload))) {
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
  if (!(await enqueueJob(inserted.job, payload))) {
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

  const { data, error } = await supabase
    .from('provisioning_jobs')
    .select('id, job_type, status, current_step, progress_percent, provisioned_artifacts, error_message')
    .eq('id', params.data.jobId)
    .eq('user_id', req.user!.id)
    .maybeSingle<JobRow>();

  if (error) {
    throw new Error(`Failed to load provisioning job: ${error.message}`);
  }
  if (!data) {
    res.status(404).json({ code: 'JOB_NOT_FOUND' });
    return;
  }

  res.status(200).json(toJob(data));
});
