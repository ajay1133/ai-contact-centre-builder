import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { ChangePlanSchema, type ChangePlan, type ContactCenterSnapshot } from '@connect-ai/shared';
import { env } from '../config/env.js';
import { createCustomerCredentialProvider } from './awsStsService.js';
import { compileBlueprintToConnectFlow } from './flowCompiler.js';
import { genAI, toGeminiJsonSchema, withRetry, AiInvalidResponseError } from './geminiArchitectService.js';
import type { VerifiedConnection } from './awsConnectInspectorService.js';

/** Connect's HoursOfOperation day values. */
export const CONNECT_DAY_VALUES = [
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
] as const;

/** Maps the app's role types to the Connect security profile names created by default. */
export const ROLE_SECURITY_PROFILE_NAME = {
  ADMIN: 'Admin',
  SENIOR_EXEC: 'Agent',
  JUNIOR_EXEC: 'Agent',
} as const;

const DAY2_SYSTEM_INSTRUCTION = `
You are an Amazon Connect operations expert. You review a read-only snapshot of a live contact centre and turn the founder's request into a change plan.

Rules:
- Reference existing resources only by the ids present in the snapshot (for example contactFlowId, hoursOfOperationId, phoneNumberId).
- Use CREATE_QUEUE, UPDATE_HOURS, CREATE_USERS, UPDATE_CONTACT_FLOW or ASSOCIATE_PHONE_FLOW actions only. Do not invent other action types.
- For UPDATE_CONTACT_FLOW, return the complete updatedBlueprint, starting from the flow's parsedBlueprint in the snapshot. Change only what the request needs. Return no action if the flow has no parsedBlueprint.
- Each dtmfKey must be a single digit 0-9, "#" or "*". Each targetQueue must match a queue name in the updated blueprint.
- Schedule day values must be one of SUNDAY, MONDAY, TUESDAY, WEDNESDAY, THURSDAY, FRIDAY, SATURDAY.
- CREATE_USERS roleType must be ADMIN, SENIOR_EXEC or JUNIOR_EXEC. Never include passwords.
- auditFindings lists issues you noticed in the current setup, with a severity of CRITICAL, WARNING or INFO.
- Keep summary to one or two sentences. Respond only with JSON that matches the required schema.
`.trim();

const day2JsonSchema = toGeminiJsonSchema(ChangePlanSchema);

const ACCOUNT_ID_PATTERN = /\b\d{12}\b/g;
const ARN_PATTERN = /arn:aws[\w-]*:[^\s"',;]+/g;
const MAX_LOG_MESSAGE_CHARS = 500;
const MAX_LOG_EVENTS = 50;

export class InvalidChangePlanError extends Error {
  constructor(public readonly issues: string[]) {
    super('Change plan failed validation');
    this.name = 'InvalidChangePlanError';
  }
}

/** Redacts AWS account ids and ARNs from text. Resource ids are left in place. */
export function redactAwsIdentifiers(text: string): string {
  return text.replace(ARN_PATTERN, '[ARN]').replace(ACCOUNT_ID_PATTERN, '[ACCOUNT_ID]');
}

/** Redacts every string in a value, except values under id-like keys which the model needs to reference. */
export function sanitiseForPrompt(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key && (key === 'id' || /Ids?$/.test(key))) {
      return value;
    }
    return redactAwsIdentifiers(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitiseForPrompt(item, key));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, sanitiseForPrompt(entryValue, entryKey)]),
    );
  }
  return value;
}

