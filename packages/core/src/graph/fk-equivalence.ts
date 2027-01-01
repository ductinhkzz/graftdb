import {
  makeDomainKey,
  type ColumnName,
  type DomainKey,
  type FkEquivalenceClass,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';
import { compareStrings } from './compare.js';
import type { SchemaGraph } from './schema-graph.js';

interface NodeRef {
  readonly table: TableId;
  readonly column: ColumnName;
  readonly domainKey: DomainKey;
}

interface CandidatePriority {
  readonly isPrimaryKey: boolean;
  readonly isUnique: boolean;
  readonly refCount: number;
  readonly domainKey: DomainKey;
}

function isHigherPriority(candidate: CandidatePriority, best: CandidatePriority): boolean {
  if (candidate.isPrimaryKey !== best.isPrimaryKey) return candidate.isPrimaryKey;
  if (candidate.isUnique !== best.isUnique) return candidate.isUnique;
  if (candidate.refCount !== best.refCount) return candidate.refCount > best.refCount;
  return compareStrings(candidate.domainKey, best.domainKey) < 0;
}

/**
 * Disjoint-Set Union (path compression + union by rank) computing FK column equivalence classes.
 * Time: O(E * alpha(C)), Space: O(C_fk).
 * Ensures anonymizing a referenced PK/UK/FK hashes linked columns under one canonical DomainKey.
 */
export function buildFkEquivalenceClasses(graph: SchemaGraph): FkEquivalenceClass[] {
  const parent = new Map<DomainKey, DomainKey>();
  const rank = new Map<DomainKey, number>();
  const refByKey = new Map<DomainKey, NodeRef>();
  const referencedCount = new Map<DomainKey, number>();

  function ensureNode(table: TableId, column: ColumnName): DomainKey {
    const key = makeDomainKey(table, column);
    if (!parent.has(key)) {
      parent.set(key, key);
      rank.set(key, 0);
      refByKey.set(key, { table, column, domainKey: key });
    }
    return key;
  }

  function find(key: DomainKey): DomainKey {
    let root = key;
    while (true) {
      const next = parent.get(root);
      if (next === undefined || next === root) break;
      root = next;
    }
    // Path compression
    let current = key;
    while (current !== root) {
      const next = parent.get(current);
      if (next === undefined) break;
      parent.set(current, root);
      current = next;
    }
    return root;
  }

  function union(a: DomainKey, b: DomainKey): void {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;

    const rankA = rank.get(rootA) ?? 0;
    const rankB = rank.get(rootB) ?? 0;
    if (rankA < rankB) {
      parent.set(rootA, rootB);
    } else if (rankA > rankB) {
      parent.set(rootB, rootA);
    } else {
      parent.set(rootB, rootA);
      rank.set(rootA, rankA + 1);
    }
  }

  for (const edge of graph.edges) {
    const width = Math.min(edge.fromColumns.length, edge.toColumns.length);
    for (let i = 0; i < width; i++) {
      const fromCol = edge.fromColumns[i];
      const toCol = edge.toColumns[i];
      if (fromCol === undefined || toCol === undefined) continue;

      const fromKey = ensureNode(edge.fromTable, fromCol);
      const toKey = ensureNode(edge.toTable, toCol);
      referencedCount.set(toKey, (referencedCount.get(toKey) ?? 0) + 1);
      union(fromKey, toKey);
    }
  }

  const groups = new Map<DomainKey, DomainKey[]>();
  for (const key of parent.keys()) {
    const root = find(key);
    let members = groups.get(root);
    if (members === undefined) {
      members = [];
      groups.set(root, members);
    }
    members.push(key);
  }

  const columnMetaByKey = new Map<DomainKey, { isPrimaryKey: boolean; isUnique: boolean }>();
  for (const table of graph.tablesById.values()) {
    for (const column of table.columns) {
      columnMetaByKey.set(makeDomainKey(table.id, column.name), {
        isPrimaryKey: column.isPrimaryKey,
        isUnique: column.isUnique,
      });
    }
  }

  const classes: FkEquivalenceClass[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const sortedMembers = members.toSorted(compareStrings);

    // Elect canonical root: PK > UNIQUE > highest incoming refCount > lexicographic DomainKey.
    let canonical = sortedMembers[0];
    if (canonical === undefined) continue;
    let bestPriority: CandidatePriority | null = null;

    for (const member of sortedMembers) {
      const ref = refByKey.get(member);
      if (ref === undefined) continue;
      const colMeta = columnMetaByKey.get(member);
      const candidate: CandidatePriority = {
        isPrimaryKey: colMeta?.isPrimaryKey ?? false,
        isUnique: colMeta?.isUnique ?? false,
        refCount: referencedCount.get(member) ?? 0,
        domainKey: member,
      };
      if (bestPriority === null || isHigherPriority(candidate, bestPriority)) {
        bestPriority = candidate;
        canonical = member;
      }
    }

    const rootRef = refByKey.get(canonical);
    if (rootRef === undefined) continue;

    classes.push({
      canonicalDomainKey: rootRef.domainKey,
      rootTable: rootRef.table,
      rootColumn: rootRef.column,
      members: sortedMembers,
    });
  }

  return classes.toSorted((a, b) => compareStrings(a.canonicalDomainKey, b.canonicalDomainKey));
}
