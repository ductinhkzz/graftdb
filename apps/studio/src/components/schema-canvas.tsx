import { useMemo } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { GitBranch, KeyRound, ShieldAlert, Table2, Target } from 'lucide-react';
import type { TableId } from '@ghost-alpha/graftdb-contracts';
import { cn } from 'cn';
import { ToneBadge } from '@/components/tone-badge';
import { Badge } from '@/components/ui/badge';
import type { GraphLayoutResult, TableNodeViewData } from '@/lib/graph-layout';

type StudioNodeData = TableNodeViewData & Record<string, unknown>;
type StudioFlowNode = Node<StudioNodeData, 'tableNode'>;

function TableCardNode({ data }: NodeProps<StudioFlowNode>) {
  const isTarget = data.targetMode !== null;
  return (
    <div
      className={cn(
        'w-58 rounded-lg border bg-card text-card-foreground shadow-sm transition-all',
        data.isSelected && 'ring-2 ring-primary border-primary shadow-md',
        !data.isSelected && data.isCyclic && 'border-amber-500/60',
        !data.isSelected && isTarget && !data.isCyclic && 'border-emerald-500/60',
      )}
    >
      <Handle
        type="target"
        position={Position.Top}
        className="size-2! border-background! bg-muted-foreground!"
      />
      <Handle
        id="cycle-target"
        type="target"
        position={Position.Right}
        className="size-2! border-background! bg-amber-500! opacity-0"
      />
      <Handle
        id="cycle-source"
        type="source"
        position={Position.Right}
        className="size-2! border-background! bg-amber-500! opacity-0"
      />
      <div className="flex items-start justify-between gap-2 border-b px-2.5 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Table2 className="size-3 shrink-0 text-muted-foreground" />
            <span className="truncate text-xs font-semibold">{data.label}</span>
          </div>
          <span className="text-[10px] text-muted-foreground font-mono">
            #{data.topoIndex + 1} · {data.schema}
          </span>
        </div>
        {isTarget && (
          <ToneBadge tone="emerald" className="px-1.5 py-0">
            <Target />
            {data.targetMode === 'full' ? 'full' : `${data.targetLimit}`}
          </ToneBadge>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1 px-2.5 py-1.5">
        <Badge variant="outline" className="px-1.5 py-0">
          {data.columnCount} cols
        </Badge>
        {data.pkCount > 0 && (
          <Badge variant="secondary" className="px-1.5 py-0">
            <KeyRound />
            {data.pkCount} PK
          </Badge>
        )}
        {data.piiCount > 0 && (
          <ToneBadge tone="sky" className="px-1.5 py-0">
            <ShieldAlert />
            {data.piiCount} PII
          </ToneBadge>
        )}
        {data.isCyclic && (
          <ToneBadge tone="amber" className="px-1.5 py-0">
            <GitBranch />
            cycle
          </ToneBadge>
        )}
      </div>

      <Handle
        type="source"
        position={Position.Bottom}
        className="size-2! border-background! bg-muted-foreground!"
      />
    </div>
  );
}

const NODE_TYPES = { tableNode: TableCardNode };

export interface SchemaCanvasProps {
  readonly layout: GraphLayoutResult;
  readonly isDark: boolean;
  readonly onSelectTable: (tableId: TableId) => void;
}

export function SchemaCanvas({ layout, isDark, onSelectTable }: SchemaCanvasProps) {
  const nodes: StudioFlowNode[] = useMemo(
    () =>
      layout.nodes.map((node) => ({
        id: node.id,
        type: 'tableNode',
        position: { x: node.x, y: node.y },
        data: { ...node.data },
      })),
    [layout.nodes],
  );

  const edges: Edge[] = useMemo(
    () =>
      layout.edges.map((edge) => {
        const stroke = edge.isNullified
          ? '#f43f5e'
          : edge.isDeferred
            ? '#f59e0b'
            : edge.isVirtual
              ? '#38bdf8'
              : isDark
                ? '#71717a'
                : '#a1a1aa';
        const dashArray = edge.isDeferred || edge.isNullified || edge.isVirtual ? '6 4' : undefined;
        return {
          id: edge.id,
          source: edge.target,
          target: edge.source,
          ...(edge.isDeferred
            ? {
                type: 'smoothstep',
                sourceHandle: 'cycle-source',
                targetHandle: 'cycle-target',
                pathOptions: { offset: 36 },
              }
            : {}),
          label: edge.isNullified ? `${edge.label} (nullify)` : edge.label,
          animated: edge.isDeferred,
          style: {
            stroke,
            strokeWidth: edge.isDeferred || edge.isNullified ? 2 : 1.5,
            ...(dashArray !== undefined ? { strokeDasharray: dashArray } : {}),
          },
          labelStyle: {
            fontSize: 10,
            fill: isDark ? '#e4e4e7' : '#27272a',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          },
          labelBgStyle: {
            fill: isDark ? '#18181b' : '#ffffff',
            fillOpacity: 0.95,
          },
          labelBgPadding: [4, 2] as [number, number],
          labelBgBorderRadius: 4,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: stroke,
            width: 14,
            height: 14,
          },
        };
      }),
    [layout.edges, isDark],
  );

  const nodeDataById = useMemo(
    () => new Map<string, TableNodeViewData>(layout.nodes.map((node) => [node.id, node.data])),
    [layout.nodes],
  );

  return (
    <div className="relative h-full min-h-[380px] w-full flex-1 bg-background">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodeClick={(_event, node) => {
          onSelectTable(node.id as TableId);
        }}
        fitView
        fitViewOptions={{ padding: 0.28 }}
        minZoom={0.2}
        maxZoom={1.75}
        forceColorMode={isDark ? 'dark' : 'light'}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={20} size={1} />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor={(node) => {
            const nodeData = nodeDataById.get(node.id);
            if (nodeData?.isCyclic) return '#f59e0b';
            if (nodeData?.targetMode !== null && nodeData?.targetMode !== undefined) {
              return '#10b981';
            }
            return isDark ? '#52525b' : '#a1a1aa';
          }}
        />
      </ReactFlow>

      <div className="pointer-events-none absolute bottom-3 left-14 flex flex-wrap items-center gap-2 rounded-md border bg-card/95 px-2.5 py-1 text-[11px] shadow-xs backdrop-blur-xs">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-emerald-500" /> Target
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-amber-500" /> Cycle / Deferred
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-rose-500" /> Nullified Edge
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-sky-400" /> Virtual FK
        </span>
      </div>
    </div>
  );
}