/** Builds the model's view of the snapshot. Raw flow JSON and the instance ARN are removed. */
export function buildPromptSnapshot(snapshot: ContactCenterSnapshot): Record<string, unknown> {
  const view = {
    instanceId: snapshot.instanceId,
    instanceAlias: snapshot.instanceAlias,
    region: snapshot.region,
    capturedAt: snapshot.capturedAt,
    hoursOfOperation: snapshot.hoursOfOperation,
    queues: snapshot.queues,
    routingProfiles: snapshot.routingProfiles,
    securityProfiles: snapshot.securityProfiles,
    users: snapshot.users.map(({ username, firstName, lastName, routingProfileId, securityProfileIds, id }) => ({
      id,
      username,
      firstName,
      lastName,
      routingProfileId,
      securityProfileIds,
    })),
    contactFlows: snapshot.contactFlows.map(({ id, name, type, parsedBlueprint }) => ({
      id,
      name,
      type,
      parsedBlueprint,
    })),
    phoneNumbers: snapshot.phoneNumbers.map(({ id, phoneNumber }) => ({ id, phoneNumber })),
  };
  return sanitiseForPrompt(view) as Record<string, unknown>;
}

/** Reads the last hour of Connect contact-flow logs. Failures return an empty list so the plan can still run. */
export async function fetchRecentConnectLogs(
  connection: VerifiedConnection,
  instanceAlias: string,
): Promise<string[]> {
  try {
    const client = new CloudWatchLogsClient({
      region: connection.aws_region,
      credentials: createCustomerCredentialProvider(
        connection.iam_role_arn,
        connection.external_id,
        connection.aws_region,
      ),
    });
    const response = await client.send(
      new FilterLogEventsCommand({
        logGroupName: `/aws/connect/${instanceAlias}`,
        startTime: Date.now() - 60 * 60 * 1000,
        limit: MAX_LOG_EVENTS,
      }),
    );
    return (response.events ?? [])
      .map((event) => redactAwsIdentifiers((event.message ?? '').slice(0, MAX_LOG_MESSAGE_CHARS)))
      .filter((message) => message.length > 0);
  } catch {
    return [];
  }
}

