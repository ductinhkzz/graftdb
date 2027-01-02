import type { RawSchemaMetadata } from '@ghost-alpha/graftdb-contracts';
import {
  hasMultipleMysqlSchemas,
  quoteMysqlIdentifier,
  quoteMysqlTableQualified,
} from './mysql-quote.js';

/**
 * Synthesizes scoped, deterministic MySQL 8+ DDL (`CREATE TABLE IF NOT EXISTS`
 * plus post-table `ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY`) so cyclic subsets
 * restore cleanly into a fresh local Docker MySQL database.
 */
export function synthesizeMysqlDdl(schema: RawSchemaMetadata): string[] {
  const tableIds = schema.tables.map((t) => t.id);
  const qualifySchema = hasMultipleMysqlSchemas(tableIds);
  const availableTables = new Set(tableIds);
  const statements: string[] = [];
  const fkStatements: string[] = [];

  const sortedTables = [...schema.tables].toSorted((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  for (const table of sortedTables) {
    const exportCols = table.columns.filter((c) => !c.isGenerated);
    if (exportCols.length === 0) continue;

    const defs: string[] = exportCols.map((col) => {
      const colType = col.rawType.trim().length > 0 ? col.rawType : 'TEXT';
      const nullability = col.nullable ? '' : ' NOT NULL';
      return `${quoteMysqlIdentifier(col.name)} ${colType}${nullability}`;
    });

    const exportedColNames = new Set(exportCols.map((c) => c.name));
    if (
      table.primaryKey.length > 0 &&
      table.primaryKey.every((pkCol) => exportedColNames.has(pkCol))
    ) {
      defs.push(`PRIMARY KEY (${table.primaryKey.map(quoteMysqlIdentifier).join(', ')})`);
    }

    for (const uq of table.uniqueConstraints) {
      if (uq.columns.length === 0) continue;
      if (!uq.columns.every((c) => exportedColNames.has(c))) continue;
      defs.push(
        `UNIQUE KEY ${quoteMysqlIdentifier(uq.name)} (${uq.columns.map(quoteMysqlIdentifier).join(', ')})`,
      );
    }

    const qTable = quoteMysqlTableQualified(table.id, qualifySchema);
    statements.push(`CREATE TABLE IF NOT EXISTS ${qTable} (${defs.join(', ')}) ENGINE=InnoDB;`);

    for (const fk of table.foreignKeys) {
      if (fk.isVirtual || !availableTables.has(fk.toTable)) continue;
      if (!fk.fromColumns.every((c) => exportedColNames.has(c))) continue;
      const constraintName = fk.id.startsWith(`fk:${fk.fromTable}:`)
        ? fk.id.slice(`fk:${fk.fromTable}:`.length)
        : fk.id;
      const fromCols = fk.fromColumns.map(quoteMysqlIdentifier).join(', ');
      const toCols = fk.toColumns.map(quoteMysqlIdentifier).join(', ');
      const qTarget = quoteMysqlTableQualified(fk.toTable, qualifySchema);
      fkStatements.push(
        `ALTER TABLE ${qTable} ADD CONSTRAINT ${quoteMysqlIdentifier(constraintName)} FOREIGN KEY (${fromCols}) REFERENCES ${qTarget} (${toCols});`,
      );
    }
  }

  statements.push(...fkStatements);
  return statements;
}
