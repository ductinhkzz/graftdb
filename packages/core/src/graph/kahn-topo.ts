import type { SccGroup, TableId } from '@ghost-alpha/graftdb-contracts';
import { compareStrings } from './compare.js';
import { BinaryMinHeap } from './min-heap.js';
import type { SchemaGraph } from './schema-graph.js';

/**
 * Topologically sorts SCC condensation DAG into safe insertion order (parent SCC before child SCC).
 * Backed by a Binary MinHeap keyed by canonical SCC id for globally deterministic tie-breaking.
 * Time: O(V log V + E), Space: O(V + E).
 */
export function topologicalSortSccs(graph: SchemaGraph, sccs: readonly SccGroup[]): SccGroup[] {
  const sccById = new Map<TableId, SccGroup>();
  const tableToSccId = new Map<TableId, TableId>();
  const inDegree = new Map<TableId, number>();
  const dependents = new Map<TableId, Set<TableId>>();

  for (const scc of sccs) {
    sccById.set(scc.id, scc);
    inDegree.set(scc.id, 0);
    dependents.set(scc.id, new Set());
    for (const tableId of scc.tables) {
      tableToSccId.set(tableId, scc.id);
    }
  }

  for (const edge of graph.edges) {
    // Insertion order direction is parent (toTable) -> child (fromTable).
    const parentSccId = tableToSccId.get(edge.toTable);
    const childSccId = tableToSccId.get(edge.fromTable);
    if (parentSccId === undefined || childSccId === undefined || parentSccId === childSccId) {
      continue;
    }
    const children = dependents.get(parentSccId);
    if (children !== undefined && !children.has(childSccId)) {
      children.add(childSccId);
      inDegree.set(childSccId, (inDegree.get(childSccId) ?? 0) + 1);
    }
  }

  const ready = new BinaryMinHeap<TableId>(compareStrings);
  for (const scc of sccs) {
    if ((inDegree.get(scc.id) ?? 0) === 0) {
      ready.push(scc.id);
    }
  }

  const ordered: SccGroup[] = [];
  while (ready.size > 0) {
    const currentId = ready.pop();
    if (currentId === undefined) break;
    const scc = sccById.get(currentId);
    if (scc !== undefined) {
      ordered.push(scc);
    }
    const nextIds = dependents.get(currentId);
    if (nextIds === undefined) continue;
    for (const nextId of nextIds) {
      const updated = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, updated);
      if (updated === 0) {
        ready.push(nextId);
      }
    }
  }

  return ordered;
}
