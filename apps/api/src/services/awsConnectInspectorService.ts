import { ConnectClient, DescribeContactFlowCommand, DescribeHoursOfOperationCommand, DescribeQueueCommand, DescribeRoutingProfileCommand, DescribeUserCommand, ListContactFlowsCommand, ListHoursOfOperationsCommand, ListInstancesCommand, ListPhoneNumbersV2Command, ListQueuesCommand, ListRoutingProfileQueuesCommand, ListRoutingProfilesCommand, ListSecurityProfilesCommand, ListUsersCommand, type HoursOfOperationConfig } from '@aws-sdk/client-connect';
import {
  ContactCenterSnapshotSchema,
  FlowBlueprintIRSchema,
  type ContactCenterSnapshot,
  type FlowBlueprintIR,
  type QueueSpec,
  type ReactFlowGraph,
  type RoutingRuleSpec,
  type SnapshotContactFlow,
  type SnapshotHoursOfOperation,
  type SnapshotPhoneNumber,
  type SnapshotQueue,
  type SnapshotRoutingProfile,
  type SnapshotUser,
} from '@connect-ai/shared';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import {
  compileBlueprintToConnectFlow,
  LEX_PLACEHOLDER_TEXT,
  parseQueuePlaceholder,
} from './flowCompiler.js';
import { createCustomerCredentialProvider } from './awsStsService.js';

export interface VerifiedConnection {
  id: string;
  external_id: string;
  iam_role_arn: string;
  aws_region: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadVerifiedConnection(userId: string): Promise<VerifiedConnection | null> {
  let data;
  try {
    data = await prisma.awsConnection.findUnique({
      where: { userId },
      select: { id: true, externalId: true, iamRoleArn: true, awsRegion: true, status: true },
    });
  } catch (error) {
    throw new Error(`Failed to load aws_connections: ${errorMessage(error)}`);
  }
  if (!data || data.status !== 'VERIFIED' || !data.iamRoleArn) {
    return null;
  }
  return {
    id: data.id,
    external_id: data.externalId,
    iam_role_arn: data.iamRoleArn,
    aws_region: data.awsRegion,
  };
}

export function createConnectClientForConnection(connection: VerifiedConnection): ConnectClient {
  return new ConnectClient({
    region: connection.aws_region,
    credentials: createCustomerCredentialProvider(
      connection.iam_role_arn,
      connection.external_id,
      connection.aws_region,
    ),
  });
}

/** Walks every page of a Connect list operation. */
export async function listAll<Page extends { NextToken?: string | undefined }, Item>(
  fetchPage: (nextToken: string | undefined) => Promise<Page>,
  pick: (page: Page) => Item[] | undefined,
): Promise<Item[]> {
  const items: Item[] = [];
  let nextToken: string | undefined;
  do {
    const page = await fetchPage(nextToken);
    items.push(...(pick(page) ?? []));
    nextToken = page.NextToken;
  } while (nextToken);
  return items;
}

/** Runs async work in fixed-size batches to stay under Connect's per-account rate limits. */
async function mapInBatches<T, R>(items: T[], batchSize: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    results.push(...(await Promise.all(items.slice(i, i + batchSize).map(fn))));
  }
  return results;
}

export interface DiscoveredInstance {
  instanceId: string;
  instanceAlias: string;
  instanceArn: string;
}

export async function discoverActiveInstance(client: ConnectClient): Promise<DiscoveredInstance | null> {
  const instances = await listAll(
    (NextToken) => client.send(new ListInstancesCommand({ NextToken, MaxResults: 100 })),
    (page) => page.InstanceSummaryList,
  );
  const active = instances.find((instance) => instance.InstanceStatus === 'ACTIVE' && instance.Id && instance.Arn);
  if (!active?.Id || !active.Arn) {
    return null;
  }
  return {
    instanceId: active.Id,
    instanceAlias: active.InstanceAlias ?? active.Id,
    instanceArn: active.Arn,
  };
}

const DAY_ORDER_PAD = (value: number | undefined) => String(value ?? 0).padStart(2, '0');

function summariseHoursConfig(config: HoursOfOperationConfig[] | undefined): string {
  const summary = (config ?? [])
    .map(
      (entry) =>
        `${entry.Day ?? 'UNKNOWN'} ${DAY_ORDER_PAD(entry.StartTime?.Hours)}:${DAY_ORDER_PAD(entry.StartTime?.Minutes)}-${DAY_ORDER_PAD(entry.EndTime?.Hours)}:${DAY_ORDER_PAD(entry.EndTime?.Minutes)}`,
    )
    .join('; ');
  return summary.slice(0, 500);
}

