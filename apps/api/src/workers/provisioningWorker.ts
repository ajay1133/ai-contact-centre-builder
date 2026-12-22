import { randomBytes, randomInt } from 'node:crypto';
import {
  AssociatePhoneNumberContactFlowCommand,
  AssociateRoutingProfileQueuesCommand,
  ClaimPhoneNumberCommand,
  ConnectClient,
  CreateContactFlowCommand,
  CreateInstanceCommand,
  CreateQueueCommand,
  CreateRoutingProfileCommand,
  CreateUserCommand,
  DeleteInstanceCommand,
  DescribeInstanceCommand,
  ListContactFlowsCommand,
  ListHoursOfOperationsCommand,
  ListQueuesCommand,
  ListRoutingProfilesCommand,
  ListSecurityProfilesCommand,
  ListUsersCommand,
  ResourceNotFoundException,
  SearchAvailablePhoneNumbersCommand,
  UpdateContactFlowContentCommand,
} from '@aws-sdk/client-connect';
import {
  CompilableBlueprintSchema,
  FlowBlueprintIRSchema,
  PROVISIONING_JOB_TYPES,
  type DiagnosticReport,
  type FlowBlueprintIR,
} from '@connect-ai/shared';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { archiveProvisioningMessage, readProvisioningMessage, type QueueMessageRow } from '../lib/queue.js';
import { encryptSecret } from '../lib/secretBox.js';
import { prisma } from '../lib/prisma.js';
import { createCustomerCredentialProvider } from '../services/awsStsService.js';
import { compileBlueprintToConnectFlow, parseQueuePlaceholder, type ConnectFlowJson } from '../services/flowCompiler.js';
import { decideFailureOutcome, diagnoseProvisioningFailure, type FailureOutcome } from '../services/awsDiagnosticsService.js';

const POLL_IDLE_MS = 3000;
const MESSAGE_VISIBILITY_SECONDS = 300;
/** Jobs that must not run again from the queue: finished, or waiting for the founder to resume them. */
const TERMINAL_OR_WAITING_STATUSES = new Set(['COMPLETED', 'FAILED', 'NEEDS_USER_ACTION']);
const SHUTDOWN_GRACE_MS = 30_000;

const INSTANCE_DELETE_POLL_MS = 10_000;
const INSTANCE_DELETE_TIMEOUT_MS = 10 * 60_000;
const DELETE_COOLDOWN_MS = 15_000;
const INSTANCE_ACTIVE_POLL_MS = 15_000;
const INSTANCE_ACTIVE_TIMEOUT_MS = 6 * 60_000;

const PASSWORD_SETS = {
  upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
  lower: 'abcdefghijkmnopqrstuvwxyz',
  digit: '23456789',
  symbol: '!@#$%^&*',
} as const;

export class ProvisioningError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'ProvisioningError';
    this.retryable = retryable;
  }
}

export const provisioningPayloadSchema = z
  .object({
    jobId: z.uuid(),
    userId: z.uuid(),
    awsConnectionId: z.uuid(),
    chatSessionId: z.uuid().nullable(),
    action: z.enum(PROVISIONING_JOB_TYPES),
  })
  .refine((payload) => payload.action === 'DELETE' || payload.chatSessionId !== null, {
    message: 'chatSessionId is required for CREATE and RECREATE',
  });

export type ProvisioningPayload = z.infer<typeof provisioningPayloadSchema>;

export interface QueueArtifact {
  queueId: string;
  queueArn: string;
}

export interface UserArtifact {
  username: string;
  roleName: string;
  userId: string;
}

export interface ProvisioningArtifacts {
  oldInstanceDeleted?: boolean;
  instanceId?: string;
  instanceArn?: string;
  instanceAlias?: string;
  /** Kept so an auto-fix that renames the alias can reuse the same suffix on the next attempt. */
  aliasSuffix?: string;
  instanceActive?: boolean;
  serviceRole?: string;
  accessUrl?: string;
  hoursOfOperationId?: string;
  queues?: Record<string, QueueArtifact>;
  routingProfileId?: string;
  securityProfiles?: Record<string, string>;
  users?: UserArtifact[];
  contactFlowId?: string;
  contactFlowArn?: string;
  phoneNumber?: string;
  phoneNumberId?: string;
  phoneAssociated?: boolean;
  phoneWarning?: string;
}

const pgmqMessageSchema = z.object({
  msg_id: z.number().int(),
  read_ct: z.number().int(),
  message: z.unknown(),
});

type PgmqMessage = z.infer<typeof pgmqMessageSchema>;

interface ConnectionRow {
  id: string;
  userId: string;
  externalId: string;
  iamRoleArn: string | null;
  awsRegion: string;
  status: string;
}

