import axios from 'axios';
import type { AwsConnection } from '@connect-ai/shared';

export const AWS_REGIONS = ['us-east-1', 'us-west-2', 'eu-west-2', 'ap-southeast-2'] as const;

export type AwsRegion = (typeof AWS_REGIONS)[number];

export interface InitOnboardingResponse {
  connection: AwsConnection;
  quickCreateUrl: string;
}

export interface ManualSyncResponse {
  connection: AwsConnection;
  validationError?: string;
}

const API_ERROR_MESSAGES: Record<string, string> = {
  AWS_NOT_VERIFIED: 'Connect and verify your AWS account first.',
  AWS_PERMISSIONS_MISSING: 'AWS still reports missing permissions. Update the IAM stack, wait for it to finish, then try again.',
  ONBOARDING_NOT_STARTED: 'Generate the setup link first, then paste the role ARN.',
  CONTACT_CENTER_NOT_FOUND: 'There is no contact centre to delete.',
  JOB_IN_PROGRESS: 'A provisioning job is already running. Wait for it to finish.',
  JOB_NOT_RESUMABLE: 'This job can no longer be resumed. Start a new provisioning run instead.',
  JOB_NOT_COMPLETED: 'Credentials are available once the contact centre is live.',
  CREDENTIALS_ALREADY_REVEALED: 'These temporary passwords were already revealed and have been redacted.',
  SESSION_NOT_APPROVED: 'Approve your contact centre design again before continuing.',
  NOT_READY_TO_COMPILE: 'Your design is not ready to build yet. Finish it in the chat first.',
  INVALID_BLUEPRINT: 'Your saved design is incomplete. Update it in the chat first.',
  QUEUE_UNAVAILABLE: 'The job queue is unavailable. Try again shortly.',
  INVALID_REQUEST: 'Check the role ARN, for example arn:aws:iam::123456789012:role/YourRole.',
};

export function describeApiError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    if (!error.response) {
      return 'Network error. Check your connection and try again.';
    }
    const code = (error.response.data as { code?: string } | undefined)?.code;
    if (code && API_ERROR_MESSAGES[code]) {
      return API_ERROR_MESSAGES[code];
    }
  }
  return 'Something went wrong. Please try again.';
}