export interface SnapshotResult {
  snapshot: ContactCenterSnapshot;
  /** React Flow graphs for flows that the reverse parser could not map to a blueprint. */
  fallbackGraphs: Record<string, ReactFlowGraph>;
}

export async function fetchContactCenterSnapshot(
  connection: VerifiedConnection,
  instance: DiscoveredInstance,
): Promise<SnapshotResult> {
  const client = createConnectClientForConnection(connection);
  const instanceId = instance.instanceId;

  const hoursSummaries = await listAll(
    (NextToken) => client.send(new ListHoursOfOperationsCommand({ InstanceId: instanceId, NextToken, MaxResults: 100 })),
    (page) => page.HoursOfOperationSummaryList,
  );
  const hoursOfOperation: SnapshotHoursOfOperation[] = await mapInBatches(hoursSummaries, 10, async (summary) => {
    const detail = await client.send(
      new DescribeHoursOfOperationCommand({ InstanceId: instanceId, HoursOfOperationId: summary.Id }),
    );
    return {
      id: summary.Id!,
      name: detail.HoursOfOperation?.Name ?? summary.Name ?? summary.Id!,
      timeZone: detail.HoursOfOperation?.TimeZone ?? 'UTC',
      configSummary: summariseHoursConfig(detail.HoursOfOperation?.Config),
    };
  });

  const queueSummaries = await listAll(
    (NextToken) => client.send(new ListQueuesCommand({ InstanceId: instanceId, QueueTypes: ['STANDARD'], NextToken, MaxResults: 100 })),
    (page) => page.QueueSummaryList,
  );
  const queues: SnapshotQueue[] = await mapInBatches(queueSummaries, 10, async (summary) => {
    const detail = await client.send(new DescribeQueueCommand({ InstanceId: instanceId, QueueId: summary.Id }));
    return {
      id: summary.Id!,
      name: detail.Queue?.Name ?? summary.Name ?? summary.Id!,
      status: detail.Queue?.Status ?? 'UNKNOWN',
      hoursOfOperationId: detail.Queue?.HoursOfOperationId ?? null,
    };
  });

  const routingSummaries = await listAll(
    (NextToken) => client.send(new ListRoutingProfilesCommand({ InstanceId: instanceId, NextToken, MaxResults: 100 })),
    (page) => page.RoutingProfileSummaryList,
  );
  const routingProfiles: SnapshotRoutingProfile[] = await mapInBatches(routingSummaries, 10, async (summary) => {
    const id = summary.Id!;
    const [detail, queueConfigs] = await Promise.all([
      client.send(new DescribeRoutingProfileCommand({ InstanceId: instanceId, RoutingProfileId: id })),
      listAll(
        (NextToken) => client.send(new ListRoutingProfileQueuesCommand({ InstanceId: instanceId, RoutingProfileId: id, NextToken, MaxResults: 100 })),
        (page) => page.RoutingProfileQueueConfigSummaryList,
      ),
    ]);
    return {
      id,
      name: detail.RoutingProfile?.Name ?? summary.Name ?? id,
      defaultOutboundQueueId: detail.RoutingProfile?.DefaultOutboundQueueId ?? null,
      queueIds: queueConfigs.map((config) => config.QueueId!).filter(Boolean),
    };
  });

  const securityProfileSummaries = await listAll(
    (NextToken) => client.send(new ListSecurityProfilesCommand({ InstanceId: instanceId, NextToken, MaxResults: 100 })),
    (page) => page.SecurityProfileSummaryList,
  );
  const securityProfiles = securityProfileSummaries.map((profile) => ({
    id: profile.Id!,
    name: profile.Name ?? profile.Id!,
  }));

  const userSummaries = await listAll(
    (NextToken) => client.send(new ListUsersCommand({ InstanceId: instanceId, NextToken, MaxResults: 100 })),
    (page) => page.UserSummaryList,
  );
  const users: SnapshotUser[] = await mapInBatches(userSummaries, 10, async (summary) => {
    const detail = await client.send(new DescribeUserCommand({ InstanceId: instanceId, UserId: summary.Id }));
    return {
      id: summary.Id!,
      username: detail.User?.Username ?? summary.Username ?? summary.Id!,
      firstName: detail.User?.IdentityInfo?.FirstName ?? '',
      lastName: detail.User?.IdentityInfo?.LastName ?? '',
      routingProfileId: detail.User?.RoutingProfileId ?? null,
      securityProfileIds: detail.User?.SecurityProfileIds ?? [],
    };
  });

  const flowSummaries = await listAll(
    (NextToken) =>
      client.send(new ListContactFlowsCommand({ InstanceId: instanceId, ContactFlowTypes: ['CONTACT_FLOW'], NextToken, MaxResults: 100 })),
    (page) => page.ContactFlowSummaryList,
  );
  const queueNameById = new Map(queues.map((queue) => [queue.id, queue.name]));
  const fallbackGraphs: Record<string, ReactFlowGraph> = {};
  const contactFlows: SnapshotContactFlow[] = await mapInBatches(flowSummaries, 10, async (summary) => {
    const detail = await client.send(new DescribeContactFlowCommand({ InstanceId: instanceId, ContactFlowId: summary.Id }));
    const rawContentJson = detail.ContactFlow?.Content ?? '{}';
    const parsed = parseConnectFlowToBlueprint(rawContentJson, {
      queueNameById,
      fallbackAlias: instance.instanceAlias,
      fallbackTimezone: hoursOfOperation[0]?.timeZone ?? 'UTC',
    });
    if (!parsed.blueprint) {
      fallbackGraphs[summary.Id!] = parsed.fallbackGraph;
    }
    return {
      id: summary.Id!,
      name: detail.ContactFlow?.Name ?? summary.Name ?? summary.Id!,
      type: detail.ContactFlow?.Type ?? 'CONTACT_FLOW',
      rawContentJson,
      ...(parsed.blueprint ? { parsedBlueprint: parsed.blueprint } : {}),
    };
  });

  const phoneNumbers: SnapshotPhoneNumber[] = (
    await listAll(
      (NextToken) => client.send(new ListPhoneNumbersV2Command({ TargetArn: instance.instanceArn, NextToken, MaxResults: 100 })),
      (page) => page.ListPhoneNumbersSummaryList,
    )
  ).map((phone) => ({
    id: phone.PhoneNumberId!,
    phoneNumber: phone.PhoneNumber ?? '',
    targetArn: phone.TargetArn ?? null,
  }));

  const snapshot = ContactCenterSnapshotSchema.parse({
    instanceId,
    instanceAlias: instance.instanceAlias,
    instanceArn: instance.instanceArn,
    region: connection.aws_region,
    capturedAt: new Date().toISOString(),
    hoursOfOperation,
    queues,
    routingProfiles,
    securityProfiles,
    users,
    contactFlows,
    phoneNumbers,
  });

  return { snapshot, fallbackGraphs };
}

