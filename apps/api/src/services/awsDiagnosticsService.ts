import { CloudTrailClient, LookupEventsCommand } from '@aws-sdk/client-cloudtrail';
import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  ResourceNotFoundException as LogGroupNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  CompilableBlueprintSchema,
  DIAGNOSTIC_CATEGORIES,
  DiagnosticReportSchema,
  FlowBlueprintIRSchema,
  type DiagnosticCategory,
  type DiagnosticFixAction,
  type DiagnosticReport,
  type FlowBlueprintIR,
  type ProvisioningJobStatus,
} from '@connect-ai/shared';
import { z } from 'zod';
import { env } from '../config/env.js';
import { compileBlueprintToConnectFlow } from './flowCompiler.js';
import { createCustomerCredentialProvider } from './awsStsService.js';
import { genAI, withRetry } from './geminiArchitectService.js';

const CLOUDTRAIL_SOURCES = ['connect.amazonaws.com', 'iam.amazonaws.com', 'ds.amazonaws.com'] as const;
export const DIAGNOSIS_LOOKBACK_MS = 10 * 60_000;
/** Automatic fixes are attempted at most this many times per job before the job is marked FAILED. */
export const MAX_AUTO_FIX_RETRIES = 2;
const MAX_LOOKUP_EVENTS = 50;
const MAX_CONNECT_LOG_LINES = 25;
const MAX_EVIDENCE_EVENTS = 15;
const MAX_MESSAGE_CHARS = 300;
const MAX_EVIDENCE_CHARS = 4000;

export interface DiagnosisInput {
  region: string;
  roleArn: string | null;
  externalId: string | null;
  failedStep: string;
  /** Used to find the Connect instance's log group. Absent until CreateInstance has run. */
  instanceAlias?: string;
  /** The design being provisioned, so Gemini can propose a corrected blueprint. */
  blueprint?: FlowBlueprintIR;
  error: unknown;
}

interface AwsErrorEvent {
  source: string;
  eventName?: string;
  eventTime?: string;
  errorCode: string;
  errorMessage?: string;
}

const CloudTrailRecordSchema = z.object({
  eventName: z.string().optional(),
  eventTime: z.string().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});

/** Gemini's classification. Deterministic rules in buildDiagnosticReport decide whether a fix is applied. */
const ClassificationSchema = z.object({
  category: z.enum(DIAGNOSTIC_CATEGORIES),
  rootCauseSummary: z.string().min(1),
  userActionSteps: z.array(z.string().min(1)).max(6),
  patchedBlueprint: FlowBlueprintIRSchema.nullish(),
});

type Classification = z.infer<typeof ClassificationSchema>;

const classificationJsonSchema = (() => {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(ClassificationSchema) as Record<string, unknown>;
  return jsonSchema;
})();

const DIAGNOSIS_SYSTEM_INSTRUCTION = `
You diagnose failures while an AI tool provisions an Amazon Connect contact centre for a non-technical founder.
Choose exactly one category:
- ALIAS_CONFLICT: the Connect instance alias is already taken.
- FLOW_VALIDATION: Amazon Connect rejected the contact flow. If the design is at fault, return patchedBlueprint: the complete corrected blueprint in the same shape as currentBlueprint, changing only what is needed. Otherwise omit it.
- PHONE_NUMBER_COMPLIANCE: a phone number cannot be claimed because of a compliance or regulatory requirement.
- MISSING_IAM_PERMISSION: the customer's IAM role lacks a permission the setup needs (AccessDenied, UnauthorizedOperation).
- QUOTA_EXCEEDED: the AWS account reached a service quota or limit.
- ACCOUNT_VERIFICATION_HOLD: AWS has placed the account or phone number on hold pending verification.
- UNKNOWN: the evidence is not enough to decide.
rootCauseSummary is one plain-English sentence for the founder. userActionSteps are short, ordered steps the founder can take in their AWS console (at most 6).
Never ask for credentials or passwords. Respond only with JSON that matches the required schema.
`.trim();

/** Used only when Gemini is unavailable. Maps well-known AWS error codes and messages to categories. */
export function classifyFromErrorCode(code: string | undefined, message: string): DiagnosticCategory {
  if (code && /AccessDenied|UnauthorizedOperation|NotAuthorized|AuthFailure|UnrecognizedClient/i.test(code)) {
    return 'MISSING_IAM_PERMISSION';
  }
  if (code && /LimitExceeded|ServiceQuotaExceeded/i.test(code)) return 'QUOTA_EXCEEDED';
  if (code && /Duplicate|AlreadyExists/i.test(code)) return 'ALIAS_CONFLICT';
  if (code && /ContactFlow/i.test(code)) return 'FLOW_VALIDATION';
  if (/Compliance|Regulat/i.test(message)) return 'PHONE_NUMBER_COMPLIANCE';
  if (/Verification|on hold/i.test(message)) return 'ACCOUNT_VERIFICATION_HOLD';
  return 'UNKNOWN';
}

