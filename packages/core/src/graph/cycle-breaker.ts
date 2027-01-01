import {
  err,
  ok,
  type ColumnName,
  type DeferredEdgePlan,
  type DialectCapabilities,
  type EdgeId,
  type ForeignKeyEdge,
  type OnUnbreakableCyclePolicy,
  type ResolvedSccPlan,
  type Result,
  type SccGroup,
  type CycleUnbreakableError,
  type TableId,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { compareStrings } from './compare.js';
import { BinaryMinHeap } from './min-heap.js';

/**
 * Returns nullable columns that can be set to NULL in Phase 1 INSERT to suspend an FK check.
 * - MATCH FULL requires every column in the composite FK to be nullable.
 * - MATCH SIMPLE skips FK validation when any column in the composite FK is NULL.
 */
export function getBreakableColumns(
  edge: ForeignKeyEdge,
  tablesById: ReadonlyMap<TableId, TableMeta>,
): readonly ColumnName[] {
  const fromTable = tablesById.get(edge.fromTable);
  const nullableByName = new Map<ColumnName, boolean>(
    (fromTable?.columns ?? []).map((c) => [c.name, c.nullable]),
  );

  if (edge.matchType === 'FULL') {
    if (!edge.allColumnsNullable) return [];
    const allNullable = edge.fromColumns.every((col) => nullableByName.get(col) ?? false);
    return allNullable ? [...edge.fromColumns] : [];
  }

  if (!edge.anyColumnNullable) return [];
  return edge.fromColumns.filter((col) => nullableByName.get(col) ?? false);
}

/**
 * Iterative DFS checking whether `start` can reach `target` in an adjacency map.
 * Adding directed edge `target -> start` creates a cycle iff `start` can already reach `target`.
 */
function canReach(
  adjacency: ReadonlyMap<TableId, Set<TableId>>,
  start: TableId,
  target: TableId,
): boolean {
  if (start === target) return true;
  const visited = new Set<TableId>([start]);
  const stack: TableId[] = [start];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    const neighbors = adjacency.get(current);
    if (neighbors === undefined) continue;
    for (const next of neighbors) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return false;
}

/**
 * Attempts Kahn's topological sort over a single SCC's tables using the given active edges.
 * Returns canonical insertion order when acyclic, or null if a cycle remains.
 */
function tryTopoSortTables(
  tables: readonly TableId[],
  activeEdges: readonly ForeignKeyEdge[],
): TableId[] | null {
  const inDegree = new Map<TableId, number>();
  const children = new Map<TableId, Set<TableId>>();

  for (const table of tables) {
    inDegree.set(table, 0);
    children.set(table, new Set());
  }

  for (const edge of activeEdges) {
    if (edge.fromTable === edge.toTable) {
      return null;
    }
    const parentChildren = children.get(edge.toTable);
    if (parentChildren !== undefined && !parentChildren.has(edge.fromTable)) {
      parentChildren.add(edge.fromTable);
      inDegree.set(edge.fromTable, (inDegree.get(edge.fromTable) ?? 0) + 1);
    }
  }

  const ready = new BinaryMinHeap<TableId>(compareStrings);
  for (const table of tables) {
    if ((inDegree.get(table) ?? 0) === 0) {
      ready.push(table);
    }
  }

  const order: TableId[] = [];
  while (ready.size > 0) {
    const current = ready.pop();
    if (current === undefined) break;
    order.push(current);
    const nextTables = children.get(current);
    if (nextTables === undefined) continue;
    for (const next of nextTables) {
      const updated = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, updated);
      if (updated === 0) {
        ready.push(next);
      }
    }
  }

  return order.length === tables.length ? order : null;
}

function buildAdjacency(
  tables: readonly TableId[],
  edges: readonly ForeignKeyEdge[],
): Map<TableId, Set<TableId>> {
  const adj = new Map<TableId, Set<TableId>>();
  for (const table of tables) {
    adj.set(table, new Set());
  }
  for (const edge of edges) {
    if (edge.fromTable !== edge.toTable) {
      adj.get(edge.toTable)?.add(edge.fromTable);
    }
  }
  return adj;
}

/**
 * Resolves cycles inside one SCC with deterministic, zero-privilege two-phase cycle breaking.
 *
 * Complexity: O(V_scc log V_scc + B_scc * (V_scc + E_scc)) where B_scc is the number of
 * breakable nullable edges inside the cyclic SCC (typically small, < 20 edges in real schemas).
 *
 * Strategy priority:
 * 1. Acyclic SCC -> direct insertion order.
 * 2. Defer minimal nullable feedback edges (Phase 1 INSERT NULL, Phase 2 UPDATE).
 * 3. If non-nullable cycle remains:
 *    - `defer-constraints` when dialect supports DEFERRABLE and all non-breakable cycle edges
 *      are deferrable (also deferring any non-deferrable nullable edges in the same SCC).
 *    - `disable-fk-checks` only when explicitly opted in by policy.
 *    - Otherwise fail fast with CYCLE_UNBREAKABLE.
 */
export function resolveSccCycle(
  scc: SccGroup,
  tablesById: ReadonlyMap<TableId, TableMeta>,
  capabilities: DialectCapabilities,
  policy: OnUnbreakableCyclePolicy,
): Result<
  { readonly plan: ResolvedSccPlan; readonly warnings: readonly string[] },
  CycleUnbreakableError
