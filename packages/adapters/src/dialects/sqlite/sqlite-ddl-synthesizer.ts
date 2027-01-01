import type {
  NormalizedColumnType,
  RawSchemaMetadata,
  TableId,
} from '@ghost-alpha/graftdb-contracts';
import { quoteSqliteIdentifier } from './sqlite-introspector.js';

function mapColumnTypeToSqlite(normalizedType: NormalizedColumnType): string {
  switch (normalizedType) {
    case 'integer':
    case 'boolean':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    case 'binary':
      return 'BLOB';
    case 'string':
    case 'uuid':
    case 'date':
    case 'datetime':
    case 'json':
    case 'unknown':
      return 'TEXT';
  }
}

/**
 * Returns a deterministic SQLite table name resolver for any source dialect.
 * Single-schema sources map cleanly to unqualified names (`users`, `orders`),
 * while multi-schema sources qualify as `<schema>__<table>` to prevent collisions.
 */
export function createSqliteTableNameResolver(
  schema: RawSchemaMetadata,
): (tableId: TableId) => string {
  const distinctSchemas = new Set(schema.tables.map((t) => t.schema));
  const useSchemaPrefix = schema.dialect !== 'sqlite' && distinctSchemas.size > 1;
  return (tableId: TableId) => {
    const dotIdx = tableId.indexOf('.');
    if (dotIdx <= 0) return tableId;
    if (useSchemaPrefix) {
      return `${tableId.slice(0, dotIdx)}__${tableId.slice(dotIdx + 1)}`;
    }
    return tableId.slice(dotIdx + 1);
  };
}

/**
 * Synthesizes deterministic SQLite `CREATE TABLE` DDL from canonical `RawSchemaMetadata`
 * so PostgreSQL and MySQL subsets can be exported directly into portable `.sqlite` sandboxes.
 */
export function synthesizeSqliteDdl(
  schema: RawSchemaMetadata,
  options?: { readonly tableNameResolver?: (tableId: TableId) => string },
): string[] {
  const resolveName = options?.tableNameResolver ?? createSqliteTableNameResolver(schema);
  const availableTables = new Set(schema.tables.map((t) => t.id));
  const statements: string[] = [];

  for (const table of schema.tables) {
    const exportCols = table.columns.filter((c) => !c.isGenerated);
    if (exportCols.length === 0) continue;

    const defs: string[] = exportCols.map((col) => {
      const colType = mapColumnTypeToSqlite(col.normalizedType);
      const nullability = col.nullable ? '' : ' NOT NULL';
      return `${quoteSqliteIdentifier(col.name)} ${colType}${nullability}`;
    });

    const exportedColNames = new Set(exportCols.map((c) => c.name));
    if (
      table.primaryKey.length > 0 &&
      table.primaryKey.every((pkCol) => exportedColNames.has(pkCol))
    ) {
      defs.push(`PRIMARY KEY (${table.primaryKey.map(quoteSqliteIdentifier).join(', ')})`);
    }

    for (const uq of table.uniqueConstraints) {
      if (uq.columns.length === 0) continue;
      if (!uq.columns.every((c) => exportedColNames.has(c))) continue;
      defs.push(`UNIQUE (${uq.columns.map(quoteSqliteIdentifier).join(', ')})`);
    }

    for (const fk of table.foreignKeys) {
      if (fk.isVirtual || !availableTables.has(fk.toTable)) continue;
      if (!fk.fromColumns.every((c) => exportedColNames.has(c))) continue;
      const fromList = fk.fromColumns.map(quoteSqliteIdentifier).join(', ');
      const toList = fk.toColumns.map(quoteSqliteIdentifier).join(', ');
      const targetTable = quoteSqliteIdentifier(resolveName(fk.toTable));
      defs.push(`FOREIGN KEY (${fromList}) REFERENCES ${targetTable} (${toList})`);
    }

    statements.push(
      `CREATE TABLE IF NOT EXISTS ${quoteSqliteIdentifier(resolveName(table.id))} (${defs.join(', ')});`,
    );
  }

  return statements;
}
