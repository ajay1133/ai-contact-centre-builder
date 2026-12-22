import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Identity                                                            */
/* ------------------------------------------------------------------ */

export interface UserProfile {
  id: string;
  firebaseUid: string;
  email: string;
  phoneNumber: string;
  isVerified: boolean;
}

export const UserProfileSchema: z.ZodType<UserProfile> = z.object({
  id: z.string().uuid(),
  firebaseUid: z.string().min(1),
  email: z.string().email(),
  phoneNumber: z.string().min(1),
  isVerified: z.boolean(),
});

/* ------------------------------------------------------------------ */
/* AWS connection                                                      */
/* ------------------------------------------------------------------ */

export const AWS_CONNECTION_STATUSES = [
  'PENDING_SYNC',
  'VERIFIED',
  'INVALID_PERMISSIONS',
  'DISCONNECTED',
] as const;

export type AwsConnectionStatus = (typeof AWS_CONNECTION_STATUSES)[number];

export interface AwsConnection {
  id: string;
  userId: string;
  externalId: string;
  awsAccountId?: string;
  iamRoleArn?: string;
  awsRegion: string;
  status: AwsConnectionStatus;
}

export const AwsConnectionSchema: z.ZodType<AwsConnection> = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  externalId: z.string().uuid(),
  awsAccountId: z.string().regex(/^\d{12}$/).optional(),
  iamRoleArn: z
    .string()
    .regex(/^arn:aws[a-zA-Z-]*:iam::\d{12}:role\/.+$/)
    .optional(),
  awsRegion: z.string().min(1),
  status: z.enum(AWS_CONNECTION_STATUSES),
});

/* ------------------------------------------------------------------ */
/* Flow blueprint (Gemini IR -> deterministic compiler input)          */
/* ------------------------------------------------------------------ */

export const SECURITY_PROFILES = ['Admin', 'Agent', 'QualityAnalyst'] as const;

export type SecurityProfile = (typeof SECURITY_PROFILES)[number];

export interface AgentRoleSpec {
  roleName: string;
  count: number;
  securityProfile: SecurityProfile;
}

export const AgentRoleSpecSchema: z.ZodType<AgentRoleSpec> = z.object({
  roleName: z.string().min(1),
  count: z.number().int().min(0),
  securityProfile: z.enum(SECURITY_PROFILES),
});

export interface QueueSpec {
  name: string;
  description: string;
}

export const QueueSpecSchema: z.ZodType<QueueSpec> = z.object({
  name: z.string().min(1),
  description: z.string(),
});

export interface RoutingRuleSpec {
  dtmfKey: string;
  label: string;
  targetQueue: string;
}

export const RoutingRuleSpecSchema: z.ZodType<RoutingRuleSpec> = z.object({
  dtmfKey: z.string().regex(/^[0-9#*]$/),
  label: z.string().min(1),
  targetQueue: z.string().min(1),
});

export interface FlowBlueprintIR {
  instanceAliasPrefix: string;
  timezone: string;
  welcomeGreeting: string;
  roles: AgentRoleSpec[];
  queues: QueueSpec[];
  routingRules: RoutingRuleSpec[];
  enableLexPlaceholder: boolean;
}

export const FlowBlueprintIRSchema: z.ZodType<FlowBlueprintIR> = z.object({
  instanceAliasPrefix: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9-]+$/),
  timezone: z.string().min(1),
  welcomeGreeting: z.string().min(1),
  roles: z.array(AgentRoleSpecSchema),
  queues: z.array(QueueSpecSchema),
  routingRules: z.array(RoutingRuleSpecSchema),
  enableLexPlaceholder: z.boolean(),
});

// Stricter rules that must hold before a design can be approved or provisioned.
// Routing profiles are created from the queue list, so the queue check covers them.
export const CompilableBlueprintSchema: z.ZodType<FlowBlueprintIR> = FlowBlueprintIRSchema.superRefine(
  (ir, ctx) => {
    if (ir.queues.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['queues'], message: 'At least one queue is required' });
    }
    if (!ir.roles.some((role) => role.securityProfile === 'Admin' && role.count >= 1)) {
      ctx.addIssue({ code: 'custom', path: ['roles'], message: 'At least one Admin user is required' });
    }
  },
);