export async function saveSnapshot(
  userId: string,
  connectionId: string,
  snapshot: ContactCenterSnapshot,
): Promise<void> {
  const snapshotJson = snapshot as unknown as Prisma.InputJsonValue;
  try {
    await prisma.contactCenterSnapshot.upsert({
      where: { userId_instanceId: { userId, instanceId: snapshot.instanceId } },
      create: {
        userId,
        awsConnectionId: connectionId,
        instanceId: snapshot.instanceId,
        snapshot: snapshotJson,
      },
      update: {
        awsConnectionId: connectionId,
        snapshot: snapshotJson,
        updatedAt: new Date(),
      },
    });
  } catch (error) {
    throw new Error(`Failed to save contact_center_snapshots: ${errorMessage(error)}`);
  }
}

export async function loadSnapshot(userId: string, instanceId: string): Promise<ContactCenterSnapshot | null> {
  let data;
  try {
    data = await prisma.contactCenterSnapshot.findUnique({
      where: { userId_instanceId: { userId, instanceId } },
      select: { snapshot: true },
    });
  } catch (error) {
    throw new Error(`Failed to load contact_center_snapshots: ${errorMessage(error)}`);
  }
  if (!data) {
    return null;
  }
  return ContactCenterSnapshotSchema.parse(data.snapshot);
}

/* ------------------------------------------------------------------ */
/* Reverse parser: Connect flow JSON -> FlowBlueprintIR                */
/* ------------------------------------------------------------------ */

