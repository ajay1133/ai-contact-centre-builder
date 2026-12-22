import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProvisioningJob } from '@connect-ai/shared';
import { apiClient } from '../lib/apiClient';
import { describeApiError } from '../lib/awsApi';
import { useApp } from '../context/AppContext';

const JOB_POLL_MS = 3000;
const buttonClass =
  'rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const dangerButtonClass = `${buttonClass} bg-red-600 text-white hover:bg-red-500`;
const secondaryButtonClass = `${buttonClass} border border-slate-300 text-slate-700 hover:bg-slate-100`;
const primaryButtonClass = `${buttonClass} bg-slate-900 text-white hover:bg-slate-700`;

type DeleteIntent = 'delete' | 'recreate';

const INTENT_COPY: Record<DeleteIntent, { title: string; body: string; confirm: string }> = {
  delete: {
    title: 'Delete this contact centre?',
    body: 'This removes the Amazon Connect instance, its phone number and its users from your AWS account. Call history stored in the instance is lost. This cannot be undone.',
    confirm: 'Delete contact centre',
  },
  recreate: {
    title: 'Delete and rebuild this contact centre?',
    body: 'The existing Amazon Connect instance will be deleted before the new one is created. Its phone number and call history are lost. Once deletion finishes, build the new centre in AI Studio.',
    confirm: 'Delete and continue',
  },
};

export function ExistingCenterBanner({ onManage }: { onManage: () => void }) {
  const { awsConnection, contactCenter } = useApp();
  const queryClient = useQueryClient();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [intent, setIntent] = useState<DeleteIntent>('delete');
  const [jobId, setJobId] = useState<string | null>(null);

  const deleteJob = useMutation({
    mutationFn: async () => {
      const { data } = await apiClient.post<ProvisioningJob>('/api/provision/delete');
      return data;
    },
    onSuccess: (job) => {
      setJobId(job.id);
      dialogRef.current?.close();
    },
    onError: () => {
      dialogRef.current?.close();
    },
  });

  const jobQuery = useQuery({
    queryKey: ['provision-job', jobId],
    enabled: Boolean(jobId),
    queryFn: async (): Promise<ProvisioningJob> => {
      if (!jobId) {
        throw new Error('No provisioning job to load');
      }
      const { data } = await apiClient.get<ProvisioningJob>(`/api/provision/jobs/${jobId}`);
      return data;
    },
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'COMPLETED' || status === 'FAILED' ? false : JOB_POLL_MS;
    },
  });

  const jobStatus = jobQuery.data?.status;
  useEffect(() => {
    if (jobStatus === 'COMPLETED' || jobStatus === 'FAILED') {
      queryClient.invalidateQueries({ queryKey: ['aws-status'] });
    }
  }, [jobStatus, queryClient]);

  if (awsConnection?.status !== 'VERIFIED' || !contactCenter) {
    return null;
  }

  const accessUrl = contactCenter.accessUrl ?? `https://${contactCenter.instanceAlias}.my.connect.aws`;
  const isBusy = deleteJob.isPending || jobStatus === 'QUEUED' || jobStatus === 'RUNNING';
  const copy = INTENT_COPY[intent];

  function openConfirm(nextIntent: DeleteIntent) {
    setIntent(nextIntent);
    dialogRef.current?.showModal();
  }

  return (
    <section className="mb-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-base font-semibold text-slate-900">Your contact centre</h2>
        <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800">
          {contactCenter.status}
        </span>
      </div>

      <dl className="flex flex-col gap-2 text-sm">
        <div className="flex justify-between gap-4 border-b border-slate-100 py-2">
          <dt className="text-slate-500">Instance alias</dt>
          <dd className="font-mono text-slate-900">{contactCenter.instanceAlias}</dd>
        </div>
        <div className="flex justify-between gap-4 border-b border-slate-100 py-2">
          <dt className="text-slate-500">Access URL</dt>
          <dd>
            <a className="text-slate-900 underline" href={accessUrl} target="_blank" rel="noopener noreferrer">
              {accessUrl}
            </a>
          </dd>
        </div>
        <div className="flex justify-between gap-4 border-b border-slate-100 py-2">
          <dt className="text-slate-500">Phone number</dt>
          <dd className="text-slate-900">
            {contactCenter.claimedPhoneNumber ?? 'No phone number. Softphone access only.'}
          </dd>
        </div>
      </dl>

      {jobQuery.data && (
        <div className="mt-4 text-sm text-slate-600" role="status">
          {jobQuery.data.status === 'FAILED'
            ? `Deletion failed: ${jobQuery.data.errorMessage ?? 'unknown error'}`
            : `${jobQuery.data.currentStep} (${jobQuery.data.progressPercent}%)`}
        </div>
      )}
      {deleteJob.error && <p className="mt-4 text-sm text-red-600">{describeApiError(deleteJob.error)}</p>}

      <div className="mt-6 flex flex-col gap-2 sm:flex-row">
        <button className={primaryButtonClass} type="button" onClick={onManage} disabled={isBusy}>
          Import &amp; Manage Existing Contact Center
        </button>
        <button
          className={dangerButtonClass}
          type="button"
          onClick={() => openConfirm('delete')}
          disabled={isBusy}
        >
          View / Delete Contact Center
        </button>
        <button
          className={secondaryButtonClass}
          type="button"
          onClick={() => openConfirm('recreate')}
          disabled={isBusy}
        >
          Delete &amp; Recreate via AI Studio
        </button>
      </div>

      <dialog
        ref={dialogRef}
        className="w-full max-w-md rounded-xl p-6 backdrop:bg-slate-900/40"
        aria-labelledby="delete-dialog-title"
      >
        <h3 id="delete-dialog-title" className="mb-2 text-base font-semibold text-slate-900">
          {copy.title}
        </h3>
        <p className="mb-6 text-sm text-slate-600">{copy.body}</p>
        <div className="flex justify-end gap-2">
          <button className={secondaryButtonClass} type="button" onClick={() => dialogRef.current?.close()}>
            Cancel
          </button>
          <button
            className={dangerButtonClass}
            type="button"
            onClick={() => deleteJob.mutate()}
            disabled={deleteJob.isPending}
          >
            {deleteJob.isPending ? 'Starting...' : copy.confirm}
          </button>
        </div>
      </dialog>
    </section>
  );
}