interface JobRow {
  id: string;
  userId: string;
  awsConnectionId: string;
  chatSessionId: string | null;
  jobType: string;
  status: string;
  currentStep: string;
  provisionedArtifacts: ProvisioningArtifacts | null;
  retryCount: number;
  diagnosticReport: DiagnosticReport | null;
  createdAt: Date;
}

interface ChatSessionRow {
  latestIr: unknown;
  compiledFlowJson: ConnectFlowJson | null;
  isApproved: boolean;
}

interface JobContext {
  jobId: string;
  userId: string;
  awsConnectionId: string;
  instanceAliasPrefix: string;
  connect: ConnectClient;
  artifacts: ProvisioningArtifacts;
}

interface CreateContext extends JobContext {
  blueprint: FlowBlueprintIR;
  flow: ConnectFlowJson;
}

export function buildUsername(roleName: string, index: number): string {
  const slug = roleName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'agent';
  return `${slug}${String(index).padStart(2, '0')}`;
}

export function generateTempPassword(length = 16): string {
  const sets = Object.values(PASSWORD_SETS);
  const all = sets.join('');
  const chars = sets.map((set) => set[randomInt(set.length)]);
  while (chars.length < length) {
    chars.push(all[randomInt(all.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function resolveQueuePlaceholders<T>(value: T, queueArns: Record<string, string>): T {
  const resolved = resolveNode(value, queueArns);
  if (JSON.stringify(resolved).includes('{{QUEUE_ARN:')) {
    throw new ProvisioningError('Compiled flow still contains unresolved queue placeholders', false);
  }
  return resolved as T;
}

function resolveNode(node: unknown, queueArns: Record<string, string>): unknown {
  if (typeof node === 'string') {
    const queueName = parseQueuePlaceholder(node);
    if (queueName === undefined) {
      return node;
    }
    if (!Object.hasOwn(queueArns, queueName)) {
      throw new ProvisioningError(`No queue ARN exists for placeholder "${queueName}"`, false);
    }
    return queueArns[queueName];
  }
  if (Array.isArray(node)) {
    return node.map((item) => resolveNode(item, queueArns));
  }
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) => [key, resolveNode(child, queueArns)]),
    );
  }
  return node;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireArtifact<T>(value: T | undefined, name: string): T {
  if (value === undefined) {
    throw new ProvisioningError(`Missing provisioning artifact "${name}"`, false);
  }
  return value;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function listAll<TPage extends { NextToken?: string }, TItem>(
  fetchPage: (nextToken: string | undefined) => Promise<TPage>,
  pick: (page: TPage) => TItem[] | undefined,
): Promise<TItem[]> {
  const items: TItem[] = [];
  let nextToken: string | undefined;
  do {
    const page = await fetchPage(nextToken);
    items.push(...(pick(page) ?? []));
    nextToken = page.NextToken;
  } while (nextToken);
  return items;
}

async function updateJob(jobId: string, patch: Prisma.ProvisioningJobUncheckedUpdateInput): Promise<void> {
  try {
    await prisma.provisioningJob.updateMany({
      where: { id: jobId },
      data: { ...patch, updatedAt: new Date() },
    });
  } catch (error) {
    throw new Error(`Failed to update provisioning job: ${errorMessage(error)}`);
  }
}

async function loadJob(jobId: string): Promise<JobRow | null> {
  const data = await prisma.provisioningJob
    .findFirst({
      where: { id: jobId },
      select: {
        id: true,
        userId: true,
        awsConnectionId: true,
        chatSessionId: true,
        jobType: true,
        status: true,
        currentStep: true,
        provisionedArtifacts: true,
        retryCount: true,
        diagnosticReport: true,
        createdAt: true,
      },
    })
    .catch((error: unknown) => {
      throw new Error(`Failed to load provisioning job: ${errorMessage(error)}`);
    });
  if (!data) {
    return null;
  }
  return {
    ...data,
    provisionedArtifacts: data.provisionedArtifacts as ProvisioningArtifacts | null,
    diagnosticReport: data.diagnosticReport as DiagnosticReport | null,
  };
}



async function archiveMessage(msgId: number): Promise<void> {
  try {
    await archiveProvisioningMessage(msgId);
  } catch (error) {
    throw new Error(`Failed to archive provisioning message: ${errorMessage(error)}`);
  }
}

async function readNextMessage(): Promise<PgmqMessage | undefined> {
  let row: QueueMessageRow | undefined;
  try {
    row = await readProvisioningMessage(MESSAGE_VISIBILITY_SECONDS);
  } catch (error) {
    throw new Error(`Failed to read provisioning queue: ${errorMessage(error)}`);
  }
  return row === undefined ? undefined : pgmqMessageSchema.parse(row);
}

async function loadConnectionForDiagnosis(
  payload: ProvisioningPayload,
): Promise<{ roleArn: string | null; externalId: string; region: string } | null> {
  let data: ConnectionRow | null;
  try {
    data = await prisma.awsConnection.findFirst({
      where: { id: payload.awsConnectionId, userId: payload.userId },
      select: { id: true, userId: true, externalId: true, iamRoleArn: true, awsRegion: true, status: true },
    });
  } catch {
    return null;
  }
  if (!data) {
    return null;
  }
  return { roleArn: data.iamRoleArn, externalId: data.externalId, region: data.awsRegion };
}

async function loadVerifiedConnection(payload: ProvisioningPayload) {
  let data: ConnectionRow | null;
  try {
    data = await prisma.awsConnection.findFirst({
      where: { id: payload.awsConnectionId, userId: payload.userId },
      select: { id: true, userId: true, externalId: true, iamRoleArn: true, awsRegion: true, status: true },
    });
  } catch (error) {
    throw new Error(`Failed to load aws_connections: ${errorMessage(error)}`);
  }
  if (!data || data.status !== 'VERIFIED' || !data.iamRoleArn) {
    throw new ProvisioningError('AWS connection is not verified', false);
  }
  return {
    roleArn: data.iamRoleArn,
    externalId: data.externalId,
    region: data.awsRegion,
  };
}

async function loadApprovedSession(userId: string, chatSessionId: string) {
  let data: ChatSessionRow | null;
  try {
    const row = await prisma.chatSession.findFirst({
      where: { id: chatSessionId, userId },
      select: { latestIr: true, compiledFlowJson: true, isApproved: true },
    });
    data = row && {
      ...row,
      compiledFlowJson: row.compiledFlowJson as ConnectFlowJson | null,
    };
  } catch (error) {
    throw new Error(`Failed to load chat session: ${errorMessage(error)}`);
  }
  if (!data || !data.isApproved || !data.compiledFlowJson) {
    throw new ProvisioningError('Approved chat session with a compiled flow was not found', false);
  }
  const blueprint = CompilableBlueprintSchema.safeParse(data.latestIr);
  if (!blueprint.success) {
    throw new ProvisioningError('Stored blueprint is invalid', false);
  }
  return { blueprint: blueprint.data, flow: data.compiledFlowJson };
}


async function storeTempPassword(jobId: string, username: string, password: string): Promise<void> {
  // Written immediately after CreateUser so the password survives retries and later failures.
  try {
    await prisma.provisioningSecret.create({
      data: {
        jobId,
        username,
        encryptedPassword: encryptSecret(password),
      },
    });
  } catch (error) {
    throw new Error(`Failed to store temporary password for "${username}": ${errorMessage(error)}`);
  }
}

async function saveProgress(ctx: JobContext, step: string, percent: number): Promise<void> {
  await updateJob(ctx.jobId, {
    currentStep: step,
    progressPercent: percent,
    provisionedArtifacts: ctx.artifacts as Prisma.InputJsonValue,
  });
}

async function completeJob(ctx: JobContext): Promise<void> {
  await updateJob(ctx.jobId, {
    status: 'COMPLETED',
    currentStep: 'FINALIZE',
    progressPercent: 100,
    provisionedArtifacts: ctx.artifacts as Prisma.InputJsonValue,
  });
}


async function waitForInstanceRemoval(connect: ConnectClient, instanceId: string): Promise<void> {
  const deadline = Date.now() + INSTANCE_DELETE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      await connect.send(new DescribeInstanceCommand({ InstanceId: instanceId }));
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        return;
      }
      throw error;
    }
    await sleep(INSTANCE_DELETE_POLL_MS);
  }
  throw new ProvisioningError('Timed out waiting for the existing Connect instance to be deleted', true);
}

