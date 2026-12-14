import { v4 as uuidv4 } from 'uuid';
import type {
  FlowBlueprintIR,
  ReactFlowEdge,
  ReactFlowGraph,
  ReactFlowNode,
} from '@connect-ai/shared';

export const CONNECT_FLOW_VERSION = '2019-10-30';
export const LEX_PLACEHOLDER_TEXT =
  'AI Voice Assistant module placeholder active - routing to menu';

const INPUT_TIMEOUT_SECONDS = '5';
const ROW_HEIGHT = 150;
const COLUMN_SPACING = 320;

export class FlowCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowCompileError';
  }
}

export interface ConnectTransitionCondition {
  NextAction: string;
  Condition: { Operator: 'Equals'; Operands: string[] };
}

export interface ConnectTransitionError {
  NextAction: string;
  ErrorType: string;
}

export interface ConnectAction {
  Identifier: string;
  Type: string;
  Parameters: Record<string, string>;
  Transitions: {
    NextAction?: string;
    Conditions?: ConnectTransitionCondition[];
    Errors?: ConnectTransitionError[];
  };
}

export interface ConnectFlowJson {
  Version: typeof CONNECT_FLOW_VERSION;
  StartAction: string;
  Metadata: Record<string, { position: { x: number; y: number } }>;
  Actions: ConnectAction[];
}

export interface CompiledFlow {
  connectFlowJson: ConnectFlowJson;
  reactFlowGraph: ReactFlowGraph;
}

/**
 * Queue ARNs do not exist until the provisioning worker creates them, so the compiled
 * flow references queues with this placeholder. The worker substitutes the real ARN.
 */
export function queueIdPlaceholder(queueName: string): string {
  return `{{QUEUE_ARN:${queueName}}}`;
}

const QUEUE_PLACEHOLDER_PATTERN = /^\{\{QUEUE_ARN:(.+)\}\}$/;

/** Returns the queue name when the whole value is a queue placeholder, otherwise undefined. */
export function parseQueuePlaceholder(value: string): string | undefined {
  return QUEUE_PLACEHOLDER_PATTERN.exec(value)?.[1];
}

function assertValidBlueprint(ir: FlowBlueprintIR): void {
  if (ir.queues.length === 0) {
    throw new FlowCompileError('At least one queue is required');
  }

  const queueNames = new Set<string>();
  for (const queue of ir.queues) {
    if (queueNames.has(queue.name)) {
      throw new FlowCompileError(`Duplicate queue name "${queue.name}"`);
    }
    queueNames.add(queue.name);
  }

  const dtmfKeys = new Set<string>();
  for (const rule of ir.routingRules) {
    if (dtmfKeys.has(rule.dtmfKey)) {
      throw new FlowCompileError(`Duplicate DTMF key "${rule.dtmfKey}"`);
    }
    dtmfKeys.add(rule.dtmfKey);
    if (!queueNames.has(rule.targetQueue)) {
      throw new FlowCompileError(
        `Routing rule "${rule.dtmfKey}" targets unknown queue "${rule.targetQueue}"`,
      );
    }
  }
}