/* ------------------------------------------------------------------ */
/* Gemini architect response                                           */
/* ------------------------------------------------------------------ */

export interface GeminiArchitectResponse {
  assistantMessage: string;
  isReadyToCompile: boolean;
  missingInfoChecklist: string[];
  flowBlueprintIR: FlowBlueprintIR;
}

export const GeminiArchitectResponseSchema: z.ZodType<GeminiArchitectResponse> =
  z.object({
    assistantMessage: z.string().min(1),
    isReadyToCompile: z.boolean(),
    missingInfoChecklist: z.array(z.string()),
    flowBlueprintIR: FlowBlueprintIRSchema,
  });

/* ------------------------------------------------------------------ */
/* React Flow visual graph                                             */
/* ------------------------------------------------------------------ */

export interface ReactFlowNode {
  id: string;
  type?: string;
  position: { x: number; y: number };
  data: { label: string; details?: string };
}

export interface ReactFlowEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
}

export interface ReactFlowGraph {
  nodes: ReactFlowNode[];
  edges: ReactFlowEdge[];
}

export const ReactFlowGraphSchema: z.ZodType<ReactFlowGraph> = z.object({
  nodes: z.array(
    z.object({
      id: z.string().min(1),
      type: z.string().optional(),
      position: z.object({ x: z.number(), y: z.number() }),
      data: z.object({
        label: z.string(),
        details: z.string().optional(),
      }),
    }),
  ),
  edges: z.array(
    z.object({
      id: z.string().min(1),
      source: z.string().min(1),
      target: z.string().min(1),
      label: z.string().optional(),
    }),
  ),
});

/* ------------------------------------------------------------------ */
/* Provisioning jobs                                                   */
/* ------------------------------------------------------------------ */

export const PROVISIONING_JOB_TYPES = ['CREATE', 'RECREATE', 'DELETE'] as const;

export type ProvisioningJobType = (typeof PROVISIONING_JOB_TYPES)[number];

export const PROVISIONING_JOB_STATUSES = [
  'QUEUED',
  'RUNNING',
  'DIAGNOSING',
  'AUTO_FIXING',
  'NEEDS_USER_ACTION',
  'COMPLETED',
  'FAILED',
] as const;

export type ProvisioningJobStatus = (typeof PROVISIONING_JOB_STATUSES)[number];

export const DIAGNOSTIC_CATEGORIES = [
  'ALIAS_CONFLICT',
  'FLOW_VALIDATION',
  'PHONE_NUMBER_COMPLIANCE',
  'MISSING_IAM_PERMISSION',
  'QUOTA_EXCEEDED',
  'ACCOUNT_VERIFICATION_HOLD',
  'UNKNOWN',
] as const;

export type DiagnosticCategory = (typeof DIAGNOSTIC_CATEGORIES)[number];

export const DIAGNOSTIC_FIX_ACTIONS = [
  'APPEND_ALIAS_SUFFIX',
  'PATCH_FLOW_BLUEPRINT',
  'SKIP_PHONE_NUMBER',
  'NONE',
] as const;

export type DiagnosticFixAction = (typeof DIAGNOSTIC_FIX_ACTIONS)[number];

export const DiagnosticReportSchema = z.object({
  category: z.enum(DIAGNOSTIC_CATEGORIES),
  isAutoFixable: z.boolean(),
  rootCauseSummary: z.string().min(1),
  userActionSteps: z.array(z.string().min(1)),
  suggestedFixAction: z.enum(DIAGNOSTIC_FIX_ACTIONS),
  patchedBlueprint: FlowBlueprintIRSchema.optional(),
  rawEvidenceSummary: z.string(),
  failedStep: z.string().optional(),
  awsErrorCode: z.string().optional(),
  diagnosedAt: z.string().datetime(),
});

export type DiagnosticReport = z.infer<typeof DiagnosticReportSchema>;

export interface ProvisioningJob {
  id: string;
  jobType: ProvisioningJobType;
  status: ProvisioningJobStatus;
  currentStep: string;
  progressPercent: number;
  provisionedArtifacts: Record<string, unknown>;
  errorMessage?: string;
  diagnosticReport?: DiagnosticReport | null;
  retryCount?: number;
}