async function deleteExistingInstance(ctx: JobContext): Promise<void> {
  if (!ctx.artifacts.oldInstanceDeleted) {
    let existing: { connectInstanceId: string | null } | null;
    try {
      existing = await prisma.contactCenter.findUnique({
        where: { awsConnectionId: ctx.awsConnectionId },
        select: { connectInstanceId: true },
      });
    } catch (error) {
      throw new Error(`Failed to load contact_centers: ${errorMessage(error)}`);
    }

    const instanceId = existing?.connectInstanceId;
    if (instanceId) {
      try {
        await ctx.connect.send(new DeleteInstanceCommand({ InstanceId: instanceId }));
      } catch (error) {
        if (!(error instanceof ResourceNotFoundException)) {
          throw error;
        }
      }
      await waitForInstanceRemoval(ctx.connect, instanceId);
      await sleep(DELETE_COOLDOWN_MS);
    }

    try {
      await prisma.contactCenter.deleteMany({ where: { awsConnectionId: ctx.awsConnectionId } });
    } catch (error) {
      throw new Error(`Failed to delete contact_centers row: ${errorMessage(error)}`);
    }
    ctx.artifacts.oldInstanceDeleted = true;
  }
  await saveProgress(ctx, 'DELETE_EXISTING_INSTANCE', 10);
}