export function compileBlueprintToConnectFlow(ir: FlowBlueprintIR): CompiledFlow {
  assertValidBlueprint(ir);

  const actions: ConnectAction[] = [];
  const metadata: ConnectFlowJson['Metadata'] = {};
  const nodes: ReactFlowNode[] = [];
  const edges: ReactFlowEdge[] = [];

  const hasMenu = ir.routingRules.length > 0;
  const greetingId = uuidv4();
  const lexId = ir.enableLexPlaceholder ? uuidv4() : undefined;
  const menuId = hasMenu ? uuidv4() : undefined;

  const queueBlocks = ir.queues.map((queue) => ({
    queue,
    setQueueId: uuidv4(),
    transferId: uuidv4(),
    disconnectId: uuidv4(),
  }));
  const queueBlockByName = new Map(queueBlocks.map((block) => [block.queue.name, block]));
  const fallbackQueue = queueBlocks[0];

  // Layout: vertical flow from the greeting down, queue chains fanned out horizontally.
  let row = 0;
  const greetingY = row++ * ROW_HEIGHT;
  const lexY = lexId ? row++ * ROW_HEIGHT : undefined;
  const menuY = menuId ? row++ * ROW_HEIGHT : undefined;
  const queueRowY = row * ROW_HEIGHT;
  const columnX = (index: number) => (index - (queueBlocks.length - 1) / 2) * COLUMN_SPACING;

  const addNode = (
    id: string,
    type: string,
    label: string,
    details: string | undefined,
    position: { x: number; y: number },
  ) => {
    metadata[id] = { position };
    nodes.push({ id, type, position, data: { label, details } });
  };

  const addEdge = (source: string, target: string, label?: string) => {
    edges.push({ id: `${source}->${target}:${label ?? 'next'}`, source, target, label });
  };

  // Block 1: greeting.
  const firstAfterGreeting = lexId ?? menuId ?? fallbackQueue.setQueueId;
  actions.push({
    Identifier: greetingId,
    Type: 'MessageParticipant',
    Parameters: { Text: ir.welcomeGreeting },
    Transitions: { NextAction: firstAfterGreeting, Errors: [], Conditions: [] },
  });
  addNode(greetingId, 'message', 'Welcome greeting', ir.welcomeGreeting, { x: 0, y: greetingY });
  addEdge(greetingId, firstAfterGreeting);

  // Block 2: optional Lex placeholder.
  if (lexId && lexY !== undefined) {
    const afterLex = menuId ?? fallbackQueue.setQueueId;
    actions.push({
      Identifier: lexId,
      Type: 'MessageParticipant',
      Parameters: { Text: LEX_PLACEHOLDER_TEXT },
      Transitions: { NextAction: afterLex, Errors: [], Conditions: [] },
    });
    addNode(lexId, 'message', 'AI voice assistant (placeholder)', LEX_PLACEHOLDER_TEXT, {
      x: 0,
      y: lexY,
    });
    addEdge(lexId, afterLex);
  }

  // Block 3: DTMF menu. Matching keys route to queues; anything else falls back to the first queue.
  if (menuId && menuY !== undefined) {
    const prompt = ir.routingRules
      .map((rule) => `Press ${rule.dtmfKey} for ${rule.label}.`)
      .join(' ');
    const conditions: ConnectTransitionCondition[] = ir.routingRules.map((rule) => ({
      NextAction: queueBlockByName.get(rule.targetQueue)!.setQueueId,
      Condition: { Operator: 'Equals', Operands: [rule.dtmfKey] },
    }));
    const fallbackErrors: ConnectTransitionError[] = [
      { NextAction: fallbackQueue.setQueueId, ErrorType: 'NoMatchingCondition' },
      { NextAction: fallbackQueue.setQueueId, ErrorType: 'NoMatchingError' },
    ];

    actions.push({
      Identifier: menuId,
      Type: 'GetParticipantInput',
      Parameters: {
        Text: prompt,
        StoreInput: 'False',
        InputTimeLimitSeconds: INPUT_TIMEOUT_SECONDS,
      },
      Transitions: { Conditions: conditions, Errors: fallbackErrors },
    });
    addNode(menuId, 'input', 'Menu (DTMF)', prompt, { x: 0, y: menuY });
    for (const rule of ir.routingRules) {
      addEdge(menuId, queueBlockByName.get(rule.targetQueue)!.setQueueId, `Press ${rule.dtmfKey}`);
    }
    addEdge(menuId, fallbackQueue.setQueueId, 'Timeout / invalid');
  }

  // Queue chains: SetWorkingQueue -> TransferContactToQueue -> DisconnectParticipant.
  queueBlocks.forEach((block, index) => {
    const x = columnX(index);
    const queueName = block.queue.name;

    actions.push({
      Identifier: block.setQueueId,
      Type: 'UpdateContactTargetQueue',
      Parameters: { QueueId: queueIdPlaceholder(queueName) },
      Transitions: { NextAction: block.transferId, Errors: [], Conditions: [] },
    });
    addNode(block.setQueueId, 'queue', `Set queue: ${queueName}`, block.queue.description, {
      x,
      y: queueRowY,
    });
    addEdge(block.setQueueId, block.transferId);

    actions.push({
      Identifier: block.transferId,
      Type: 'TransferContactToQueue',
      Parameters: {},
      Transitions: {
        Errors: [
          { NextAction: block.disconnectId, ErrorType: 'QueueAtCapacity' },
          { NextAction: block.disconnectId, ErrorType: 'NoMatchingError' },
        ],
        Conditions: [],
      },
    });
    addNode(block.transferId, 'transfer', `Transfer to ${queueName}`, undefined, {
      x,
      y: queueRowY + ROW_HEIGHT,
    });
    addEdge(block.transferId, block.disconnectId);

    actions.push({
      Identifier: block.disconnectId,
      Type: 'DisconnectParticipant',
      Parameters: {},
      Transitions: {},
    });
    addNode(block.disconnectId, 'disconnect', 'Disconnect', undefined, {
      x,
      y: queueRowY + 2 * ROW_HEIGHT,
    });
  });

  return {
    connectFlowJson: {
      Version: CONNECT_FLOW_VERSION,
      StartAction: greetingId,
      Metadata: metadata,
      Actions: actions,
    },
    reactFlowGraph: { nodes, edges },
  };
}
