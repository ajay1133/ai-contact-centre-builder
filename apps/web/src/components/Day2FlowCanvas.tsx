import { Background, Controls, ReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { ReactFlowGraph } from '@connect-ai/shared';
import { kindOf, NODE_TYPES, toFlowEdges, type FlowNode } from './FlowStudio';

interface Day2FlowCanvasProps {
  graph: ReactFlowGraph | null;
  /** The current flow. When set, nodes missing from it are highlighted as proposed additions. */
  baseGraph: ReactFlowGraph | null;
}

export function Day2FlowCanvas({ graph, baseGraph }: Day2FlowCanvasProps) {
  if (!graph) {
    return <p className="text-sm text-slate-500">This flow has no graph to display.</p>;
  }

  const baseNodeIds = new Set(baseGraph?.nodes.map((node) => node.id) ?? []);
  const nodes: FlowNode[] = graph.nodes.map((node) => {
    const kind = kindOf(node);
    return {
      id: node.id,
      type: kind,
      position: node.position,
      data: {
        label: node.data.label,
        details: node.data.details,
        kind,
        changed: baseGraph !== null && !baseNodeIds.has(node.id),
      },
    };
  });

  return (
    <div className="h-96 overflow-hidden rounded-md border border-slate-200 bg-white">
      <ReactFlow
        nodes={nodes}
        edges={toFlowEdges(graph)}
        nodeTypes={NODE_TYPES}
        fitView
        nodesDraggable={false}
        nodesConnectable={false}
      >
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