async function createInstance(ctx: CreateContext): Promise<void> {
  if (!ctx.artifacts.instanceId) {
    const suffix = ctx.artifacts.aliasSuffix ?? randomBytes(2).toString('hex');
    const alias = `${ctx.instanceAliasPrefix}-${suffix}`;
    // The token combines job id and suffix: a retried call with the same alias returns the same instance,
    // while an alias-conflict fix with a new suffix is a distinct request.
    const response = await ctx.connect.send(
      new CreateInstanceCommand({
        IdentityManagementType: 'CONNECT_MANAGED',
        InstanceAlias: alias,
        InboundCallsEnabled: true,
        OutboundCallsEnabled: true,
        ClientToken: `${ctx.jobId}-${suffix}`,
      }),
    );
    if (!response.Id) {
      throw new ProvisioningError('CreateInstance returned no instance id', true);
    }
    ctx.artifacts.instanceId = response.Id;
    ctx.artifacts.instanceArn = response.Arn;
    ctx.artifacts.instanceAlias = alias;
    ctx.artifacts.aliasSuffix = suffix;
  }
  await saveProgress(ctx, 'CREATE_INSTANCE', 20);
}

async function waitForInstanceActive(ctx: CreateContext): Promise<void> {
  if (!ctx.artifacts.instanceActive) {
    const instanceId = requireArtifact(ctx.artifacts.instanceId, 'instanceId');
    const alias = requireArtifact(ctx.artifacts.instanceAlias, 'instanceAlias');
    const deadline = Date.now() + INSTANCE_ACTIVE_TIMEOUT_MS;

    for (;;) {
      const { Instance } = await ctx.connect.send(new DescribeInstanceCommand({ InstanceId: instanceId }));
      if (Instance?.InstanceStatus === 'ACTIVE') {
        ctx.artifacts.instanceActive = true;
        ctx.artifacts.instanceArn = Instance.Arn ?? ctx.artifacts.instanceArn;
        ctx.artifacts.serviceRole = Instance.ServiceRole;
        ctx.artifacts.accessUrl = Instance.InstanceAccessUrl ?? `https://${alias}.my.connect.aws`;
        break;
      }
      if (Instance?.InstanceStatus === 'CREATION_FAILED') {
        throw new ProvisioningError('Amazon Connect reported that instance creation failed', false);
      }
      if (Date.now() >= deadline) {
        throw new ProvisioningError('Timed out waiting for the Connect instance to become ACTIVE', true);
      }
      await sleep(INSTANCE_ACTIVE_POLL_MS);
    }
  }
  await saveProgress(ctx, 'WAIT_INSTANCE_ACTIVE', 45);
}

async function configureHoursAndQueues(ctx: CreateContext): Promise<void> {
  const instanceId = requireArtifact(ctx.artifacts.instanceId, 'instanceId');

  if (!ctx.artifacts.hoursOfOperationId) {
    const hours = await listAll(
      (NextToken) => ctx.connect.send(new ListHoursOfOperationsCommand({ InstanceId: instanceId, NextToken })),
      (page) => page.HoursOfOperationSummaryList,
    );
    const selected = hours.find((hour) => hour.Name === 'Basic Hours') ?? hours[0];
    if (!selected?.Id) {
      throw new ProvisioningError('No hours of operation exist on the Connect instance', true);
    }
    ctx.artifacts.hoursOfOperationId = selected.Id;
  }
  const hoursOfOperationId = ctx.artifacts.hoursOfOperationId;

  const queues = ctx.artifacts.queues ?? {};
  ctx.artifacts.queues = queues;
  const pending = ctx.blueprint.queues.filter((queue) => !queues[queue.name]);

  if (pending.length > 0) {
    const existing = await listAll(
      (NextToken) =>
        ctx.connect.send(new ListQueuesCommand({ InstanceId: instanceId, QueueTypes: ['STANDARD'], NextToken })),
      (page) => page.QueueSummaryList,
    );

    for (const spec of pending) {
      const match = existing.find((queue) => queue.Name === spec.name);
      if (match?.Id && match.Arn) {
        queues[spec.name] = { queueId: match.Id, queueArn: match.Arn };
      } else {
        const created = await ctx.connect.send(
          new CreateQueueCommand({
            InstanceId: instanceId,
            Name: spec.name,
            Description: spec.description || undefined,
            HoursOfOperationId: hoursOfOperationId,
          }),
        );
        if (!created.QueueId || !created.QueueArn) {
          throw new ProvisioningError(`CreateQueue returned no id for "${spec.name}"`, true);
        }
        queues[spec.name] = { queueId: created.QueueId, queueArn: created.QueueArn };
        if (ctx.artifacts.routingProfileId) {
          await associateQueueWithProfile(ctx, ctx.artifacts.routingProfileId, created.QueueId);
        }
      }
      await saveProgress(ctx, 'CONFIGURE_HOURS_AND_QUEUES', 55);
    }
  }
  await saveProgress(ctx, 'CONFIGURE_HOURS_AND_QUEUES', 65);
}

