import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ProvisioningJob } from '@connect-ai/shared';
import { apiClient } from '../lib/apiClient';
import { describeApiError } from '../lib/awsApi';
import { readArtifacts, useProvisioningJob } from '../hooks/useProvisioningJob';
import { useApp } from '../context/AppContext';
import { CredentialVault } from '../components/CredentialVault';
import { DiagnosticRecoveryCard } from '../components/DiagnosticRecoveryCard';
import { LaunchConcierge } from '../components/LaunchConcierge';

const primaryButtonClass =
  'rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50';

interface ProvisioningStep {
  id: string;
  label: string;
  recreateOnly?: boolean;
}

// Matches the currentStep values written by provisioningWorker.ts.
const PROVISIONING_STEPS: ProvisioningStep[] = [
  { id: 'DELETE_EXISTING_INSTANCE', label: 'Removing previous contact centre', recreateOnly: true },
  { id: 'CREATE_INSTANCE', label: 'Creating Amazon Connect instance' },
  { id: 'WAIT_INSTANCE_ACTIVE', label: 'Waiting for the instance to become active' },
  { id: 'CONFIGURE_HOURS_AND_QUEUES', label: 'Configuring hours and queues' },
  { id: 'CREATE_ROUTING_AND_USERS', label: 'Creating routing profiles and users' },
  { id: 'DEPLOY_CONTACT_FLOW', label: 'Deploying your contact flow' },
  { id: 'CLAIM_PHONE_NUMBER', label: 'Claiming your phone number' },
];

type StepState = 'done' | 'active' | 'failed' | 'pending';

const STEP_MARKER_CLASS: Record<StepState, string> = {
  done: 'bg-emerald-500 text-white',
  active: 'animate-pulse bg-slate-900 text-white',
  failed: 'bg-red-600 text-white',
  pending: 'bg-slate-200 text-slate-500',
};

const STEP_MARKER_TEXT: Record<StepState, string> = {
  done: 'OK',
  active: '...',
  failed: '!',
  pending: '',
};

function stepState(index: number, activeIndex: number, status: ProvisioningJob['status']): StepState {
  if (status === 'COMPLETED') return 'done';
  if (activeIndex < 0) return 'pending';
  if (index < activeIndex) return 'done';
  if (index === activeIndex) {
    return status === 'FAILED' || status === 'NEEDS_USER_ACTION' ? 'failed' : 'active';
  }
  return 'pending';
}

function ProvisioningConsole({ job }: { job: ProvisioningJob }) {
  const [lines, setLines] = useState<string[]>([]);
  const lastKey = useRef<string | null>(null);

  useEffect(() => {
    const key = `${job.status}|${job.currentStep}`;
    if (lastKey.current === key) return;
    lastKey.current = key;
    setLines((previous) => [...previous, `${new Date().toLocaleTimeString()}  ${job.status}  ${job.currentStep}`]);
  }, [job.status, job.currentStep]);

  return (
    <div className="flex flex-col gap-2">
      <pre className="max-h-48 overflow-y-auto rounded-md bg-slate-900 p-3 font-mono text-xs text-slate-100">
        {lines.join('\n')}
      </pre>
      <p className="text-xs text-slate-500">
        Shows status changes observed in this browser session. The full AWS API log is kept on the server.
      </p>
    </div>
  );
}

function StatusBanner({ status }: { status: ProvisioningJob['status'] }) {
  if (status === 'DIAGNOSING') {
    return (
      <div className="mb-4 animate-pulse rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="status">
        Inspecting AWS CloudTrail logs with AI to diagnose the issue...
      </div>
    );
  }
  if (status === 'AUTO_FIXING') {
    return (
      <div className="mb-4 animate-pulse rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-900" role="status">
        Auto-patching configuration and retrying...
      </div>
    );
  }
  return null;
}

function Launchpad({ job }: { job: ProvisioningJob }) {
  const { activeChatSessionId } = useApp();
  const artifacts = readArtifacts(job);
  const accessUrl = artifacts.accessUrl ?? (artifacts.instanceAlias ? `https://${artifacts.instanceAlias}.my.connect.aws` : null);

  return (
    <section className="flex flex-col gap-4">
      <div className="rounded-md bg-emerald-50 p-4 text-sm text-emerald-900">
        <h3 className="text-base font-semibold">Your contact centre is live</h3>
        <p className="mt-2">
          Access URL:{' '}
          {accessUrl ? (
            <a className="font-medium underline" href={accessUrl} target="_blank" rel="noopener noreferrer">
              {accessUrl}
            </a>
          ) : (
            <span>Not recorded</span>
          )}
        </p>
        <p className="mt-1">
          Instance ID: <span className="font-mono">{artifacts.instanceId ?? 'Not recorded'}</span>
        </p>
        <p className="mt-1">
          Phone number:{' '}
          <span className="font-medium">{artifacts.phoneNumber ?? 'Not claimed. Use the browser softphone to take calls.'}</span>
        </p>
        {artifacts.phoneWarning && <p className="mt-1 text-amber-800">{artifacts.phoneWarning}</p>}
      </div>

      <CredentialVault jobId={job.id} />
      <LaunchConcierge activeChatSessionId={activeChatSessionId} />
    </section>
  );
}