export const ProvisioningJobSchema: z.ZodType<ProvisioningJob> = z.object({
  id: z.string().uuid(),
  jobType: z.enum(PROVISIONING_JOB_TYPES),
  status: z.enum(PROVISIONING_JOB_STATUSES),
  currentStep: z.string().min(1),
  progressPercent: z.number().int().min(0).max(100),
  provisionedArtifacts: z.record(z.string(), z.unknown()),
  errorMessage: z.string().optional(),
  diagnosticReport: DiagnosticReportSchema.nullable().optional(),
  retryCount: z.number().int().min(0).optional(),
});

export const RevealedUserCredentialSchema = z.object({
  username: z.string().min(1),
  roleName: z.string().min(1),
  tempPassword: z.string().min(1).nullable(),
});

export const RevealCredentialsResponseSchema = z.object({
  users: z.array(RevealedUserCredentialSchema),
});

export type RevealCredentialsResponse = z.infer<typeof RevealCredentialsResponseSchema>;

/* ------------------------------------------------------------------ */
/* Day-2 management: live contact centre snapshot                      */
/* ------------------------------------------------------------------ */

export interface SnapshotHoursOfOperation {
  id: string;
  name: string;
  timeZone: string;
  configSummary: string;
}

export interface SnapshotQueue {
  id: string;
  name: string;
  status: string;
  hoursOfOperationId: string | null;
}

export interface SnapshotRoutingProfile {
  id: string;
  name: string;
  defaultOutboundQueueId: string | null;
  queueIds: string[];
}

export interface SnapshotNamedResource {
  id: string;
  name: string;
}

export interface SnapshotUser {
  id: string;
  username: string;
  firstName: string;
  lastName: string;
  routingProfileId: string | null;
  securityProfileIds: string[];
}

export interface SnapshotContactFlow {
  id: string;
  name: string;
  type: string;
  rawContentJson: string;
  parsedBlueprint?: FlowBlueprintIR;
}

export interface SnapshotPhoneNumber {
  id: string;
  phoneNumber: string;
  targetArn: string | null;
}

export interface ContactCenterSnapshot {
  instanceId: string;
  instanceAlias: string;
  instanceArn: string;
  region: string;
  capturedAt: string;
  hoursOfOperation: SnapshotHoursOfOperation[];
  queues: SnapshotQueue[];
  routingProfiles: SnapshotRoutingProfile[];
  securityProfiles: SnapshotNamedResource[];
  users: SnapshotUser[];
  contactFlows: SnapshotContactFlow[];
  phoneNumbers: SnapshotPhoneNumber[];
}

const SnapshotHoursOfOperationSchema: z.ZodType<SnapshotHoursOfOperation> = z.object({
  id: z.string().min(1),
  name: z.string(),
  timeZone: z.string(),
  configSummary: z.string(),
});

const SnapshotQueueSchema: z.ZodType<SnapshotQueue> = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string(),
  hoursOfOperationId: z.string().nullable(),
});

const SnapshotRoutingProfileSchema: z.ZodType<SnapshotRoutingProfile> = z.object({
  id: z.string().min(1),
  name: z.string(),
  defaultOutboundQueueId: z.string().nullable(),
  queueIds: z.array(z.string()),
});

const SnapshotNamedResourceSchema: z.ZodType<SnapshotNamedResource> = z.object({
  id: z.string().min(1),
  name: z.string(),
});

const SnapshotUserSchema: z.ZodType<SnapshotUser> = z.object({
  id: z.string().min(1),
  username: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  routingProfileId: z.string().nullable(),
  securityProfileIds: z.array(z.string()),
});

const SnapshotContactFlowSchema: z.ZodType<SnapshotContactFlow> = z.object({
  id: z.string().min(1),
  name: z.string(),
  type: z.string(),
  rawContentJson: z.string(),
  parsedBlueprint: FlowBlueprintIRSchema.optional(),
});

const SnapshotPhoneNumberSchema: z.ZodType<SnapshotPhoneNumber> = z.object({
  id: z.string().min(1),
  phoneNumber: z.string(),
  targetArn: z.string().nullable(),
});