async function associateQueueWithProfile(ctx: CreateContext, routingProfileId: string, queueId: string): Promise<void> {
  const instanceId = requireArtifact(ctx.artifacts.instanceId, 'instanceId');
  await ctx.connect.send(
    new AssociateRoutingProfileQueuesCommand({
      InstanceId: instanceId,
      RoutingProfileId: routingProfileId,
      QueueConfigs: [{ QueueReference: { QueueId: queueId, Channel: 'VOICE' }, Priority: 1, Delay: 0 }],
    }),
  );
}

async function createRoutingAndUsers(ctx: CreateContext): Promise<void> {
  const instanceId = requireArtifact(ctx.artifacts.instanceId, 'instanceId');
  const queues = requireArtifact(ctx.artifacts.queues, 'queues');
  const queueArtifacts = ctx.blueprint.queues.map((spec) => requireArtifact(queues[spec.name], `queue ${spec.name}`));
  const defaultQueue = queueArtifacts[0];
  if (!defaultQueue) {
    throw new ProvisioningError('The blueprint defines no queues', false);
  }

  if (!ctx.artifacts.routingProfileId) {
    const name = `${ctx.instanceAliasPrefix}-default-routing`;
    const existing = await listAll(
      (NextToken) => ctx.connect.send(new ListRoutingProfilesCommand({ InstanceId: instanceId, NextToken })),
      (page) => page.RoutingProfileSummaryList,
    );
    const match = existing.find((profile) => profile.Name === name);
    if (match?.Id) {
      ctx.artifacts.routingProfileId = match.Id;
      for (const queue of queueArtifacts) {
        await associateQueueWithProfile(ctx, match.Id, queue.queueId);
      }
    } else {
      const created = await ctx.connect.send(
        new CreateRoutingProfileCommand({
          InstanceId: instanceId,
          Name: name,
          Description: 'Default routing profile created by AI Contact Centre Builder',
          DefaultOutboundQueueId: defaultQueue.queueId,
          MediaConcurrencies: [{ Channel: 'VOICE', Concurrency: 1 }],
          QueueConfigs: queueArtifacts.map((queue) => ({
            QueueReference: { QueueId: queue.queueId, Channel: 'VOICE' },
            Priority: 1,
            Delay: 0,
          })),
        }),
      );
      if (!created.RoutingProfileId) {
        throw new ProvisioningError('CreateRoutingProfile returned no id', true);
      }
      ctx.artifacts.routingProfileId = created.RoutingProfileId;
    }
  }
  const routingProfileId = ctx.artifacts.routingProfileId;

  const neededProfiles = [...new Set(ctx.blueprint.roles.map((role) => role.securityProfile))];
  const profiles: Record<string, string> = ctx.artifacts.securityProfiles ?? {};
  if (neededProfiles.some((name) => profiles[name] === undefined)) {
    const all = await listAll(
      (NextToken) => ctx.connect.send(new ListSecurityProfilesCommand({ InstanceId: instanceId, NextToken })),
      (page) => page.SecurityProfileSummaryList,
    );
    for (const name of neededProfiles) {
      const match = all.find((profile) => profile.Name === name);
      if (!match?.Id) {
        throw new ProvisioningError(`Security profile "${name}" was not found on the instance`, false);
      }
      profiles[name] = match.Id;
    }
  }
  ctx.artifacts.securityProfiles = profiles;

  const planned = ctx.blueprint.roles.flatMap((role) =>
    Array.from({ length: role.count }, (_, index) => ({
      username: buildUsername(role.roleName, index + 1),
      roleName: role.roleName,
      securityProfileId: requireArtifact(profiles[role.securityProfile], role.securityProfile),
    })),
  );
  if (new Set(planned.map((user) => user.username)).size !== planned.length) {
    throw new ProvisioningError('Two agent roles produce the same username', false);
  }

  const users = ctx.artifacts.users ?? [];
  ctx.artifacts.users = users;
  const toCreate = planned.filter((user) => !users.some((created) => created.username === user.username));

  if (toCreate.length > 0) {
    const remoteIds = new Map<string, string>();
    const remoteUsers = await listAll(
      (NextToken) => ctx.connect.send(new ListUsersCommand({ InstanceId: instanceId, NextToken })),
      (page) => page.UserSummaryList,
    );
    for (const user of remoteUsers) {
      if (user.Username && user.Id) {
        remoteIds.set(user.Username, user.Id);
      }
    }

    for (const user of toCreate) {
      const existingId = remoteIds.get(user.username);
      if (existingId) {
        // The account exists from an earlier attempt, so its password is unknown.
        users.push({ username: user.username, roleName: user.roleName, userId: existingId });
      } else {
        const tempPassword = generateTempPassword();
        const created = await ctx.connect.send(
          new CreateUserCommand({
            InstanceId: instanceId,
            Username: user.username,
            Password: tempPassword,
            IdentityInfo: { FirstName: user.roleName, LastName: user.username.slice(-2) },
            PhoneConfig: { PhoneType: 'SOFT_PHONE', AutoAccept: false, AfterContactWorkTimeLimit: 0 },
            SecurityProfileIds: [user.securityProfileId],
            RoutingProfileId: routingProfileId,
          }),
        );
        if (!created.UserId) {
          throw new ProvisioningError(`CreateUser returned no id for "${user.username}"`, true);
        }
        await storeTempPassword(ctx.jobId, user.username, tempPassword);
        users.push({ username: user.username, roleName: user.roleName, userId: created.UserId });
      }
      await saveProgress(ctx, 'CREATE_ROUTING_AND_USERS', 75);
    }
  }
  await saveProgress(ctx, 'CREATE_ROUTING_AND_USERS', 80);
}