export function ProvisioningPage() {
  const { activeJobId, activeChatSessionId, setActiveJobId } = useApp();
  const queryClient = useQueryClient();
  const jobQuery = useProvisioningJob(activeJobId);
  const job = jobQuery.data;

  const jobStatus = job?.status;
  useEffect(() => {
    if (jobStatus === 'COMPLETED' || jobStatus === 'FAILED' || jobStatus === 'NEEDS_USER_ACTION') {
      void queryClient.invalidateQueries({ queryKey: ['aws-status'] });
    }
  }, [jobStatus, queryClient]);

  const retry = useMutation({
    mutationFn: async () => {
      if (!activeChatSessionId || !job || job.jobType === 'DELETE') {
        throw new Error('This provisioning job cannot be retried from here');
      }
      const { data } = await apiClient.post<ProvisioningJob>('/api/provision/start', {
        sessionId: activeChatSessionId,
        action: job.jobType,
      });
      return data;
    },
    onSuccess: (next) => {
      setActiveJobId(next.id);
    },
  });

  if (!activeJobId) {
    return null;
  }

  const isCompleted = job?.status === 'COMPLETED';
  const isFailed = job?.status === 'FAILED';
  const needsUserAction = job?.status === 'NEEDS_USER_ACTION';
  const hasDiagnosis = Boolean(job?.diagnosticReport) && (isFailed || needsUserAction);
  const steps = PROVISIONING_STEPS.filter((step) => !step.recreateOnly || job?.jobType === 'RECREATE');
  const activeIndex = job ? steps.findIndex((step) => step.id === job.currentStep) : -1;
  const progress = job?.progressPercent ?? 0;

  return (
    <section className="mb-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200" aria-live="polite">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-base font-semibold text-slate-900">Building your contact centre</h2>
        {job && <span className="text-xs font-medium uppercase tracking-wide text-slate-500">{job.status}</span>}
      </div>

      {jobQuery.isError && <p className="mb-4 text-sm text-red-600">{describeApiError(jobQuery.error)}</p>}
      {!job && !jobQuery.isError && <p className="text-sm text-slate-600">Loading provisioning status...</p>}

      {job && (
        <>
          <StatusBanner status={job.status} />

          <div className="mb-2 h-2 w-full overflow-hidden rounded-full bg-slate-200">
            <div
              className={`h-full transition-all duration-500 ${isFailed || needsUserAction ? 'bg-red-500' : 'bg-emerald-500'}`}
              style={{ width: `${progress}%` }}
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            />
          </div>
          <p className="mb-4 text-xs text-slate-500">
            {isCompleted || isFailed || needsUserAction
              ? `${progress}% complete`
              : `${progress}% complete. Usually takes about 3 minutes; the Connect instance is the slowest step.`}
          </p>

          <ol className="mb-4 flex flex-col gap-3">
            <li className="flex items-center gap-3 text-sm">
              <span className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${STEP_MARKER_CLASS.done}`}>
                OK
              </span>
              <span className="text-slate-700">Job queued</span>
            </li>
            {steps.map((step, index) => {
              const state = stepState(index, activeIndex, job.status);
              return (
                <li key={step.id} className="flex items-center gap-3 text-sm">
                  <span className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${STEP_MARKER_CLASS[state]}`}>
                    {STEP_MARKER_TEXT[state]}
                  </span>
                  <span className={state === 'pending' ? 'text-slate-400' : 'text-slate-900'}>{step.label}</span>
                </li>
              );
            })}
            <li className="flex items-center gap-3 text-sm">
              <span
                className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${
                  isCompleted ? STEP_MARKER_CLASS.done : STEP_MARKER_CLASS.pending
                }`}
              >
                {isCompleted ? 'OK' : ''}
              </span>
              <span className={isCompleted ? 'text-slate-900' : 'text-slate-400'}>Live</span>
            </li>
          </ol>

          <div className="mb-4">
            <ProvisioningConsole key={job.id} job={job} />
          </div>

          {hasDiagnosis && <DiagnosticRecoveryCard job={job} />}

          {isFailed && !job.diagnosticReport && (
            <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-800" role="alert">
              <p className="font-medium">Provisioning failed</p>
              <p className="mt-1 whitespace-pre-wrap">{job.errorMessage ?? 'Unknown error'}</p>
              {job.jobType !== 'DELETE' && (
                <button
                  className={`${primaryButtonClass} mt-4`}
                  type="button"
                  onClick={() => retry.mutate()}
                  disabled={retry.isPending || !activeChatSessionId}
                >
                  {retry.isPending ? 'Retrying...' : 'Retry Provisioning'}
                </button>
              )}
              {retry.error && <p className="mt-2 text-red-700">{describeApiError(retry.error)}</p>}
            </div>
          )}

          {isCompleted && job.diagnosticReport && (
            <div className="mb-4 rounded-md border border-blue-300 bg-blue-50 p-3 text-sm text-blue-900" role="status">
              <p className="font-medium">Setup completed after an automatic fix</p>
              <p className="mt-1">{job.diagnosticReport.rootCauseSummary}</p>
            </div>
          )}

          {isCompleted && <Launchpad job={job} />}
        </>
      )}
    </section>
  );
}
