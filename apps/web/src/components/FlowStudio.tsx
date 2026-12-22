import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type {
  FlowBlueprintIR,
  ProvisioningJob,
  ReactFlowGraph,
  ReactFlowNode,
} from '@connect-ai/shared';
import { apiClient } from '../lib/apiClient';
import { describeApiError } from '../lib/awsApi';
import { useApp } from '../context/AppContext';

const STARTER_PROMPTS = [
  'Customer support team with 1 admin, 2 senior & 7 junior agents',
  'E-commerce order tracking & returns desk',
];

const buttonClass =
  'rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50';
const primaryButtonClass = `${buttonClass} bg-slate-900 text-white hover:bg-slate-700`;
const chipClass =
  'rounded-full border border-slate-300 px-3 py-1 text-xs text-slate-700 hover:bg-slate-100 disabled:opacity-50';

interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatMessageResponse {
  sessionId: string;
  assistantMessage: string;
  isReadyToCompile: boolean;
  missingInfoChecklist: string[];
  flowBlueprintIR: FlowBlueprintIR | null;
  reactFlowGraph: ReactFlowGraph | null;
  isApproved: boolean;
  compileError: string | null;
}

interface DesignState {
  blueprint: FlowBlueprintIR | null;
  graph: ReactFlowGraph | null;
  isReady: boolean;
  missing: string[];
  compileError: string | null;
}

type FlowNodeKind = 'greeting' | 'lex' | 'ivr' | 'queue' | 'roles' | 'terminal';

interface FlowNodeData extends Record<string, unknown> {
  label: string;
  details?: string;
  kind: FlowNodeKind;
  changed?: boolean;
}

export type FlowNode = Node<FlowNodeData, FlowNodeKind>;

const KIND_TITLES: Record<FlowNodeKind, string> = {
  greeting: 'Greeting',
  lex: 'Lex (Phase 2)',
  ivr: 'IVR menu',
  queue: 'Queue',
  roles: 'Agent roles',
  terminal: 'Routing',
};

const KIND_STYLES: Record<FlowNodeKind, string> = {
  greeting: 'border-sky-400 bg-sky-50',
  lex: 'border-dashed border-slate-400 bg-slate-50',
  ivr: 'border-violet-400 bg-violet-50',
  queue: 'border-emerald-400 bg-emerald-50',
  roles: 'border-amber-400 bg-amber-50',
  terminal: 'border-slate-300 bg-white',
};

function FlowNodeCard({ data }: NodeProps<FlowNode>) {
  return (
    <div
      className={`w-56 rounded-lg border-2 px-3 py-2 text-xs shadow-sm ${KIND_STYLES[data.kind]} ${data.changed ? 'ring-4 ring-amber-400' : ''}`}
    >
      <Handle type="target" position={Position.Top} />
      <div className="mb-1 font-semibold uppercase tracking-wide text-slate-500">
        {KIND_TITLES[data.kind]}
      </div>
      <div className="font-medium text-slate-900">{data.label}</div>
      {data.details && <div className="mt-1 text-slate-600">{data.details}</div>}
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

// Defined at module level so React Flow receives a stable nodeTypes reference.
export const NODE_TYPES = {
  greeting: FlowNodeCard,
  lex: FlowNodeCard,
  ivr: FlowNodeCard,
  queue: FlowNodeCard,
  roles: FlowNodeCard,
  terminal: FlowNodeCard,
};

export function kindOf(node: ReactFlowNode): FlowNodeKind {
  switch (node.type) {
    case 'message':
      return /placeholder/i.test(node.data.label) ? 'lex' : 'greeting';
    case 'input':
      return 'ivr';
    case 'queue':
      return 'queue';
    default:
      return 'terminal';
  }
}

function toFlowNodes(graph: ReactFlowGraph | null, blueprint: FlowBlueprintIR | null): FlowNode[] {
  const nodes: FlowNode[] = (graph?.nodes ?? []).map((node) => {
    const kind = kindOf(node);
    return {
      id: node.id,
      type: kind,
      position: node.position,
      data: { label: node.data.label, details: node.data.details, kind },
    };
  });

  if (blueprint && blueprint.roles.length > 0) {
    nodes.push({
      id: 'agent-roles-summary',
      type: 'roles',
      position: { x: -320, y: 0 },
      data: {
        label: `${blueprint.roles.reduce((sum, role) => sum + role.count, 0)} agents`,
        details: blueprint.roles
          .map((role) => `${role.count} × ${role.roleName} (${role.securityProfile})`)
          .join(', '),
        kind: 'roles',
      },
    });
  }
  return nodes;
}

export function toFlowEdges(graph: ReactFlowGraph | null): Edge[] {
  return (graph?.edges ?? []).map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    label: edge.label,
  }));
}

