import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  RevealCredentialsResponseSchema,
  type ProvisioningJob,
  type ProvisioningJobStatus,
  type RevealCredentialsResponse,
} from '@connect-ai/shared';
import { apiClient } from '../lib/apiClient';

const JOB_POLL_MS = 3000;
const ACTIVE_STATUSES: readonly ProvisioningJobStatus[] = ['QUEUED', 'RUNNING', 'DIAGNOSING', 'AUTO_FIXING'];

export interface ProvisionedArtifacts {
  instanceId?: string;
  instanceAlias?: string;
  accessUrl?: string;
  phoneNumber?: string;
  phoneWarning?: string;
}

export function isActiveJob(job: ProvisioningJob | undefined): boolean {
  return job !== undefined && ACTIVE_STATUSES.includes(job.status);
}

export function readArtifacts(job: ProvisioningJob): ProvisionedArtifacts {
  return job.provisionedArtifacts as ProvisionedArtifacts;
}

export function jobQueryKey(jobId: string) {
  return ['provision-job', jobId] as const;
}

export function useProvisioningJob(jobId: string | null) {
  return useQuery({
    queryKey: jobId ? jobQueryKey(jobId) : ['provision-job', 'none'],
    enabled: Boolean(jobId),
    queryFn: async (): Promise<ProvisioningJob> => {
      if (!jobId) {
        throw new Error('No provisioning job to load');
      }
      const { data } = await apiClient.get<ProvisioningJob>(`/api/provision/jobs/${jobId}`);
      return data;
    },
    refetchInterval: (query) => (isActiveJob(query.state.data) ? JOB_POLL_MS : false),
  });
}

export function useResumeProvisioningJob(jobId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<ProvisioningJob> => {
      const { data } = await apiClient.post<ProvisioningJob>(`/api/provision/jobs/${jobId}/resume`);
      return data;
    },
    onSuccess: (job) => {
      queryClient.setQueryData(jobQueryKey(jobId), job);
      void queryClient.invalidateQueries({ queryKey: jobQueryKey(jobId) });
      void queryClient.invalidateQueries({ queryKey: ['aws-status'] });
    },
  });
}

export function useRevealCredentials(jobId: string) {
  return useMutation({
    mutationFn: async (): Promise<RevealCredentialsResponse> => {
      const { data } = await apiClient.post<RevealCredentialsResponse>(
        `/api/provision/jobs/${jobId}/reveal-credentials`,
      );
      return RevealCredentialsResponseSchema.parse(data);
    },
  });
}
