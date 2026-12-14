import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import {
  ConnectClient,
  ListInstancesCommand,
} from '@aws-sdk/client-connect';
import { env } from '../config/env.js';

export interface CustomerAwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

export interface ExistingConnectInstance {
  id?: string;
  arn?: string;
  alias?: string;
}

export interface AwsAccessValidation {
  hasPermissions: boolean;
  existingInstances: ExistingConnectInstance[];
  error?: string;
}

export async function assumeCustomerRole(
  roleArn: string,
  externalId: string,
  region: string,
): Promise<CustomerAwsCredentials> {
  const sts = new STSClient({
    region,
    credentials: {
      accessKeyId: env.PLATFORM_AWS_ACCESS_KEY_ID,
      secretAccessKey: env.PLATFORM_AWS_SECRET_ACCESS_KEY,
    },
  });

  const response = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: `connect-ai-${Date.now()}`,
      ExternalId: externalId,
      DurationSeconds: 900,
    }),
  );

  const credentials = response.Credentials;
  if (
    !credentials?.AccessKeyId ||
    !credentials.SecretAccessKey ||
    !credentials.SessionToken
  ) {
    throw new Error('STS AssumeRole returned no credentials');
  }

  return {
    accessKeyId: credentials.AccessKeyId,
    secretAccessKey: credentials.SecretAccessKey,
    sessionToken: credentials.SessionToken,
    expiration: credentials.Expiration,
  };
}

const CREDENTIAL_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * STS credentials expire after 15 minutes, which is shorter than a full provisioning run.
 * The returned provider caches credentials and re-assumes the role shortly before expiry.
 */
export function createCustomerCredentialProvider(
  roleArn: string,
  externalId: string,
  region: string,
): () => Promise<CustomerAwsCredentials> {
  let cached: CustomerAwsCredentials | undefined;
  let pending: Promise<CustomerAwsCredentials> | undefined;

  return () => {
    if (cached?.expiration && cached.expiration.getTime() - Date.now() > CREDENTIAL_REFRESH_MARGIN_MS) {
      return Promise.resolve(cached);
    }
    pending ??= assumeCustomerRole(roleArn, externalId, region)
      .then((credentials) => {
        cached = credentials;
        return credentials;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

export async function validateCustomerAwsAccess(
  roleArn: string,
  externalId: string,
  region: string,
): Promise<AwsAccessValidation> {
  try {
    const credentials = await assumeCustomerRole(roleArn, externalId, region);
    const connect = new ConnectClient({ region, credentials });

    const existingInstances: ExistingConnectInstance[] = [];
    let nextToken: string | undefined;
    do {
      const page = await connect.send(
        new ListInstancesCommand({ MaxResults: 100, NextToken: nextToken }),
      );
      for (const instance of page.InstanceSummaryList ?? []) {
        existingInstances.push({
          id: instance.Id,
          arn: instance.Arn,
          alias: instance.InstanceAlias,
        });
      }
      nextToken = page.NextToken;
    } while (nextToken);

    return { hasPermissions: true, existingInstances };
  } catch (error) {
    return {
      hasPermissions: false,
      existingInstances: [],
      error: error instanceof Error ? error.message : 'Unknown AWS error',
    };
  }
}