> {
  if (!scc.isCyclic) {
    return ok({
      plan: {
        sccId: scc.id,
        strategy: 'acyclic',
        insertionOrder: scc.tables,
        deferredEdges: [],
      },
      warnings: [],
    });
  }

  const breakableCandidates: Array<{
    readonly edge: ForeignKeyEdge;
    readonly nullableCols: readonly ColumnName[];
    readonly isSelfLoop: boolean;
  }> = [];
  const nonBreakableEdges: ForeignKeyEdge[] = [];

  for (const edge of scc.internalEdges) {
    const nullableCols = getBreakableColumns(edge, tablesById);
    if (nullableCols.length > 0) {
      breakableCandidates.push({
        edge,
        nullableCols,
        isSelfLoop: edge.fromTable === edge.toTable,
      });
    } else {
      nonBreakableEdges.push(edge);
    }
  }

  breakableCandidates.sort((a, b) => {
    if (a.isSelfLoop !== b.isSelfLoop) return a.isSelfLoop ? -1 : 1;
    const byFrom = compareStrings(a.edge.fromTable, b.edge.fromTable);
    if (byFrom !== 0) return byFrom;
    return compareStrings(a.edge.id, b.edge.id);
  });

  // First check whether non-breakable edges alone are acyclic (guarantees feasibility).
  const baseOrder = tryTopoSortTables(scc.tables, nonBreakableEdges);
  if (baseOrder !== null) {
    const keptEdges: ForeignKeyEdge[] = [...nonBreakableEdges];
    const adjacency = buildAdjacency(scc.tables, nonBreakableEdges);
    const deferred: DeferredEdgePlan[] = [];

    for (const candidate of breakableCandidates) {
      if (candidate.isSelfLoop) {
        deferred.push({
          edgeId: candidate.edge.id,
          fromTable: candidate.edge.fromTable,
          toTable: candidate.edge.toTable,
          nullableColumnsToDefer: candidate.nullableCols,
        });
        continue;
      }

      // Adding edge (toTable -> fromTable) creates a cycle iff fromTable already reaches toTable.
      if (canReach(adjacency, candidate.edge.fromTable, candidate.edge.toTable)) {
        deferred.push({
          edgeId: candidate.edge.id,
          fromTable: candidate.edge.fromTable,
          toTable: candidate.edge.toTable,
          nullableColumnsToDefer: candidate.nullableCols,
        });
      } else {
        keptEdges.push(candidate.edge);
        adjacency.get(candidate.edge.toTable)?.add(candidate.edge.fromTable);
      }
    }

    const finalOrder = tryTopoSortTables(scc.tables, keptEdges) ?? baseOrder;
    return ok({
      plan: {
        sccId: scc.id,
        strategy: 'two-phase-null-update',
        insertionOrder: finalOrder,
        deferredEdges: deferred,
      },
      warnings: [],
    });
  }

  // Non-nullable cycle exists.
  const blockingEdges: EdgeId[] = nonBreakableEdges.map((edge) => edge.id);
  const allNonBreakableDeferrable =
    capabilities.supportsDeferrableConstraints &&
    nonBreakableEdges.every((edge) => edge.deferrable);

  if (allNonBreakableDeferrable) {
    // In a mixed SCC, any non-deferrable nullable edge must still be deferred via Phase 2 UPDATE
    // so Phase 1 INSERT never fails before commit.
    const nonDeferrableNullableDeferred: DeferredEdgePlan[] = breakableCandidates
      .filter((candidate) => !candidate.edge.deferrable)
      .map((candidate) => ({
        edgeId: candidate.edge.id,
        fromTable: candidate.edge.fromTable,
        toTable: candidate.edge.toTable,
        nullableColumnsToDefer: candidate.nullableCols,
      }));

    const mixedSuffix =
      nonDeferrableNullableDeferred.length > 0
        ? ` Also deferring ${nonDeferrableNullableDeferred.length} non-deferrable nullable edge(s) via Phase 2 UPDATE.`
        : '';

    return ok({
      plan: {
        sccId: scc.id,
        strategy: 'defer-constraints',
        insertionOrder: scc.tables,
        deferredEdges: nonDeferrableNullableDeferred,
      },
      warnings: [
        `SCC "${scc.id}" contains non-nullable deferrable cycle edges; will wrap inserts with SET CONSTRAINTS DEFERRED.${mixedSuffix}`,
      ],
    });
  }

  if (policy === 'disable-fk-checks') {
    return ok({
      plan: {
        sccId: scc.id,
        strategy: 'disable-fk-checks',
        insertionOrder: scc.tables,
        deferredEdges: [],
      },
      warnings: [
        `SCC "${scc.id}" has an unbreakable non-nullable cycle (${blockingEdges.join(', ')}); proceeding with foreign key checks disabled per policy.`,
      ],
    });
  }

  return err({
    code: 'CYCLE_UNBREAKABLE',
    message: `Unbreakable non-nullable FK cycle detected in tables [${scc.tables.join(', ')}]. Blocking edges: [${blockingEdges.join(', ')}]. Make at least one cycle FK nullable, mark constraints DEFERRABLE (PostgreSQL), or pass --on-unbreakable-cycle disable-fk-checks.`,
    cycleTables: scc.tables,
    blockingEdges,
  });
}