function resolvedFlow(ctx: CreateContext): ConnectFlowJson {
  const queues = requireArtifact(ctx.artifacts.queues, 'queues');
  const queueArns = Object.fromEntries(Object.entries(queues).map(([name, queue]) => [name, queue.queueArn]));
  return resolveQueuePlaceholders(ctx.flow, queueArns);
}

async function deployContactFlow(ctx: CreateContext): Promise<void> {
  const instanceId = requireArtifact(ctx.artifacts.instanceId, 'instanceId');
  const content = JSON.stringify(resolvedFlow(ctx));
  const name = `${ctx.instanceAliasPrefix}-main-flow`;

  const existing = await listAll(
    (NextToken) => ctx.connect.send(new ListContactFlowsCommand({ InstanceId: instanceId, NextToken })),
    (page) => page.ContactFlowSummaryList,
  );
  const match = existing.find((flow) => flow.Name === name && flow.Id);

  if (match?.Id) {
    await ctx.connect.send(
      new UpdateContactFlowContentCommand({ InstanceId: instanceId, ContactFlowId: match.Id, Content: content }),
    );
    ctx.artifacts.contactFlowId = match.Id;
    ctx.artifacts.contactFlowArn = match.Arn;
  } else {
    const created = await ctx.connect.send(
      new CreateContactFlowCommand({
        InstanceId: instanceId,
        Name: name,
        Type: 'CONTACT_FLOW',
        Content: content,
        Description: 'Main inbound flow generated by AI Contact Centre Builder',
      }),
    );
    if (!created.ContactFlowId) {
      throw new ProvisioningError('CreateContactFlow returned no id', true);
    }
    ctx.artifacts.contactFlowId = created.ContactFlowId;
    ctx.artifacts.contactFlowArn = created.ContactFlowArn;
  }
  await saveProgress(ctx, 'DEPLOY_CONTACT_FLOW', 90);
}

async function claimPhoneNumber(ctx: CreateContext): Promise<void> {
  const artifacts = ctx.artifacts;
  const contactFlowId = requireArtifact(artifacts.contactFlowId, 'contactFlowId');
  const instanceId = requireArtifact(artifacts.instanceId, 'instanceId');

  if (!artifacts.phoneNumberId && !artifacts.phoneWarning) {
    try {
      const search = await ctx.connect.send(
        new SearchAvailablePhoneNumbersCommand({
          TargetArn: artifacts.instanceArn,
          PhoneNumberCountryCode: 'US',
          PhoneNumberType: 'TOLL_FREE',
        }),
      );
      const candidate = search.AvailableNumbersList?.[0]?.PhoneNumber;
      if (!candidate) {
        throw new Error('No toll-free numbers are available');
      }
      const claimed = await ctx.connect.send(
        new ClaimPhoneNumberCommand({
          TargetArn: artifacts.instanceArn,
          PhoneNumber: candidate,
          PhoneNumberDescription: `${artifacts.instanceAlias ?? 'contact centre'} main line`,
        }),
      );
      if (!claimed.PhoneNumberId) {
        throw new Error('ClaimPhoneNumber returned no id');
      }
      artifacts.phoneNumber = candidate;
      artifacts.phoneNumberId = claimed.PhoneNumberId;
    } catch (error) {
      // Compliance and verification holds are surfaced to diagnosis so the founder or an auto-fix can act on them.
      if (/compliance|regulat|verification|on hold/i.test(errorMessage(error))) {
        throw error;
      }
      artifacts.phoneWarning = `Phone number could not be claimed: ${errorMessage(error)}`;
    }
  }

  if (artifacts.phoneNumberId && !artifacts.phoneAssociated) {
    try {
      await ctx.connect.send(
        new AssociatePhoneNumberContactFlowCommand({
          PhoneNumberId: artifacts.phoneNumberId,
          InstanceId: instanceId,
          ContactFlowId: contactFlowId,
        }),
      );
      artifacts.phoneAssociated = true;
    } catch (error) {
      artifacts.phoneWarning = `Phone number could not be linked to the contact flow: ${errorMessage(error)}`;
    }
  }
  await saveProgress(ctx, 'CLAIM_PHONE_NUMBER', 95);
}