/** Checks the plan against the snapshot and the compiler. Returns human-readable issues. */
export function validateChangePlan(plan: ChangePlan, snapshot: ContactCenterSnapshot): string[] {
  const issues: string[] = [];
  const hoursIds = new Set(snapshot.hoursOfOperation.map((hours) => hours.id));
  const flowsById = new Map(snapshot.contactFlows.map((flow) => [flow.id, flow]));
  const phoneIds = new Set(snapshot.phoneNumbers.map((phone) => phone.id));
  const routingProfileIds = new Set(snapshot.routingProfiles.map((profile) => profile.id));
  const securityProfileNames = new Set(snapshot.securityProfiles.map((profile) => profile.name));
  const existingQueueNames = new Set(snapshot.queues.map((queue) => queue.name.toLowerCase()));
  const existingUsernames = new Set(snapshot.users.map((user) => user.username.toLowerCase()));
  const plannedQueueNames = new Set<string>();
  const plannedUsernames = new Set<string>();

  plan.actions.forEach((action, index) => {
    const label = `actions[${index}] (${action.type})`;
    switch (action.type) {
      case 'CREATE_QUEUE': {
        if (!hoursIds.has(action.hoursOfOperationId)) {
          issues.push(`${label}: hoursOfOperationId ${action.hoursOfOperationId} is not in the snapshot`);
        }
        const key = action.name.toLowerCase();
        if (existingQueueNames.has(key) || plannedQueueNames.has(key)) {
          issues.push(`${label}: queue name "${action.name}" already exists`);
        }
        plannedQueueNames.add(key);
        const profileIds = action.routingProfileIds ?? (snapshot.routingProfiles[0] ? [snapshot.routingProfiles[0].id] : []);
        if (profileIds.length === 0) {
          issues.push(`${label}: the instance has no routing profile to attach the queue to`);
        }
        for (const profileId of action.routingProfileIds ?? []) {
          if (!routingProfileIds.has(profileId)) {
            issues.push(`${label}: routingProfileId ${profileId} is not in the snapshot`);
          }
        }
        break;
      }
      case 'UPDATE_HOURS': {
        if (!hoursIds.has(action.hoursOfOperationId)) {
          issues.push(`${label}: hoursOfOperationId ${action.hoursOfOperationId} is not in the snapshot`);
        }
        for (const entry of action.schedule) {
          if (!(CONNECT_DAY_VALUES as readonly string[]).includes(entry.day)) {
            issues.push(`${label}: invalid day "${entry.day}"`);
          }
          const start = entry.startHour * 60 + entry.startMinute;
          const end = entry.endHour * 60 + entry.endMinute;
          if (end <= start) {
            issues.push(`${label}: ${entry.day} end time must be after start time`);
          }
        }
        break;
      }
      case 'CREATE_USERS': {
        if (snapshot.routingProfiles.length === 0) {
          issues.push(`${label}: the instance has no routing profile to assign`);
        }
        for (const user of action.users) {
          const profileName = ROLE_SECURITY_PROFILE_NAME[user.roleType];
          if (!securityProfileNames.has(profileName)) {
            issues.push(`${label}: security profile "${profileName}" does not exist`);
          }
          const key = user.username.toLowerCase();
          if (existingUsernames.has(key) || plannedUsernames.has(key)) {
            issues.push(`${label}: username "${user.username}" already exists`);
          }
          plannedUsernames.add(key);
        }
        break;
      }
      case 'UPDATE_CONTACT_FLOW': {
        if (flowsById.get(action.contactFlowId)?.type !== 'CONTACT_FLOW') {
          issues.push(`${label}: contactFlowId ${action.contactFlowId} is not a CONTACT_FLOW in the snapshot`);
          break;
        }
        try {
          compileBlueprintToConnectFlow(action.updatedBlueprint);
        } catch (err) {
          issues.push(`${label}: updated blueprint does not compile (${(err as Error).message})`);
        }
        break;
      }
      case 'ASSOCIATE_PHONE_FLOW': {
        if (!phoneIds.has(action.phoneNumberId)) {
          issues.push(`${label}: phoneNumberId ${action.phoneNumberId} is not in the snapshot`);
        }
        if (flowsById.get(action.contactFlowId)?.type !== 'CONTACT_FLOW') {
          issues.push(`${label}: contactFlowId ${action.contactFlowId} is not a CONTACT_FLOW in the snapshot`);
        }
        break;
      }
    }
  });

  return issues;
}

export interface CreateChangePlanInput {
  connection: VerifiedConnection;
  snapshot: ContactCenterSnapshot;
  request: string;
  includeRecentLogs: boolean;
}

/** Asks Gemini for a change plan and validates it. Throws InvalidChangePlanError when the plan is unsafe. */
export async function createChangePlan({
  connection,
  snapshot,
  request,
  includeRecentLogs,
}: CreateChangePlanInput): Promise<ChangePlan> {
  const logs = includeRecentLogs ? await fetchRecentConnectLogs(connection, snapshot.instanceAlias) : [];
  const logContext = logs.length > 0 ? `\n\nRecent contact-flow log messages:\n${JSON.stringify(logs)}` : '';

  const response = await withRetry(() =>
    genAI.models.generateContent({
      model: env.GEMINI_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Current snapshot (JSON):\n${JSON.stringify(buildPromptSnapshot(snapshot))}${logContext}\n\nFounder request:\n${request}`,
            },
          ],
        },
      ],
      config: {
        systemInstruction: DAY2_SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseJsonSchema: day2JsonSchema,
      },
    }),
  );

  if (!response.text) {
    throw new AiInvalidResponseError('Gemini returned an empty response');
  }

  let json: unknown;
  try {
    json = JSON.parse(response.text);
  } catch {
    throw new AiInvalidResponseError('Gemini returned invalid JSON');
  }

  const parsed = ChangePlanSchema.safeParse(json);
  if (!parsed.success) {
    throw new InvalidChangePlanError(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }

  const issues = validateChangePlan(parsed.data, snapshot);
  if (issues.length > 0) {
    throw new InvalidChangePlanError(issues);
  }
  return parsed.data;
}