export const ContactCenterSnapshotSchema: z.ZodType<ContactCenterSnapshot> = z.object({
  instanceId: z.string().min(1),
  instanceAlias: z.string().min(1),
  instanceArn: z.string().min(1),
  region: z.string().min(1),
  capturedAt: z.string().datetime(),
  hoursOfOperation: z.array(SnapshotHoursOfOperationSchema),
  queues: z.array(SnapshotQueueSchema),
  routingProfiles: z.array(SnapshotRoutingProfileSchema),
  securityProfiles: z.array(SnapshotNamedResourceSchema),
  users: z.array(SnapshotUserSchema),
  contactFlows: z.array(SnapshotContactFlowSchema),
  phoneNumbers: z.array(SnapshotPhoneNumberSchema),
});

/* ------------------------------------------------------------------ */
/* Day-2 management: AI change plans                                   */
/* ------------------------------------------------------------------ */

export const AUDIT_SEVERITIES = ['CRITICAL', 'WARNING', 'INFO'] as const;

export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];

export const MANAGED_ROLE_TYPES = ['ADMIN', 'SENIOR_EXEC', 'JUNIOR_EXEC'] as const;

export type ManagedRoleType = (typeof MANAGED_ROLE_TYPES)[number];

export const AuditFindingSchema = z.object({
  severity: z.enum(AUDIT_SEVERITIES),
  issue: z.string().min(1),
  fixDescription: z.string().min(1),
});

export type AuditFinding = z.infer<typeof AuditFindingSchema>;

export const HoursScheduleEntrySchema = z.object({
  day: z.string().min(1),
  startHour: z.number().int().min(0).max(23),
  startMinute: z.number().int().min(0).max(59),
  endHour: z.number().int().min(0).max(23),
  endMinute: z.number().int().min(0).max(59),
});

export const ChangePlanActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('CREATE_QUEUE'),
    name: z.string().min(1),
    description: z.string().optional(),
    hoursOfOperationId: z.string().min(1),
    routingProfileIds: z.array(z.string().min(1)).min(1).optional(),
  }),
  z.object({
    type: z.literal('UPDATE_HOURS'),
    hoursOfOperationId: z.string().min(1),
    name: z.string().min(1),
    timeZone: z.string().min(1),
    schedule: z.array(HoursScheduleEntrySchema),
  }),
  z.object({
    type: z.literal('CREATE_USERS'),
    users: z.array(
      z.object({
        username: z.string().min(1),
        firstName: z.string().min(1),
        lastName: z.string().min(1),
        roleType: z.enum(MANAGED_ROLE_TYPES),
      }),
    ),
  }),
  z.object({
    type: z.literal('UPDATE_CONTACT_FLOW'),
    contactFlowId: z.string().min(1),
    flowName: z.string().min(1),
    updatedBlueprint: FlowBlueprintIRSchema,
  }),
  z.object({
    type: z.literal('ASSOCIATE_PHONE_FLOW'),
    phoneNumberId: z.string().min(1),
    contactFlowId: z.string().min(1),
  }),
]);

export type ChangePlanAction = z.infer<typeof ChangePlanActionSchema>;

export const ChangePlanSchema = z.object({
  summary: z.string().min(1),
  auditFindings: z.array(AuditFindingSchema),
  actions: z.array(ChangePlanActionSchema),
});

export type ChangePlan = z.infer<typeof ChangePlanSchema>;

export const ApplyChangePlanResponseSchema = z.object({
  applyId: z.uuid(),
  status: z.enum(['COMPLETED', 'PARTIAL_FAILURE', 'FAILED']),
  actionResults: z.array(
    z.object({
      type: z.string(),
      status: z.enum(['SUCCESS', 'FAILED']),
      error: z.string().optional(),
    }),
  ),
  createdUsers: z
    .array(z.object({ username: z.string().min(1), temporaryPassword: z.string().min(1) }))
    .optional(),
  warnings: z.array(z.string()),
});

export type ApplyChangePlanResponse = z.infer<typeof ApplyChangePlanResponseSchema>;