export function FlowStudio() {
  const {
    activeChatSessionId,
    setActiveChatSessionId,
    setActiveJobId,
    awsConnection,
    contactCenter,
    pendingChatPrompt,
    setPendingChatPrompt,
  } = useApp();
  const [transcript, setTranscript] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [design, setDesign] = useState<DesignState | null>(null);

  // Lets other panels (for example the diagnosis card) hand a question to the assistant.
  useEffect(() => {
    if (!pendingChatPrompt) return;
    setDraft(pendingChatPrompt);
    setPendingChatPrompt(null);
  }, [pendingChatPrompt, setPendingChatPrompt]);

  const sendMessage = useMutation({
    mutationFn: async (message: string) => {
      const { data } = await apiClient.post<ChatMessageResponse>('/api/chat/message', {
        sessionId: activeChatSessionId ?? undefined,
        message,
      });
      return data;
    },
    onSuccess: (data, message) => {
      setActiveChatSessionId(data.sessionId);
      setTranscript((previous) => [
        ...previous,
        { role: 'user', content: message },
        { role: 'assistant', content: data.assistantMessage },
      ]);
      setDesign({
        blueprint: data.flowBlueprintIR,
        graph: data.reactFlowGraph,
        isReady: data.isReadyToCompile,
        missing: data.missingInfoChecklist,
        compileError: data.compileError,
      });
    },
  });

  const action = contactCenter ? 'RECREATE' : 'CREATE';

  const approveAndBuild = useMutation({
    mutationFn: async () => {
      if (!activeChatSessionId) {
        throw new Error('Start a design before approving it');
      }
      await apiClient.post('/api/chat/approve', { sessionId: activeChatSessionId });
      const { data } = await apiClient.post<ProvisioningJob>('/api/provision/start', {
        sessionId: activeChatSessionId,
        action,
      });
      return data;
    },
    onSuccess: (job) => {
      setActiveJobId(job.id);
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || sendMessage.isPending) return;
    setDraft('');
    sendMessage.mutate(text, { onError: () => setDraft(text) });
  }

  function handleApprove() {
    if (
      contactCenter &&
      !window.confirm(
        'Delete the existing contact centre and rebuild it from this design? Its phone number and call history will be lost.',
      )
    ) {
      return;
    }
    approveAndBuild.mutate();
  }

  const blueprint = design?.blueprint ?? null;
  const checklist = [
    { label: 'Greeting', done: Boolean(blueprint?.welcomeGreeting) },
    {
      label: 'Roles (1+ admin)',
      done: blueprint?.roles.some((role) => role.securityProfile === 'Admin' && role.count >= 1) ?? false,
    },
    { label: 'Queues', done: (blueprint?.queues.length ?? 0) > 0 },
    { label: 'Routing', done: (blueprint?.routingRules.length ?? 0) > 0 },
  ];

  const awsVerified = awsConnection?.status === 'VERIFIED';
  const canApprove = design?.isReady === true && awsVerified && !approveAndBuild.isPending;
  const nodes = toFlowNodes(design?.graph ?? null, blueprint);
  const edges = toFlowEdges(design?.graph ?? null);

  return (
    <section className="mb-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
      <h2 className="mb-1 text-base font-semibold text-slate-900">AI Studio</h2>
      <p className="mb-4 text-sm text-slate-600">
        Describe your contact centre. The design appears on the right and can only be built once it is complete.
      </p>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-3">
          <div className="flex h-[420px] flex-col gap-3 overflow-y-auto rounded-lg bg-slate-50 p-3">
            {transcript.length === 0 && (
              <div className="flex flex-col gap-2">
                <p className="text-sm text-slate-600">Try a starter:</p>
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    className={chipClass}
                    type="button"
                    onClick={() => sendMessage.mutate(prompt)}
                    disabled={sendMessage.isPending}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}
            {transcript.map((turn, index) => (
              <div
                key={index}
                className={`max-w-[85%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${
                  turn.role === 'user'
                    ? 'self-end bg-slate-900 text-white'
                    : 'self-start bg-white text-slate-900 ring-1 ring-slate-200'
                }`}
              >
                {turn.content}
              </div>
            ))}
            {sendMessage.isPending && <p className="text-xs text-slate-500">Architect is thinking...</p>}
            {sendMessage.error && (
              <p className="text-sm text-red-600">{describeApiError(sendMessage.error)}</p>
            )}
          </div>

          <form onSubmit={handleSubmit} className="flex flex-col gap-2">
            <textarea
              className="min-h-16 rounded-md border border-slate-300 p-2 text-sm text-slate-900"
              value={draft}
              maxLength={4000}
              placeholder="Describe queues, agent roles, and how callers are routed..."
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <button className={primaryButtonClass} type="submit" disabled={!draft.trim() || sendMessage.isPending}>
              Send
            </button>
          </form>

          <div className="rounded-lg border border-slate-200 p-3">
            <h3 className="mb-2 text-sm font-semibold text-slate-900">Readiness</h3>
            <ul className="flex flex-col gap-1 text-sm">
              {checklist.map((item) => (
                <li key={item.label} className={item.done ? 'text-green-700' : 'text-slate-500'}>
                  {item.done ? '✓' : '○'} {item.label}
                </li>
              ))}
            </ul>
            {design && design.missing.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-xs text-slate-600">
                {design.missing.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {design?.compileError && <p className="mt-2 text-xs text-red-600">{design.compileError}</p>}
          </div>

          <div className="rounded-lg border border-dashed border-slate-300 p-3 text-xs text-slate-600">
            <span className="font-semibold text-slate-800">Phase 2: Amazon Lex voice assistant.</span> Not
            available yet. Designs include a placeholder step only.
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div className="h-[420px] overflow-hidden rounded-lg border border-slate-200">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              nodesDraggable={false}
              nodesConnectable={false}
              fitView
            >
              <Background />
              <Controls />
            </ReactFlow>
          </div>

          <details className="rounded-lg border border-slate-200 p-3 text-sm">
            <summary className="cursor-pointer font-medium text-slate-900">View Raw Connect JSON</summary>
            <pre className="mt-2 max-h-64 overflow-auto text-xs text-slate-700">
              {JSON.stringify({ blueprint: design?.blueprint ?? null, graph: design?.graph ?? null }, null, 2)}
            </pre>
          </details>

          <button className={primaryButtonClass} type="button" onClick={handleApprove} disabled={!canApprove}>
            {approveAndBuild.isPending ? 'Starting build...' : 'Approve & Build Contact Center'}
          </button>
          {!awsVerified && (
            <p className="text-xs text-slate-600">Connect your AWS account above before building.</p>
          )}
          {approveAndBuild.isSuccess && (
            <p className="text-sm text-green-700" role="status">
              Build queued. Progress will appear below.
            </p>
          )}
          {approveAndBuild.error && (
            <p className="text-sm text-red-600">{describeApiError(approveAndBuild.error)}</p>
          )}
        </div>
      </div>
    </section>
  );
}