async function finalizeContactCenter(ctx: CreateContext): Promise<void> {
  const artifacts = ctx.artifacts;
  const values = {
    userId: ctx.userId,
    awsConnectionId: ctx.awsConnectionId,
    connectInstanceId: requireArtifact(artifacts.instanceId, 'instanceId'),
    connectInstanceArn: artifacts.instanceArn ?? null,
    instanceAlias: requireArtifact(artifacts.instanceAlias, 'instanceAlias'),
    accessUrl: artifacts.accessUrl ?? null,
    claimedPhoneNumber: artifacts.phoneNumber ?? null,
    status: 'ACTIVE',
    blueprintIr: ctx.blueprint as unknown as Prisma.InputJsonValue,
    compiledConnectFlow: resolvedFlow(ctx) as unknown as Prisma.InputJsonValue,
    updatedAt: new Date(),
  };
  try {
    await prisma.contactCenter.upsert({
      where: { awsConnectionId: ctx.awsConnectionId },
      create: values,
      update: values,
    });
  } catch (error) {
    throw new Error(`Failed to save contact_centers: ${errorMessage(error)}`);
  }
  await completeJob(ctx);
}


async function runProvisioningJob(payload: ProvisioningPayload, job: JobRow): Promise<void> {
  const connection = await loadVerifiedConnection(payload);
  const session =
    payload.action === 'DELETE' || payload.chatSessionId === null
      ? undefined
      : await loadApprovedSession(payload.userId, payload.chatSessionId);

  await updateJob(job.id, { status: 'RUNNING', errorMessage: null });

  const connect = new ConnectClient({
    region: connection.region,
    credentials: createCustomerCredentialProvider(connection.roleArn, connection.externalId, connection.region),
  });
  const baseContext: JobContext = {
    jobId: job.id,
    userId: payload.userId,
    awsConnectionId: payload.awsConnectionId,
    instanceAliasPrefix: session?.blueprint.instanceAliasPrefix ?? 'connect',
    connect,
    artifacts: { ...((job.provisionedArtifacts ?? {}) as ProvisioningArtifacts) },
  };

  if (payload.action === 'DELETE') {
    await deleteExistingInstance(baseContext);
    await completeJob(baseContext);
    return;
  }
  if (!session) {
    throw new ProvisioningError('Approved chat session was not found', false);
  }

  const ctx: CreateContext = { ...baseContext, blueprint: session.blueprint, flow: session.flow };
  if (payload.action === 'RECREATE') {
    await deleteExistingInstance(ctx);
  }
  await createInstance(ctx);
  await waitForInstanceActive(ctx);
  await configureHoursAndQueues(ctx);
  await createRoutingAndUsers(ctx);
  await deployContactFlow(ctx);
  await claimPhoneNumber(ctx);
  await finalizeContactCenter(ctx);
}

async function handleMessage(message: PgmqMessage): Promise<void> {
  const parsed = provisioningPayloadSchema.safeParse(message.message);
  if (!parsed.success) {
    console.error(`Discarding invalid provisioning message ${message.msg_id}`, parsed.error.issues);
    const jobId = z.object({ jobId: z.uuid() }).safeParse(message.message).data?.jobId;
    if (jobId) {
      await updateJob(jobId, { status: 'FAILED', errorMessage: 'Invalid provisioning message' });
    }
    await archiveMessage(message.msg_id);
    return;
  }

  const payload = parsed.data;

  // An automatic fix re-runs the job in this loop. The message stays unarchived until the job finishes or waits for the founder.
  for (;;) {
    const job = await loadJob(payload.jobId);
    if (!job || TERMINAL_OR_WAITING_STATUSES.has(job.status)) {
      await archiveMessage(message.msg_id);
      return;
    }

    try {
      await runProvisioningJob(payload, job);
      await archiveMessage(message.msg_id);
      return;
    } catch (error) {
      const outcome = await handleProvisioningFailure(payload, error);
      if (outcome !== 'AUTO_FIXING') {
        await archiveMessage(message.msg_id);
        return;
      }
    }
  }
}

