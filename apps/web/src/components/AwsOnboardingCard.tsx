import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../lib/apiClient';
import {
  AWS_REGIONS,
  describeApiError,
  type AwsRegion,
  type InitOnboardingResponse,
  type ManualSyncResponse,
} from '../lib/awsApi';
import { useApp } from '../context/AppContext';

const inputClass =
  'w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none';
const buttonClass =
  'rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50';

function Step({ number, children }: { number: number; children: ReactNode }) {
  return (
    <li className="flex gap-3 text-sm text-slate-700">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-900 text-xs font-semibold text-white">
        {number}
      </span>
      <span>{children}</span>
    </li>
  );
}

function RegionSelect({ value, onChange, id }: { value: AwsRegion; onChange: (region: AwsRegion) => void; id: string }) {
  return (
    <select
      id={id}
      className={inputClass}
      value={value}
      onChange={(event) => onChange(event.target.value as AwsRegion)}
    >
      {AWS_REGIONS.map((region) => (
        <option key={region} value={region}>
          {region}
        </option>
      ))}
    </select>
  );
}

export function AwsOnboardingCard() {
  const { awsConnection, awsStatusLoading, awsStatusError, refetchAwsStatus } = useApp();
  const queryClient = useQueryClient();
  const [region, setRegion] = useState<AwsRegion>('us-east-1');
  const [roleArn, setRoleArn] = useState('');
  const [setupUrl, setSetupUrl] = useState<string | null>(null);

  const setupLink = useMutation({
    // The popup is opened synchronously in the click handler so browsers do not block it.
    mutationFn: async (_popup: Window | null) => {
      const { data } = await apiClient.post<InitOnboardingResponse>('/api/aws/init-onboarding', { region });
      return data;
    },
    onSuccess: (data, popup) => {
      setSetupUrl(data.quickCreateUrl);
      if (popup && !popup.closed) {
        popup.location.href = data.quickCreateUrl;
      }
      queryClient.invalidateQueries({ queryKey: ['aws-status'] });
    },
    onError: (_error, popup) => {
      popup?.close();
    },
  });

  const manualSync = useMutation({
    mutationFn: async (input: { roleArn: string; region: AwsRegion }) => {
      const { data } = await apiClient.post<ManualSyncResponse>('/api/aws/manual-sync', input);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['aws-status'] });
    },
  });

  function openSetupLink() {
    const popup = window.open('about:blank', '_blank');
    if (popup) {
      popup.opener = null;
    }
    setupLink.mutate(popup);
  }

  function submitRoleArn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    manualSync.mutate({ roleArn: roleArn.trim(), region });
  }

  if (awsStatusLoading) {
    return (
      <section className="mb-4 rounded-xl bg-white p-6 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
        Loading AWS status...
      </section>
    );
  }

  if (awsStatusError) {
    return (
      <section className="mb-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <p className="mb-3 text-sm text-red-600">Could not load your AWS status.</p>
        <button
          className="rounded-md border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-100"
          type="button"
          onClick={() => refetchAwsStatus()}
        >
          Retry
        </button>
      </section>
    );
  }

  if (awsConnection?.status === 'VERIFIED') {
    return (
      <section className="mb-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <h2 className="text-base font-semibold text-slate-900">AWS account connected</h2>
        <p className="mt-1 text-sm text-slate-600">
          Account <span className="font-mono">{awsConnection.awsAccountId}</span> in {awsConnection.awsRegion}.
        </p>
      </section>
    );
  }

  const isPendingSync = awsConnection?.status === 'PENDING_SYNC';
  const roleError = manualSync.data?.validationError;
  const permissionsMissing = manualSync.data?.connection.status === 'INVALID_PERMISSIONS';

  return (
    <section className="mb-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
      <h2 className="text-base font-semibold text-slate-900">Connect your AWS account</h2>
      <p className="mt-1 text-sm text-slate-600">
        We build your contact centre inside your own AWS account, so you stay in control of your data.
      </p>

      <ol className="mt-4 flex flex-col gap-3">
        <Step number={1}>Click the button below. It opens AWS with the setup template filled in.</Step>
        <Step number={2}>Sign into your AWS Console and tick "I acknowledge AWS CloudFormation might create IAM resources".</Step>
        <Step number={3}>Click "Create stack" and wait for it to finish.</Step>
        <Step number={4}>Return here. This page unlocks automatically. On localhost, paste the RoleArn output below instead.</Step>
      </ol>

      <div className="mt-4 flex flex-col gap-3">
        <div>
          <label className="mb-1 block text-sm text-slate-700" htmlFor="aws-region">
            AWS region
          </label>
          <RegionSelect id="aws-region" value={region} onChange={setRegion} />
        </div>
        <button
          className={buttonClass}
          type="button"
          onClick={openSetupLink}
          disabled={setupLink.isPending}
        >
          {setupLink.isPending ? 'Generating...' : 'Generate 1-Click AWS Setup Link'}
        </button>
        {setupLink.error && <p className="text-sm text-red-600">{describeApiError(setupLink.error)}</p>}
        {setupUrl && (
          <p className="text-sm text-slate-600">
            Setup page not opening?{' '}
            <a className="underline" href={setupUrl} target="_blank" rel="noopener noreferrer">
              Open the AWS setup page
            </a>
          </p>
        )}
        {isPendingSync && (
          <p className="flex items-center gap-2 text-sm text-slate-600" role="status">
            <span className="h-3 w-3 animate-spin rounded-full border-2 border-slate-300 border-t-slate-900" />
            Waiting for AWS to confirm the stack. Checking every few seconds.
          </p>
        )}
      </div>

      <form className="mt-6 flex flex-col gap-2 border-t border-slate-200 pt-4" onSubmit={submitRoleArn}>
        <label className="text-sm font-medium text-slate-900" htmlFor="role-arn">
          Paste IAM Role ARN (Instant Sync / Local Dev)
        </label>
        <input
          id="role-arn"
          className={inputClass}
          placeholder="arn:aws:iam::123456789012:role/ConnectAIProvisionerRole"
          value={roleArn}
          onChange={(event) => setRoleArn(event.target.value)}
          required
        />
        <button className={buttonClass} type="submit" disabled={manualSync.isPending}>
          {manualSync.isPending ? 'Verifying...' : 'Verify role'}
        </button>
        {manualSync.error && <p className="text-sm text-red-600">{describeApiError(manualSync.error)}</p>}
        {roleError && <p className="text-sm text-red-600">{roleError}</p>}
        {permissionsMissing && !roleError && (
          <p className="text-sm text-red-600">
            The role was found but is missing required permissions. Re-run the AWS stack and try again.
          </p>
        )}
      </form>
    </section>
  );
}
