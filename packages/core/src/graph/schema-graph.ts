import {
  asColumnName,
  asEdgeId,
  asTableId,
  type ColumnName,
  type ForeignKeyEdge,
  type RawSchemaMetadata,
  type TableId,
  type TableMeta,
  type VirtualForeignKeyInput,
} from '@ghost-alpha/graftdb-contracts';

import { compareStrings } from './compare.js';

export interface SchemaGraph {
  readonly tableIds: readonly TableId[];
  readonly tablesById: ReadonlyMap<TableId, TableMeta>;
  readonly edges: readonly ForeignKeyEdge[];
  /** Outgoing FK edges: child table -> parent reference edge. */
  readonly parentsOf: ReadonlyMap<TableId, readonly ForeignKeyEdge[]>;
  /** Incoming FK edges: parent table -> child reference edge. */
  readonly childrenOf: ReadonlyMap<TableId, readonly ForeignKeyEdge[]>;
  /** Warnings emitted for dangling or unresolved physical/virtual foreign keys. */
  readonly warnings: readonly string[];
}

function compareEdges(a: ForeignKeyEdge, b: ForeignKeyEdge): number {
  const byTo = compareStrings(a.toTable, b.toTable);
  if (byTo !== 0) return byTo;
  const byFrom = compareStrings(a.fromTable, b.fromTable);
  if (byFrom !== 0) return byFrom;
  return compareStrings(a.id, b.id);
}

function resolveTableId(
  rawRef: string,
  tablesById: ReadonlyMap<TableId, TableMeta>,
  defaultSchema: string,
): TableId | undefined {
  const direct = asTableId(rawRef);
  if (tablesById.has(direct)) return direct;
  if (!rawRef.includes('.')) {
    const qualified = asTableId(`${defaultSchema}.${rawRef}`);
    if (tablesById.has(qualified)) return qualified;
  }
  return undefined;
}

function normalizeVirtualEdges(
  virtualForeignKeys: readonly VirtualForeignKeyInput[],
  tablesById: ReadonlyMap<TableId, TableMeta>,
  defaultSchema: string,
  warnings: string[],
): ForeignKeyEdge[] {
  const result: ForeignKeyEdge[] = [];
  for (let i = 0; i < virtualForeignKeys.length; i++) {
    const vfk = virtualForeignKeys[i];
    if (vfk === undefined) continue;
    const fromTable = resolveTableId(vfk.fromTable, tablesById, defaultSchema);
    const toTable = resolveTableId(vfk.toTable, tablesById, defaultSchema);
    if (fromTable === undefined || toTable === undefined) {
      warnings.push(
        `Ignored virtual foreign key "${vfk.fromTable}(${vfk.fromColumns.join(',')}) -> ${vfk.toTable}(${vfk.toColumns.join(',')})" because one or both tables were not found in schema.`,
      );
      continue;
    }

    const fromMeta = tablesById.get(fromTable);
    const fromColsByName = new Map<string, boolean>(
      (fromMeta?.columns ?? []).map((c) => [c.name, c.nullable]),
    );
    const fromColumns: ColumnName[] = vfk.fromColumns.map(asColumnName);
    const toColumns: ColumnName[] = vfk.toColumns.map(asColumnName);

    const anyColumnNullable =
      vfk.nullable && fromColumns.some((col) => fromColsByName.get(col) ?? true);
    const allColumnsNullable =
      vfk.nullable && fromColumns.every((col) => fromColsByName.get(col) ?? true);

    result.push({
      id: asEdgeId(vfk.id ?? `virtual:${fromTable}(${fromColumns.join(',')})->${toTable}:${i}`),
      fromTable,
      toTable,
      fromColumns,
      toColumns,
      anyColumnNullable,
      allColumnsNullable,
      matchType: 'SIMPLE',
      deferrable: false,
      isVirtual: true,
    });
  }
  return result;
}

/**
 * Builds an immutable, canonically sorted SchemaGraph in O(V log V + E log E).
 * Pre-sorting tables and edges ensures deterministic Tarjan/Kahn/DSU outcomes across runs.
 */
export function buildSchemaGraph(
  schema: RawSchemaMetadata,
  virtualForeignKeys: readonly VirtualForeignKeyInput[] = [],
): SchemaGraph {
  const tablesById = new Map<TableId, TableMeta>();
  for (const table of schema.tables) {
    tablesById.set(table.id, table);
  }

  const tableIds = [...tablesById.keys()].toSorted(compareStrings);
  const firstTable = tableIds[0] !== undefined ? tablesById.get(tableIds[0]) : undefined;
  const defaultSchema = firstTable?.schema ?? (schema.dialect === 'sqlite' ? 'main' : 'public');

  const rawEdges: ForeignKeyEdge[] = [];
  const warnings: string[] = [];
  for (const tableId of tableIds) {
    const table = tablesById.get(tableId);
    if (table === undefined) continue;
    for (const fk of table.foreignKeys) {
      if (tablesById.has(fk.fromTable) && tablesById.has(fk.toTable)) {
        rawEdges.push(fk);
      } else {
        warnings.push(
          `Ignored dangling foreign key "${fk.id}" (${fk.fromTable} -> ${fk.toTable}) referencing a table outside the loaded schema.`,
        );
      }
    }
  }

  if (virtualForeignKeys.length > 0) {
    rawEdges.push(
      ...normalizeVirtualEdges(virtualForeignKeys, tablesById, defaultSchema, warnings),
    );
  }

  const edges = rawEdges.toSorted(compareEdges);
  const parentsOf = new Map<TableId, ForeignKeyEdge[]>();
  const childrenOf = new Map<TableId, ForeignKeyEdge[]>();

  for (const id of tableIds) {
    parentsOf.set(id, []);
    childrenOf.set(id, []);
  }

  for (const edge of edges) {
    parentsOf.get(edge.fromTable)?.push(edge);
    childrenOf.get(edge.toTable)?.push(edge);
  }

  return { tableIds, tablesById, edges, parentsOf, childrenOf, warnings };
}
