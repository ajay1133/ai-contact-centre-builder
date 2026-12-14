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
  'COMPLETED',
  'FAILED',
] as const;

export type ProvisioningJobStatus = (typeof PROVISIONING_JOB_STATUSES)[number];

export interface ProvisioningJob {
  id: string;
  jobType: ProvisioningJobType;
  status: ProvisioningJobStatus;
  currentStep: string;
  progressPercent: number;
  provisionedArtifacts: Record<string, unknown>;
  errorMessage?: string;
}

export const ProvisioningJobSchema: z.ZodType<ProvisioningJob> = z.object({
  id: z.string().uuid(),
  jobType: z.enum(PROVISIONING_JOB_TYPES),
  status: z.enum(PROVISIONING_JOB_STATUSES),
  currentStep: z.string().min(1),
  progressPercent: z.number().int().min(0).max(100),
  provisionedArtifacts: z.record(z.string(), z.unknown()),
  errorMessage: z.string().optional(),
});