export type FailureOutcome = Extract<ProvisioningJobStatus, 'AUTO_FIXING' | 'NEEDS_USER_ACTION' | 'FAILED'>;

export interface FixDecision {
  isAutoFixable: boolean;
  suggestedFixAction: DiagnosticFixAction;
  patchedBlueprint?: FlowBlueprintIR;
}

function isCompilable(blueprint: FlowBlueprintIR): boolean {
  if (!CompilableBlueprintSchema.safeParse(blueprint).success) return false;
  try {
    compileBlueprintToConnectFlow(blueprint);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decides whether an automatic fix exists. Gemini only proposes a blueprint; it is accepted
 * only if it compiles and differs from the design that failed, so a fix cannot loop unchanged.
 */
export function decideFix(
  category: DiagnosticCategory,
  proposed: FlowBlueprintIR | null | undefined,
  current: FlowBlueprintIR | undefined,
): FixDecision {
  switch (category) {
    case 'ALIAS_CONFLICT':
      return { isAutoFixable: true, suggestedFixAction: 'APPEND_ALIAS_SUFFIX' };
    case 'PHONE_NUMBER_COMPLIANCE':
      return { isAutoFixable: true, suggestedFixAction: 'SKIP_PHONE_NUMBER' };
    case 'FLOW_VALIDATION':
      if (proposed && JSON.stringify(proposed) !== JSON.stringify(current) && isCompilable(proposed)) {
        return { isAutoFixable: true, suggestedFixAction: 'PATCH_FLOW_BLUEPRINT', patchedBlueprint: proposed };
      }
      return { isAutoFixable: false, suggestedFixAction: 'NONE' };
    default:
      return { isAutoFixable: false, suggestedFixAction: 'NONE' };
  }
}

/**
 * Non-fixable failures wait for the founder. Fixable ones are retried automatically until
 * MAX_AUTO_FIX_RETRIES fixes have been applied, after which the job is marked FAILED.
 */
export function decideFailureOutcome(report: Pick<DiagnosticReport, 'isAutoFixable'>, retryCount: number): FailureOutcome {
  if (!report.isAutoFixable) return 'NEEDS_USER_ACTION';
  return retryCount < MAX_AUTO_FIX_RETRIES ? 'AUTO_FIXING' : 'FAILED';
}

/** Redacts account identifiers, ARNs, access keys, and tokens before any text leaves the server. */
export function sanitiseAwsText(text: string): string {
  return text
    .replace(/arn:aws[\w-]*:[^\s"',}\]]+/g, '[REDACTED_ARN]')
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED_KEY_ID]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED_JWT]')
    .replace(/\b\d{12}\b/g, '[REDACTED_ACCOUNT]')
    .replace(/\b[A-Za-z0-9/+=]{40,}\b/g, '[REDACTED_TOKEN]')
    .replace(/((?:session|security)?token|password|secret)(["'\s:=]+)[^\s"',}]+/gi, '$1$2[REDACTED]');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The AWS SDK puts the error code on `name`. Our own ProvisioningError is not an AWS code. */
function awsCodeFromError(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name === 'ProvisioningError' || error.name === 'Error') return undefined;
  return error.name;
}

/** Runs one evidence lookup and returns the fallback instead of throwing, so one failing source cannot hide the others. */
async function settle<T>(task: Promise<T>, fallback: T, label: string): Promise<T> {
  try {
    return await task;
  } catch (error) {
    console.warn(`${label} failed during diagnosis`, errorText(error));
    return fallback;
  }
}

/** CloudTrail accepts one LookupAttribute per call, so each source is queried separately. */
async function lookupSourceErrors(client: CloudTrailClient, source: string): Promise<AwsErrorEvent[]> {
  const response = await client.send(
    new LookupEventsCommand({
      LookupAttributes: [{ AttributeKey: 'EventSource', AttributeValue: source }],
      StartTime: new Date(Date.now() - DIAGNOSIS_LOOKBACK_MS),
      EndTime: new Date(),
      MaxResults: MAX_LOOKUP_EVENTS,
    }),
  );

  const events: AwsErrorEvent[] = [];
  for (const event of response.Events ?? []) {
    if (!event.CloudTrailEvent) continue;
    let json: unknown;
    try {
      json = JSON.parse(event.CloudTrailEvent);
    } catch {
      continue;
    }
    const record = CloudTrailRecordSchema.safeParse(json);
    if (record.success && record.data.errorCode) {
      events.push({
        source,
        eventName: record.data.eventName,
        eventTime: record.data.eventTime,
        errorCode: record.data.errorCode,
        errorMessage: record.data.errorMessage,
      });
    }
  }
  return events;
}

/** Reads recent error lines from the Connect instance's log group. Returns nothing if the group does not exist yet. */
async function fetchConnectLogLines(input: DiagnosisInput, credentials: ReturnType<typeof createCustomerCredentialProvider>): Promise<string[]> {
  if (!input.instanceAlias) return [];

  const client = new CloudWatchLogsClient({ region: input.region, credentials });
  const now = Date.now();
  try {
    const response = await client.send(
      new FilterLogEventsCommand({
        logGroupName: `/aws/connect/${input.instanceAlias.toLowerCase()}`,
        startTime: now - DIAGNOSIS_LOOKBACK_MS,
        endTime: now,
        filterPattern: '?ERROR ?Error ?Failed ?Denied',
        limit: MAX_CONNECT_LOG_LINES,
      }),
    );
    return (response.events ?? []).map((event) => event.message ?? '').filter((line) => line.length > 0);
  } catch (error) {
    if (error instanceof LogGroupNotFoundException) return [];
    throw error;
  }
}

/** Collects AWS-side evidence for a failure. Every lookup is optional, so this never throws. */
async function gatherEvidence(input: DiagnosisInput): Promise<{ events: AwsErrorEvent[]; logLines: string[] }> {
  if (!input.roleArn || !input.externalId) return { events: [], logLines: [] };

  const credentials = createCustomerCredentialProvider(input.roleArn, input.externalId, input.region);
  const cloudTrail = new CloudTrailClient({ region: input.region, credentials });
  const [eventsBySource, logLines] = await Promise.all([
    Promise.all(
      CLOUDTRAIL_SOURCES.map((source) =>
        settle(lookupSourceErrors(cloudTrail, source), [] as AwsErrorEvent[], `CloudTrail lookup for ${source}`),
      ),
    ),
    settle(fetchConnectLogLines(input, credentials), [] as string[], 'CloudWatch Logs lookup'),
  ]);
  return { events: eventsBySource.flat(), logLines };
}

/** Sanitises before truncating so a cut cannot leave a secret partly visible. */
function buildEvidenceSummary(events: AwsErrorEvent[], logLines: string[]): string {
  const summary = JSON.stringify({
    recentAwsErrors: events.slice(0, MAX_EVIDENCE_EVENTS).map((event) => ({
      ...event,
      errorMessage: event.errorMessage ? sanitiseAwsText(event.errorMessage).slice(0, MAX_MESSAGE_CHARS) : undefined,
    })),
    connectLogLines: logLines.slice(0, MAX_CONNECT_LOG_LINES).map((line) => sanitiseAwsText(line).slice(0, MAX_MESSAGE_CHARS)),
  });
  return summary.slice(0, MAX_EVIDENCE_CHARS);
}

async function classifyWithGemini(prompt: string): Promise<Classification> {
  const response = await withRetry(() =>
    genAI.models.generateContent({
      model: env.GEMINI_MODEL,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        systemInstruction: DIAGNOSIS_SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseJsonSchema: classificationJsonSchema,
      },
    }),
  );

  if (!response.text) {
    throw new Error('Gemini returned an empty diagnosis');
  }
  return ClassificationSchema.parse(JSON.parse(response.text));
}

/**
 * Builds a diagnostic report for a failed provisioning attempt. Never throws: if AWS evidence or
 * Gemini is unavailable, the category falls back to the AWS error code.
 */
export async function diagnoseProvisioningFailure(input: DiagnosisInput): Promise<DiagnosticReport> {
  const message = sanitiseAwsText(errorText(input.error)).slice(0, MAX_MESSAGE_CHARS);
  const ownCode = awsCodeFromError(input.error);

  const { events, logLines } = await gatherEvidence(input);
  const awsErrorCode = ownCode ?? events[0]?.errorCode;
  const evidenceSummary = buildEvidenceSummary(events, logLines);

  let classification: Classification;
  try {
    classification = await classifyWithGemini(
      JSON.stringify({
        failedStep: input.failedStep,
        errorMessage: message,
        awsErrorCode: awsErrorCode ?? null,
        currentBlueprint: input.blueprint ?? null,
        awsEvidence: evidenceSummary,
      }),
    );
  } catch (geminiError) {
    console.warn('Gemini diagnosis failed; using error-code fallback', errorText(geminiError));
    classification = {
      category: classifyFromErrorCode(awsErrorCode, message),
      rootCauseSummary: `Setup stopped at ${input.failedStep}${awsErrorCode ? ` with ${awsErrorCode}` : ''}.`,
      userActionSteps: [],
      patchedBlueprint: null,
    };
  }

  const fix = decideFix(classification.category, classification.patchedBlueprint, input.blueprint);
  return DiagnosticReportSchema.parse({
    category: classification.category,
    isAutoFixable: fix.isAutoFixable,
    rootCauseSummary: classification.rootCauseSummary,
    userActionSteps: classification.userActionSteps,
    suggestedFixAction: fix.suggestedFixAction,
    patchedBlueprint: fix.patchedBlueprint,
    rawEvidenceSummary: evidenceSummary,
    failedStep: input.failedStep,
    awsErrorCode,
    diagnosedAt: new Date().toISOString(),
  });
}
