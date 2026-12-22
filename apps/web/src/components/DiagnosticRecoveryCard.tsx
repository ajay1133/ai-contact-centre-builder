import { useQuery } from '@tanstack/react-query';
import type { ProvisioningJob } from '@connect-ai/shared';
import { apiClient } from '../lib/apiClient';
import { describeApiError } from '../lib/awsApi';
import { useResumeProvisioningJob } from '../hooks/useProvisioningJob';
import { useApp } from '../context/AppContext';

const buttonClass = 'rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const primaryButtonClass = `${buttonClass} bg-slate-900 text-white hover:bg-slate-700`;
const secondaryButtonClass = `${buttonClass} border border-slate-300 text-slate-700 hover:bg-slate-100`;

interface UpdateStackResponse {
  quickCreateUrl: string;
}

interface DiagnosticRecoveryCardProps {
  job: ProvisioningJob;
}

export function DiagnosticRecoveryCard({ job }: DiagnosticRecoveryCardProps) {
  const report = job.diagnosticReport;
  const resume = useResumeProvisioningJob(job.id);
  const { setPendingChatPrompt } = useApp();
  const needsStackUpdate = report?.category === 'MISSING_IAM_PERMISSION';

  const stackUrl = useQuery({
    queryKey: ['aws-update-stack-url'],
    enabled: needsStackUpdate,
    queryFn: async () => {
      const { data } = await apiClient.get<UpdateStackResponse>('/api/aws/update-stack-url');
      return data.quickCreateUrl;
    },
  });

  if (!report) {
    return null;
  }

  function askAssistant() {
    if (!report) return;
    setPendingChatPrompt(
      `My contact centre setup failed (${report.category}): ${report.rootCauseSummary} Please help me fix this.`,
    );
  }

  return (
    <section className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950" role="alert">
      <h3 className="font-semibold">Root cause</h3>
      <p className="mt-1">{report.rootCauseSummary}</p>

      {report.userActionSteps.length > 0 && (
        <>
          <h3 className="mt-4 font-semibold">Your action checklist</h3>
          <ol className="mt-1 list-decimal space-y-1 pl-5">
            {report.userActionSteps.map((step, index) => (
              <li key={`${index}-${step}`}>{step}</li>
            ))}
          </ol>
        </>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        {needsStackUpdate && stackUrl.data && (
          <a className={secondaryButtonClass} href={stackUrl.data} target="_blank" rel="noopener noreferrer">
            Update AWS IAM Stack
          </a>
        )}
        {needsStackUpdate && stackUrl.isError && (
          <p className="text-red-700">{describeApiError(stackUrl.error)}</p>
        )}
        <button className={secondaryButtonClass} type="button" onClick={askAssistant}>
          Ask AI Assistant About This Error
        </button>
        <button
          className={primaryButtonClass}
          type="button"
          onClick={() => resume.mutate()}
          disabled={resume.isPending}
        >
          {resume.isPending ? 'Verifying...' : 'Verify & Resume Setup'}
        </button>
      </div>

      {resume.isError && (
        <p className="mt-3 text-red-700">{describeApiError(resume.error)}</p>
      )}
    </section>
  );
}
