import type { ForeignKeyEdge, SccGroup, TableId } from '@ghost-alpha/graftdb-contracts';
import { compareStrings } from './compare.js';
import type { SchemaGraph } from './schema-graph.js';

interface TarjanFrame {
  readonly node: TableId;
  nextEdgeIndex: number;
}

/**
 * Iterative Tarjan's Strongly Connected Components algorithm.
 * Time: O(V + E), Space: O(V).
 * Uses an explicit call-frame stack to avoid call-stack overflow on deep 2,000+ table chains.
 */
export function findStronglyConnectedComponents(graph: SchemaGraph): SccGroup[] {
  let nextIndex = 0;
  const indices = new Map<TableId, number>();
  const lowLinks = new Map<TableId, number>();
  const onStack = new Set<TableId>();
  const tarjanStack: TableId[] = [];
  const rawGroups: TableId[][] = [];

  for (const startNode of graph.tableIds) {
    if (indices.has(startNode)) continue;

    const callStack: TarjanFrame[] = [{ node: startNode, nextEdgeIndex: 0 }];
    indices.set(startNode, nextIndex);
    lowLinks.set(startNode, nextIndex);
    nextIndex += 1;
    tarjanStack.push(startNode);
    onStack.add(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame === undefined) break;

      const outgoing = graph.parentsOf.get(frame.node) ?? [];
      if (frame.nextEdgeIndex < outgoing.length) {
        const edge = outgoing[frame.nextEdgeIndex];
        frame.nextEdgeIndex += 1;
        if (edge === undefined) continue;

        const target = edge.toTable;
        const targetIndex = indices.get(target);
        if (targetIndex === undefined) {
          indices.set(target, nextIndex);
          lowLinks.set(target, nextIndex);
          nextIndex += 1;
          tarjanStack.push(target);
          onStack.add(target);
          callStack.push({ node: target, nextEdgeIndex: 0 });
        } else if (onStack.has(target)) {
          const currentLow = lowLinks.get(frame.node) ?? 0;
          if (targetIndex < currentLow) {
            lowLinks.set(frame.node, targetIndex);
          }
        }
      } else {
        callStack.pop();
        const nodeLow = lowLinks.get(frame.node) ?? 0;
        const nodeIndex = indices.get(frame.node) ?? 0;

        if (callStack.length > 0) {
          const parentFrame = callStack[callStack.length - 1];
          if (parentFrame !== undefined) {
            const parentLow = lowLinks.get(parentFrame.node) ?? 0;
            if (nodeLow < parentLow) {
              lowLinks.set(parentFrame.node, nodeLow);
            }
          }
        }

        if (nodeLow === nodeIndex) {
          const component: TableId[] = [];
          while (true) {
            const member = tarjanStack.pop();
            if (member === undefined) break;
            onStack.delete(member);
            component.push(member);
            if (member === frame.node) break;
          }
          rawGroups.push(component.toSorted(compareStrings));
        }
      }
    }
  }

  // Map every table to its component index once (O(V)) so internal edge collection is O(E).
  const tableToSccIdx = new Map<TableId, number>();
  for (let i = 0; i < rawGroups.length; i++) {
    const group = rawGroups[i];
    if (group === undefined) continue;
    for (const tableId of group) {
      tableToSccIdx.set(tableId, i);
    }
  }

  const internalEdgesByScc: ForeignKeyEdge[][] = rawGroups.map(() => []);
  const selfLoopByScc = Array.from<boolean>({ length: rawGroups.length }).fill(false);

  for (const edge of graph.edges) {
    const fromIdx = tableToSccIdx.get(edge.fromTable);
    const toIdx = tableToSccIdx.get(edge.toTable);
    if (fromIdx === undefined || toIdx === undefined || fromIdx !== toIdx) {
      continue;
    }
    internalEdgesByScc[fromIdx]?.push(edge);
    if (edge.fromTable === edge.toTable) {
      selfLoopByScc[fromIdx] = true;
    }
  }

  const result: SccGroup[] = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const tables = rawGroups[i];
    if (tables === undefined) continue;
    const canonicalId = tables[0];
    if (canonicalId === undefined) continue;
    const hasSelfLoop = selfLoopByScc[i] ?? false;
    result.push({
      id: canonicalId,
      tables,
      isCyclic: tables.length > 1 || hasSelfLoop,
      hasSelfLoop,
      internalEdges: internalEdgesByScc[i] ?? [],
    });
  }

  return result.toSorted((a, b) => compareStrings(a.id, b.id));
}
