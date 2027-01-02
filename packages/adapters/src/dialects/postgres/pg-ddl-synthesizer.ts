import type { RawSchemaMetadata } from '@ghost-alpha/graftdb-contracts';
import type { PgEnumTypeMeta } from './pg-introspector.js';
import { quotePgIdentifier, quotePgTable } from './pg-quote.js';

function quoteEnumLabel(label: string): string {
  return `'${label.replaceAll("'", "''")}'`;
}

/**
 * Synthesizes scoped, deterministic PostgreSQL DDL (schemas, enums, tables,
 * PKs, UNIQUEs, and post-table `ALTER TABLE ... ADD CONSTRAINT FOREIGN KEY`)
 * so cyclic subsets restore cleanly into a fresh local Docker PostgreSQL DB.
 *
 * Scope note: extensions, triggers, views, and RLS policies are intentionally
 * omitted; use `pg_dump --schema-only` when full database fidelity is required.
 */
export function synthesizePostgresDdl(
  schema: RawSchemaMetadata,
  enumTypes: readonly PgEnumTypeMeta[] = [],
): string[] {
  const statements: string[] = [];

  const nonPublicSchemas = [...new Set(schema.tables.map((t) => t.schema))]
    .filter((s) => s !== 'public')
    .toSorted();
  for (const s of nonPublicSchemas) {
    statements.push(`CREATE SCHEMA IF NOT EXISTS ${quotePgIdentifier(s)};`);
  }

  for (const enumType of enumTypes) {
    if (enumType.labels.length === 0) continue;
    const qualifiedEnum = `${quotePgIdentifier(enumType.schema)}.${quotePgIdentifier(enumType.name)}`;
    const labelsSql = enumType.labels.map(quoteEnumLabel).join(', ');
    statements.push(
      `DO $$ BEGIN CREATE TYPE ${qualifiedEnum} AS ENUM (${labelsSql}); EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,
    );
  }

  const availableTables = new Set(schema.tables.map((t) => t.id));
  const fkStatements: string[] = [];
  const sortedTables = [...schema.tables].toSorted((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  for (const table of sortedTables) {
    const exportCols = table.columns.filter((c) => !c.isGenerated);
    if (exportCols.length === 0) continue;

    const defs: string[] = exportCols.map((col) => {
      const colType = col.rawType.trim().length > 0 ? col.rawType : 'text';
      const nullability = col.nullable ? '' : ' NOT NULL';
      const identity = col.isGeneratedAlwaysIdentity ? ' GENERATED ALWAYS AS IDENTITY' : '';
      return `${quotePgIdentifier(col.name)} ${colType}${nullability}${identity}`;
    });

    const exportedColNames = new Set(exportCols.map((c) => c.name));
    if (
      table.primaryKey.length > 0 &&
      table.primaryKey.every((pkCol) => exportedColNames.has(pkCol))
    ) {
      defs.push(`PRIMARY KEY (${table.primaryKey.map(quotePgIdentifier).join(', ')})`);
    }

    for (const uq of table.uniqueConstraints) {
      if (uq.columns.length === 0) continue;
      if (!uq.columns.every((c) => exportedColNames.has(c))) continue;
      defs.push(
        `CONSTRAINT ${quotePgIdentifier(uq.name)} UNIQUE (${uq.columns.map(quotePgIdentifier).join(', ')})`,
      );
    }

    statements.push(`CREATE TABLE IF NOT EXISTS ${quotePgTable(table.id)} (${defs.join(', ')});`);

    for (const fk of table.foreignKeys) {
      if (fk.isVirtual || !availableTables.has(fk.toTable)) continue;
      if (!fk.fromColumns.every((c) => exportedColNames.has(c))) continue;
      const constraintName = fk.id.startsWith(`fk:${fk.fromTable}:`)
        ? fk.id.slice(`fk:${fk.fromTable}:`.length)
        : fk.id;
      const fromCols = fk.fromColumns.map(quotePgIdentifier).join(', ');
      const toCols = fk.toColumns.map(quotePgIdentifier).join(', ');
      const deferrable = fk.deferrable ? ' DEFERRABLE INITIALLY IMMEDIATE' : '';
      fkStatements.push(
        `ALTER TABLE ${quotePgTable(table.id)} ADD CONSTRAINT ${quotePgIdentifier(constraintName)} FOREIGN KEY (${fromCols}) REFERENCES ${quotePgTable(fk.toTable)} (${toCols})${deferrable};`,
      );
    }
  }

  // Emit FKs after all CREATE TABLE statements so cyclic schemas restore cleanly.
  statements.push(...fkStatements);
  return statements;
}