const RawFlowSchema = z.object({
  StartAction: z.string(),
  Actions: z.array(
    z.object({
      Identifier: z.string(),
      Type: z.string(),
      Parameters: z.record(z.string(), z.unknown()).default({}),
      Transitions: z
        .object({
          NextAction: z.string().optional(),
          Conditions: z
            .array(
              z.object({
                NextAction: z.string(),
                Condition: z.object({ Operands: z.array(z.string()).default([]) }).optional(),
              }),
            )
            .optional(),
          Errors: z.array(z.object({ NextAction: z.string(), ErrorType: z.string().optional() })).optional(),
        })
        .default({}),
    }),
  ),
  Metadata: z.record(z.string(), z.object({ position: z.object({ x: z.number(), y: z.number() }) }).partial()).optional(),
});

type RawFlow = z.infer<typeof RawFlowSchema>;
type RawAction = RawFlow['Actions'][number];

export interface ReverseParseContext {
  queueNameById: Map<string, string>;
  fallbackAlias: string;
  fallbackTimezone: string;
}

export interface ReverseParseResult {
  /** Set only when the whole flow matches the shape this app generates. */
  blueprint?: FlowBlueprintIR;
  unsupportedActionTypes: string[];
  fallbackGraph: ReactFlowGraph;
}

const KNOWN_ACTION_TYPES = new Set([
  'MessageParticipant',
  'GetParticipantInput',
  'UpdateContactTargetQueue',
  'TransferContactToQueue',
  'DisconnectParticipant',
]);