/** Loads the stored design so diagnosis can propose a corrected one. Returns undefined if it is not valid. */
async function loadDiagnosisBlueprint(payload: ProvisioningPayload): Promise<FlowBlueprintIR | undefined> {
  if (!payload.chatSessionId) return undefined;
  const row = await prisma.chatSession
    .findFirst({
      where: { id: payload.chatSessionId, userId: payload.userId },
      select: { latestIr: true },
    })
    .catch((error: unknown) => {
      throw new Error(`Failed to load chat session: ${errorMessage(error)}`);
    });
  const parsed = FlowBlueprintIRSchema.safeParse(row?.latestIr);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Applies the fix the diagnosis chose and marks the job AUTO_FIXING with one more retry counted.
 * A patched design is written to chat_sessions first, so the re-run compiles and deploys the corrected flow.
 */
async function applyDiagnosticFix(
  payload: ProvisioningPayload,
  report: DiagnosticReport,
  latest: JobRow | null,
  error: unknown,
): Promise<void> {
  const artifacts: ProvisioningArtifacts = { ...(latest?.provisionedArtifacts ?? {}) };

  switch (report.suggestedFixAction) {
    case 'APPEND_ALIAS_SUFFIX':
      artifacts.aliasSuffix = randomBytes(2).toString('hex');
      break;
    case 'SKIP_PHONE_NUMBER':
      artifacts.phoneWarning = `Phone number skipped automatically: ${report.rootCauseSummary}`;
      break;
    case 'PATCH_FLOW_BLUEPRINT': {
      const patched = report.patchedBlueprint;
      if (!patched || !payload.chatSessionId) {
        throw new ProvisioningError('Diagnosis proposed a flow patch without a design to apply it to', false);
      }
      const { connectFlowJson } = compileBlueprintToConnectFlow(patched);
      try {
        await prisma.chatSession.updateMany({
          where: { id: payload.chatSessionId, userId: payload.userId },
          data: {
            latestIr: patched as unknown as Prisma.InputJsonValue,
            compiledFlowJson: connectFlowJson as unknown as Prisma.InputJsonValue,
            updatedAt: new Date(),
          },
        });
      } catch (patchError) {
        throw new Error(`Failed to store patched blueprint: ${errorMessage(patchError)}`);
      }
      break;
    }
    default:
      break;
  }

  await updateJob(payload.jobId, {
    status: 'AUTO_FIXING',
    errorMessage: errorMessage(error),
    diagnosticReport: report as unknown as Prisma.InputJsonValue,
    retryCount: (latest?.retryCount ?? 0) + 1,
    provisionedArtifacts: artifacts as Prisma.InputJsonValue,
  });
}

/** Diagnoses a failed run and records the outcome. AUTO_FIXING means a fix was applied and the job should run again. */
async function handleProvisioningFailure(payload: ProvisioningPayload, error: unknown): Promise<FailureOutcome> {
  console.error(`Provisioning job ${payload.jobId} failed`, error);

  const latest = await loadJob(payload.jobId);
  await updateJob(payload.jobId, { status: 'DIAGNOSING', errorMessage: errorMessage(error) });

  const connection = await loadConnectionForDiagnosis(payload);
  const report = await diagnoseProvisioningFailure({
    region: connection?.region ?? 'us-east-1',
    roleArn: connection?.roleArn ?? null,
    externalId: connection?.externalId ?? null,
    failedStep: latest?.currentStep ?? 'UNKNOWN',
    instanceAlias: latest?.provisionedArtifacts?.instanceAlias,
    blueprint: await loadDiagnosisBlueprint(payload),
    error,
  });

  const outcome = decideFailureOutcome(report, latest?.retryCount ?? 0);
  console.warn(`Provisioning job ${payload.jobId} diagnosed as ${report.category}; outcome ${outcome}`);

  if (outcome === 'AUTO_FIXING') {
    await applyDiagnosticFix(payload, report, latest, error);
  } else {
    await updateJob(payload.jobId, {
      status: outcome,
      errorMessage: errorMessage(error),
      diagnosticReport: report as unknown as Prisma.InputJsonValue,
    });
  }
  return outcome;
}


let running = false;
let loop: Promise<void> | undefined;
let wakeIdle: (() => void) | undefined;

function idleWait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wakeIdle = undefined;
      resolve();
    }, ms);
    wakeIdle = () => {
      clearTimeout(timer);
      wakeIdle = undefined;
      resolve();
    };
  });
}

async function runLoop(): Promise<void> {
  while (running) {
    try {
      const message = await readNextMessage();
      if (!message) {
        await idleWait(POLL_IDLE_MS);
        continue;
      }
      await handleMessage(message);
    } catch (error) {
      console.error('Provisioning worker error:', error);
      await idleWait(POLL_IDLE_MS);
    }
  }
}

export function startProvisioningWorker(): void {
  if (loop) {
    return;
  }
  running = true;
  loop = runLoop();
  console.log('Provisioning worker started');
}

export async function stopProvisioningWorker(): Promise<void> {
  if (!loop) {
    return;
  }
  running = false;
  wakeIdle?.();

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), SHUTDOWN_GRACE_MS);
    timer.unref();
  });
  const outcome = await Promise.race([loop.then(() => 'stopped' as const), timedOut]);
  clearTimeout(timer);
  if (outcome === 'timeout') {
    console.warn('Provisioning worker is still running a job; its message will be redelivered');
  }
  loop = undefined;
  console.log('Provisioning worker stopped');
}
