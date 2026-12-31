import type {
  EdgeId,
  EdgeOverride,
  PiiFinding,
  RawSchemaMetadata,
  SchemaPlan,
  TableId,
  TargetRule,
} from '@graftdb/contracts';

export interface TableNodeViewData {
  readonly tableId: TableId;
  readonly label: string;
  readonly schema: string;
  readonly columnCount: number;
  readonly pkCount: number;
  readonly fkCount: number;
  readonly piiCount: number;
  readonly topoIndex: number;
  readonly layer: number;
  readonly isCyclic: boolean;
  readonly targetMode: 'full' | 'sample' | null;
  readonly targetLimit: number | null;
  readonly isSelected: boolean;
}

export interface EdgeViewData {
  readonly id: EdgeId;
  readonly source: TableId;
  readonly target: TableId;
  readonly label: string;
  readonly isDeferred: boolean;
  readonly isNullified: boolean;
  readonly isSelfLoop: boolean;
  readonly isVirtual: boolean;
  readonly childLimit: number | null;
}

export interface LayoutNode {
  readonly id: TableId;
  readonly x: number;
  readonly y: number;
  readonly data: TableNodeViewData;
}

export interface GraphLayoutResult {
  readonly nodes: readonly LayoutNode[];
  readonly edges: readonly EdgeViewData[];
}

const COLUMN_GAP_X = 290;
const ROW_GAP_Y = 175;

/**
 * Pure deterministic topological layered layout (O(V + E), zero external layout dependencies).
 * Places parent tables in upper layers and dependent child tables below, ordered canonically.
 */
export function buildGraphLayout(
  schema: RawSchemaMetadata,
  plan: SchemaPlan,
  piiFindings: readonly PiiFinding[],
  targets: readonly TargetRule[],
  edgeOverrides: readonly EdgeOverride[],
  selectedTableId: TableId | null,
): GraphLayoutResult {
  const tableById = new Map(schema.tables.map((t) => [t.id, t]));
  const deferredIds = new Set<EdgeId>(plan.deferredEdges.map((e) => e.edgeId));
  const cyclicTableIds = new Set<TableId>();
  for (const scc of plan.sccs) {
    if (scc.isCyclic) {
      for (const id of scc.tables) {
        cyclicTableIds.add(id);
      }
    }
  }

  const piiCountByTable = new Map<TableId, number>();
  for (const finding of piiFindings) {
    piiCountByTable.set(finding.table, (piiCountByTable.get(finding.table) ?? 0) + 1);
  }

  const targetByTable = new Map<string, TargetRule>();
  for (const rule of targets) {
    targetByTable.set(rule.table, rule);
  }

  const overrideByEdge = new Map<string, EdgeOverride>();
  for (const ov of edgeOverrides) {
    overrideByEdge.set(ov.edgeId, ov);
  }

  // Compute longest-path layer depth over non-deferred, non-self edges using canonical insertion order.
  const layerByTable = new Map<TableId, number>();
  const topoOrder =
    plan.insertionOrder.length > 0 ? plan.insertionOrder : schema.tables.map((t) => t.id);

  const topoIndexByTable = new Map<TableId, number>();
  topoOrder.forEach((id, idx) => {
    topoIndexByTable.set(id, idx);
    layerByTable.set(id, 0);
  });

  for (const tableId of topoOrder) {
    const table = tableById.get(tableId);
    if (table === undefined) continue;
    let bestLayer = layerByTable.get(tableId) ?? 0;
    for (const fk of table.foreignKeys) {
      if (fk.fromTable === fk.toTable || deferredIds.has(fk.id)) continue;
      const parentLayer = layerByTable.get(fk.toTable);
      if (parentLayer !== undefined && parentLayer + 1 > bestLayer) {
        bestLayer = parentLayer + 1;
      }
    }
    layerByTable.set(tableId, bestLayer);
  }

  // Group tables by computed layer while preserving canonical topo order within each layer.
  const layers = new Map<number, TableId[]>();
  for (const tableId of topoOrder) {
    if (!tableById.has(tableId)) continue;
    const layer = layerByTable.get(tableId) ?? 0;
    const list = layers.get(layer);
    if (list !== undefined) {
      list.push(tableId);
    } else {
      layers.set(layer, [tableId]);
    }
  }

  const sortedLayerIndices = [...layers.keys()].toSorted((a, b) => a - b);
  let maxLayerWidth = 1;
  for (const idx of sortedLayerIndices) {
    const count = layers.get(idx)?.length ?? 0;
    if (count > maxLayerWidth) maxLayerWidth = count;
  }
  const totalCanvasWidth = (maxLayerWidth - 1) * COLUMN_GAP_X;

  const nodes: LayoutNode[] = [];
  for (const layerIdx of sortedLayerIndices) {
    const ids = layers.get(layerIdx) ?? [];
    const layerWidth = (ids.length - 1) * COLUMN_GAP_X;
    const startX = (totalCanvasWidth - layerWidth) / 2;
    ids.forEach((tableId, pos) => {
      const table = tableById.get(tableId);
      if (table === undefined) return;
      const qualifiedTarget = targetByTable.get(tableId);
      const bareTarget = targetByTable.get(table.name);
      const matchedTarget = qualifiedTarget ?? bareTarget;
      nodes.push({
        id: tableId,
        x: Math.round(startX + pos * COLUMN_GAP_X),
        y: layerIdx * ROW_GAP_Y,
        data: {
          tableId,
          label: table.name,
          schema: table.schema,
          columnCount: table.columns.length,
          pkCount: table.primaryKey.length,
          fkCount: table.foreignKeys.length,
          piiCount: piiCountByTable.get(tableId) ?? 0,
          topoIndex: topoIndexByTable.get(tableId) ?? 0,
          layer: layerIdx,
          isCyclic: cyclicTableIds.has(tableId),
          targetMode: matchedTarget !== undefined ? matchedTarget.mode : null,
          targetLimit:
            matchedTarget !== undefined && matchedTarget.mode === 'sample'
              ? matchedTarget.limit
              : null,
          isSelected: selectedTableId === tableId,
        },
      });
    });
  }

  const edges: EdgeViewData[] = [];
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      const override = overrideByEdge.get(fk.id);
      edges.push({
        id: fk.id,
        source: fk.fromTable,
        target: fk.toTable,
        label: fk.fromColumns.join(', '),
        isDeferred: deferredIds.has(fk.id),
        isNullified: override?.action === 'nullify',
        isSelfLoop: fk.fromTable === fk.toTable,
        isVirtual: fk.isVirtual,
        childLimit: override?.childLimit ?? null,
      });
    }
  }

  return { nodes, edges };
}