const QUEUE_ID_PATTERN = /\/queue\/([^/]+)$/;
const MENU_PROMPT_PATTERN = /Press ([0-9#*]) for (.+?)\.(?=\s|$)/g;
const FALLBACK_ROW_HEIGHT = 150;

function textParameter(action: RawAction): string | undefined {
  const text = action.Parameters.Text;
  return typeof text === 'string' ? text : undefined;
}

function buildFallbackGraph(flow: RawFlow): ReactFlowGraph {
  const nodes = flow.Actions.map((action, index) => {
    const text = textParameter(action);
    const detail = text ? text.slice(0, 120) : undefined;
    return {
      id: action.Identifier,
      type: 'generic',
      position: flow.Metadata?.[action.Identifier]?.position ?? { x: 0, y: index * FALLBACK_ROW_HEIGHT },
      data: { label: action.Type, details: detail },
    };
  });

  const edges: ReactFlowGraph['edges'] = [];
  for (const action of flow.Actions) {
    const transitions = action.Transitions;
    if (transitions.NextAction) {
      edges.push({ id: `${action.Identifier}->${transitions.NextAction}:next`, source: action.Identifier, target: transitions.NextAction });
    }
    for (const condition of transitions.Conditions ?? []) {
      edges.push({
        id: `${action.Identifier}->${condition.NextAction}:cond:${condition.Condition?.Operands.join(',') ?? ''}`,
        source: action.Identifier,
        target: condition.NextAction,
        label: condition.Condition?.Operands.join(', '),
      });
    }
    for (const error of transitions.Errors ?? []) {
      edges.push({
        id: `${action.Identifier}->${error.NextAction}:error:${error.ErrorType ?? ''}`,
        source: action.Identifier,
        target: error.NextAction,
        label: error.ErrorType,
      });
    }
  }
  return { nodes, edges };
}

/**
 * Maps a Connect flow back to the blueprint shape this app generates. Any block outside that shape
 * (or any unreachable block) leaves `blueprint` undefined, and the caller renders `fallbackGraph`.
 */
export function parseConnectFlowToBlueprint(
  rawContentJson: string,
  context: ReverseParseContext,
): ReverseParseResult {
  let flow: RawFlow;
  try {
    const parsed = RawFlowSchema.safeParse(JSON.parse(rawContentJson));
    if (!parsed.success) {
      return { unsupportedActionTypes: [], fallbackGraph: { nodes: [], edges: [] } };
    }
    flow = parsed.data;
  } catch {
    return { unsupportedActionTypes: [], fallbackGraph: { nodes: [], edges: [] } };
  }

  const unsupportedActionTypes = [
    ...new Set(flow.Actions.filter((action) => !KNOWN_ACTION_TYPES.has(action.Type)).map((action) => action.Type)),
  ];
  const fallbackGraph = buildFallbackGraph(flow);
  const blueprint = recogniseBlueprint(flow, context);
  return { blueprint, unsupportedActionTypes, fallbackGraph };
}

function recogniseBlueprint(flow: RawFlow, context: ReverseParseContext): FlowBlueprintIR | undefined {
  const actionById = new Map(flow.Actions.map((action) => [action.Identifier, action]));
  const visited = new Set<string>();

  const take = (id: string | undefined, expectedType: string): RawAction | undefined => {
    if (!id) return undefined;
    const action = actionById.get(id);
    if (!action || action.Type !== expectedType) return undefined;
    visited.add(id);
    return action;
  };

  const queueNames = new Map<string, QueueSpec>();
  const queueChainOwners = new Map<string, string>();

  /** Reads one queue chain: set queue -> transfer -> disconnect. Returns the queue name. */
  const readQueueChain = (setQueueId: string | undefined): string | undefined => {
    const setQueue = take(setQueueId, 'UpdateContactTargetQueue');
    if (!setQueue) return undefined;
    const rawQueueId = setQueue.Parameters.QueueId;
    if (typeof rawQueueId !== 'string') return undefined;
    const name = parseQueuePlaceholder(rawQueueId) ?? context.queueNameById.get(QUEUE_ID_PATTERN.exec(rawQueueId)?.[1] ?? '');
    if (!name) return undefined;

    const transfer = take(setQueue.Transitions.NextAction, 'TransferContactToQueue');
    if (!transfer) return undefined;
    const errorTargets = transfer.Transitions.Errors ?? [];
    const disconnectId = errorTargets[0]?.NextAction;
    if (!disconnectId || !errorTargets.every((error) => error.NextAction === disconnectId)) return undefined;
    if (!take(disconnectId, 'DisconnectParticipant')) return undefined;

    // A queue must be reached through exactly one chain; a second chain means the flow is not generated by this app.
    const chainOwner = queueChainOwners.get(name);
    if (chainOwner !== undefined && chainOwner !== setQueue.Identifier) return undefined;
    queueChainOwners.set(name, setQueue.Identifier);
    queueNames.set(name, { name, description: '' });
    return name;
  };

  const greeting = take(flow.StartAction, 'MessageParticipant');
  if (!greeting) return undefined;
  const welcomeGreeting = textParameter(greeting);
  if (!welcomeGreeting) return undefined;

  let cursor: string | undefined = greeting.Transitions.NextAction;
  let enableLexPlaceholder = false;
  const lexAction = cursor ? actionById.get(cursor) : undefined;
  if (lexAction?.Type === 'MessageParticipant' && textParameter(lexAction) === LEX_PLACEHOLDER_TEXT) {
    visited.add(lexAction.Identifier);
    enableLexPlaceholder = true;
    cursor = lexAction.Transitions.NextAction;
  }

  const routingRules: RoutingRuleSpec[] = [];
  const queueOrder: string[] = [];
  const next = cursor ? actionById.get(cursor) : undefined;

  if (next?.Type === 'GetParticipantInput') {
    const menu = take(next.Identifier, 'GetParticipantInput');
    if (!menu) return undefined;
    const labels = new Map<string, string>();
    for (const match of (textParameter(menu) ?? '').matchAll(MENU_PROMPT_PATTERN)) {
      labels.set(match[1]!, match[2]!);
    }

    // The fallback queue is the first queue block in the compiled flow, so it leads the queue list.
    const fallbackErrors = menu.Transitions.Errors ?? [];
    const fallbackQueueName = readQueueChain(fallbackErrors[0]?.NextAction);
    if (!fallbackQueueName) return undefined;
    queueOrder.push(fallbackQueueName);

    for (const condition of menu.Transitions.Conditions ?? []) {
      const targetQueue = readQueueChain(condition.NextAction);
      const dtmfKey = condition.Condition?.Operands[0];
      if (!targetQueue || !dtmfKey) return undefined;
      if (!queueOrder.includes(targetQueue)) queueOrder.push(targetQueue);
      routingRules.push({ dtmfKey, label: labels.get(dtmfKey) ?? targetQueue, targetQueue });
    }
  } else {
    const onlyQueue = readQueueChain(cursor);
    if (!onlyQueue) return undefined;
    queueOrder.push(onlyQueue);
  }

  if (visited.size !== flow.Actions.length) return undefined;

  const candidate: FlowBlueprintIR = {
    instanceAliasPrefix: context.fallbackAlias.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40) || 'imported',
    timezone: context.fallbackTimezone,
    welcomeGreeting,
    roles: [],
    queues: queueOrder.map((name) => queueNames.get(name)!),
    routingRules,
    enableLexPlaceholder,
  };

  const validated = FlowBlueprintIRSchema.safeParse(candidate);
  if (!validated.success) return undefined;
  try {
    compileBlueprintToConnectFlow(validated.data);
  } catch {
    return undefined;
  }
  return validated.data;
}
