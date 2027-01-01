import {
  err,
  ok,
  type DeferredEdgePlan,
  type GraftError,
  type OnUnbreakableCyclePolicy,
  type RawSchemaMetadata,
  type ResolvedSccPlan,
  type Result,
  type SchemaPlan,
  type TableId,
  type VirtualForeignKeyInput,
} from '@ghost-alpha/graftdb-contracts';
import { resolveSccCycle } from './cycle-breaker.js';
import { buildFkEquivalenceClasses } from './fk-equivalence.js';
import { topologicalSortSccs } from './kahn-topo.js';
import { buildSchemaGraph } from './schema-graph.js';
import { findStronglyConnectedComponents } from './tarjan-scc.js';

export interface PlanSchemaOptions {
  readonly virtualForeignKeys?: readonly VirtualForeignKeyInput[];
  readonly onUnbreakableCycle?: OnUnbreakableCyclePolicy;
}

/**
 * Full pure planning pipeline: Graph -> Iterative Tarjan SCC -> MinHeap Kahn Topo ->
 * Zero-Privilege Cycle Breaking -> DSU FK Equivalence Classes.
 */
export function planSchema(
  schema: RawSchemaMetadata,
  options: PlanSchemaOptions = {},
): Result<SchemaPlan, GraftError> {
  const graph = buildSchemaGraph(schema, options.virtualForeignKeys ?? []);
  const sccs = findStronglyConnectedComponents(graph);
  const orderedSccs = topologicalSortSccs(graph, sccs);
  const policy = options.onUnbreakableCycle ?? 'error';

  const resolvedSccs: ResolvedSccPlan[] = [];
  const insertionOrder: TableId[] = [];
  const deferredEdges: DeferredEdgePlan[] = [];
  const warnings: string[] = [...graph.warnings];

  for (const scc of orderedSccs) {
    const resolved = resolveSccCycle(scc, graph.tablesById, schema.capabilities, policy);
    if (!resolved.ok) {
      return err(resolved.error);
    }
    resolvedSccs.push(resolved.value.plan);
    insertionOrder.push(...resolved.value.plan.insertionOrder);
    deferredEdges.push(...resolved.value.plan.deferredEdges);
    warnings.push(...resolved.value.warnings);
  }

  const equivalenceClasses = buildFkEquivalenceClasses(graph);

  return ok({
    dialect: schema.dialect,
    edgeCount: graph.edges.length,
    sccs,
    resolvedSccs,
    insertionOrder,
    deferredEdges,
    equivalenceClasses,
    warnings,
  });
}
