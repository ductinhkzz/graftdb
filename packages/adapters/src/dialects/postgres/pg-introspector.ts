import { Pool, type PoolClient } from 'pg';
import {
  asColumnName,
  asEdgeId,
  err,
  makeTableId,
  ok,
  type CellValue,
  type ColumnMeta,
  type ColumnName,
  type DialectCapabilities,
  type ForeignKeyEdge,
  type GraftError,
  type NormalizedColumnType,
  type RawSchemaMetadata,
  type Result,
  type TableId,
  type TableMeta,
  type UniqueConstraintMeta,
} from '@ghost-alpha/graftdb-contracts';
import type {
  AbortSignalLike,
  IntrospectOptions,
  SchemaIntrospector,
} from '@ghost-alpha/graftdb-core';
import { quotePgIdentifier, quotePgTable, redactPgUrl } from './pg-quote.js';
import { PG_DETERMINISTIC_TYPES } from './pg-types.js';

export const PG_CAPABILITIES: DialectCapabilities = {
  kind: 'postgres',
  supportsDeferrableConstraints: true,
  supportsWindowFunctions: true,
  supportsSerialSequences: true,
  maxBindParameters: 60_000,
};

function asRecord(raw: unknown): Map<string, unknown> {
  if (typeof raw !== 'object' || raw === null) return new Map();
  return new Map(Object.entries(raw));
}

function readStr(map: ReadonlyMap<string, unknown>, key: string): string | null {
  const val = map.get(key);
  return typeof val === 'string' ? val : null;
}

function readBool(map: ReadonlyMap<string, unknown>, key: string): boolean {
  return map.get(key) === true;
}

function readStringArray(map: ReadonlyMap<string, unknown>, key: string): string[] {
  const val = map.get(key);
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

export interface PgEnumTypeMeta {
  readonly schema: string;
  readonly name: string;
  readonly labels: readonly string[];
}

function normalizePgType(rawType: string, typeKind = ''): NormalizedColumnType {
  if (typeKind === 'e') return 'string';
  const lower = rawType.toLowerCase();
  if (lower === 'boolean' || lower === 'bool') return 'boolean';
  if (lower === 'uuid') return 'uuid';
  if (lower === 'json' || lower === 'jsonb') return 'json';
  if (lower === 'bytea') return 'binary';
  if (lower === 'date') return 'date';
  if (lower.startsWith('timestamp')) return 'datetime';
  if (
    lower === 'smallint' ||
    lower === 'integer' ||
    lower === 'bigint' ||
    lower === 'int2' ||
    lower === 'int4' ||
    lower === 'int8'
  ) {
    return 'integer';
  }
  if (
    lower.startsWith('numeric') ||
    lower.startsWith('decimal') ||
    lower === 'real' ||
    lower === 'double precision' ||
    lower === 'float4' ||
    lower === 'float8'
  ) {
    return 'float';
  }
  if (
    lower.startsWith('character') ||
    lower.startsWith('varchar') ||
    lower.startsWith('bpchar') ||
    lower === 'text' ||
    lower === 'citext' ||
    lower === 'inet' ||
    lower === 'cidr'
  ) {
    return 'string';
  }
  return 'unknown';
}

function parsePgMaxLength(formatType: string): number | null {
  const match = /\((\d+)\)$/.exec(formatType);
  if (match === null || match[1] === undefined) return null;
  const lower = formatType.toLowerCase();
  if (
    !lower.startsWith('character') &&
    !lower.startsWith('varchar') &&
    !lower.startsWith('bpchar')
  ) {
    return null;
  }
  const len = Number.parseInt(match[1], 10);
  return Number.isFinite(len) && len > 0 ? len : null;
}

export function pgValueToCell(raw: unknown, isJsonColumn: boolean): CellValue {
  if (raw === null || raw === undefined) return null;
  if (isJsonColumn) return { json: raw };
  if (Array.isArray(raw)) return { pgArray: raw };
  if (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'bigint') return raw;
  if (typeof raw === 'string') return raw;
  if (raw instanceof Date) return raw.toISOString();
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw);
  if (raw instanceof Uint8Array) return raw;
  return { json: raw };
}

function extractSimpleExpressionColumn(indexDef: string): string | null {
  const match =
    /\(\s*(?:lower|upper|btrim|trim)\s*\(\s*\(*"?([A-Za-z_][A-Za-z0-9_]*)"?(?:::[A-Za-z0-9_." ]+)?\)*\s*\)\s*\)/i.exec(
      indexDef,
    );
  return match?.[1] ?? null;
}

function formatError(error: unknown, connectionUrl: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replaceAll(connectionUrl, redactPgUrl(connectionUrl));
}

/**
 * Strictly read-only PostgreSQL schema introspector powered by `pg_catalog`.
 * Uses transaction-scoped `BEGIN READ ONLY` + `SET LOCAL statement_timeout` for
 * PgBouncer transaction-pooling compatibility.
 */
export class PostgresSchemaIntrospector implements SchemaIntrospector {
  readonly capabilities: DialectCapabilities = PG_CAPABILITIES;
  private pool: Pool | null = null;
  private knownColumnsByTable = new Map<TableId, Map<ColumnName, NormalizedColumnType>>();

  constructor(
    private readonly connectionUrl: string,
    private readonly defaultSchemas: readonly string[] = ['public'],
  ) {}

  private getPool(): Pool {
    if (this.pool === null) {
      this.pool = new Pool({
        connectionString: this.connectionUrl,
        max: 4,
        types: PG_DETERMINISTIC_TYPES,
      });
    }
    return this.pool;
  }

  private async runReadOnlyTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.getPool().connect();
    let inTx = false;
    try {
      await client.query('BEGIN READ ONLY');
      inTx = true;
      await client.query("SET LOCAL statement_timeout = '30000'");
      return await fn(client);
    } finally {
      try {
        if (inTx) {
          await client.query('ROLLBACK');
        }
      } finally {
        client.release();
      }
    }
  }

  async introspect(
    options: IntrospectOptions,
    signal: AbortSignalLike,
  ): Promise<Result<RawSchemaMetadata, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'PostgreSQL introspection cancelled' });
    }

    const schemas =
      options.includeSchemas !== undefined && options.includeSchemas.length > 0
        ? [...options.includeSchemas]
        : [...this.defaultSchemas];

    try {
      const [tablesRes, colsRes, indexesRes, fksRes] = await this.runReadOnlyTx(async (client) => {
        const tables = await client.query(
          `SELECT n.nspname AS schema_name, c.relname AS table_name
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname = ANY($1::text[])
           ORDER BY n.nspname, c.relname`,
          [schemas],
        );
        const cols = await client.query(
          `SELECT
             n.nspname AS schema_name,
             c.relname AS table_name,
             a.attname AS column_name,
             a.attnum AS attnum,
             pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type,
             t.typtype::text AS type_kind,
             a.attnotnull AS not_null,
             a.attgenerated AS attgenerated,
             a.attidentity AS attidentity,
             pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_expr
           FROM pg_catalog.pg_attribute a
           JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
           LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
           WHERE c.relkind IN ('r', 'p')
             AND NOT c.relispartition
             AND n.nspname = ANY($1::text[])
             AND a.attnum > 0
             AND NOT a.attisdropped
           ORDER BY n.nspname, c.relname, a.attnum`,
          [schemas],
        );
        const indexes = await client.query(
          `SELECT
             n.nspname AS schema_name,
             t.relname AS table_name,
             i.relname AS index_name,
             ix.indisprimary AS is_primary,
             ix.indisunique AS is_unique,
             ix.indpred IS NOT NULL AS is_partial,
             pg_catalog.pg_get_indexdef(ix.indexrelid) AS index_def,
             ARRAY(
               SELECT COALESCE(a.attname::text, '__expr__')
               FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
               LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
               WHERE k.ord <= ix.indnkeyatts
               ORDER BY k.ord
             ) AS column_names
           FROM pg_catalog.pg_index ix
           JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
           JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
           WHERE t.relkind IN ('r', 'p')
             AND NOT t.relispartition
             AND n.nspname = ANY($1::text[])
             AND (ix.indisprimary OR ix.indisunique)
             AND ix.indisvalid
           ORDER BY n.nspname, t.relname, i.relname`,
          [schemas],
        );
        const fks = await client.query(
          `SELECT
             con.conname AS constraint_name,
             fn.nspname AS from_schema,
             fc.relname AS from_table,
             tn.nspname AS to_schema,
             tc.relname AS to_table,
             con.confmatchtype::text AS match_type,
             con.condeferrable AS deferrable,
             ARRAY(
               SELECT a.attname::text
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
               ORDER BY k.ord
             ) AS from_columns,
             ARRAY(
               SELECT a.attname::text
               FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
               ORDER BY k.ord
             ) AS to_columns
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class fc ON fc.oid = con.conrelid
           JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
           JOIN pg_catalog.pg_class tc ON tc.oid = con.confrelid
           JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
           WHERE con.contype = 'f'
             AND fn.nspname = ANY($1::text[])
           ORDER BY fn.nspname, fc.relname, con.conname`,
          [schemas],
        );
        return [tables, cols, indexes, fks] as const;
      });

      if (signal.aborted) {
        return err({ code: 'CANCELLED', message: 'PostgreSQL introspection cancelled' });
      }

      const tableOrder: { id: TableId; schema: string; name: string }[] = [];
      const columnsByTable = new Map<TableId, ColumnMeta[]>();
      const nullableByTable = new Map<TableId, Map<ColumnName, boolean>>();
      const pkOrdinalByTable = new Map<TableId, Map<ColumnName, number>>();
      const singleUniqueByTable = new Map<TableId, Set<ColumnName>>();
      const uniquesByTable = new Map<TableId, UniqueConstraintMeta[]>();
      const fksByTable = new Map<TableId, ForeignKeyEdge[]>();

      for (const raw of tablesRes.rows) {
        const m = asRecord(raw);
        const schema = readStr(m, 'schema_name');
        const name = readStr(m, 'table_name');
        if (schema === null || name === null) continue;
        const id = makeTableId(schema, name);
        tableOrder.push({ id, schema, name });
        columnsByTable.set(id, []);
        nullableByTable.set(id, new Map());
        pkOrdinalByTable.set(id, new Map());
        singleUniqueByTable.set(id, new Set());
        uniquesByTable.set(id, []);
        fksByTable.set(id, []);
      }

      // Process PK & global (non-partial, non-expression) unique indexes first.
      for (const raw of indexesRes.rows) {
        const m = asRecord(raw);
        const schema = readStr(m, 'schema_name');
        const tableName = readStr(m, 'table_name');
        const indexName = readStr(m, 'index_name');
        if (schema === null || tableName === null || indexName === null) continue;
        const id = makeTableId(schema, tableName);
        const isPrimary = readBool(m, 'is_primary');
        const isPartial = readBool(m, 'is_partial');
        const indexDef = readStr(m, 'index_def') ?? '';
        const colNames = readStringArray(m, 'column_names');

        if (colNames.length === 0) continue;

        if (colNames.includes('__expr__')) {
          if (!isPrimary && colNames.length === 1) {
            const exprCol = extractSimpleExpressionColumn(indexDef);
            if (exprCol !== null) {
              singleUniqueByTable.get(id)?.add(asColumnName(exprCol));
            }
          }
          continue;
        }

        if (isPrimary) {
          const pkMap = pkOrdinalByTable.get(id);
          if (pkMap !== undefined) {
            colNames.forEach((col, idx) => pkMap.set(asColumnName(col), idx + 1));
          }
          continue;
        }

        const typedCols = colNames.map(asColumnName);
        if (typedCols.length === 1 && typedCols[0] !== undefined) {
          // Partial single-column unique indexes (e.g. WHERE deleted_at IS NULL) still constrain pseudonym uniqueness.
          singleUniqueByTable.get(id)?.add(typedCols[0]);
        }
        if (isPartial) continue;
        uniquesByTable.get(id)?.push({ name: indexName, columns: typedCols });
      }

      const nextKnownColumns = new Map<TableId, Map<ColumnName, NormalizedColumnType>>();
      for (const raw of colsRes.rows) {
        const m = asRecord(raw);
        const schema = readStr(m, 'schema_name');
        const tableName = readStr(m, 'table_name');
        const colNameStr = readStr(m, 'column_name');
        const rawType = readStr(m, 'formatted_type') ?? '';
        const typeKind = readStr(m, 'type_kind') ?? '';
        if (schema === null || tableName === null || colNameStr === null) continue;
        const id = makeTableId(schema, tableName);
        const colName = asColumnName(colNameStr);
        const pkOrdinal = pkOrdinalByTable.get(id)?.get(colName) ?? 0;
        const isPrimaryKey = pkOrdinal > 0;
        const nullable = !readBool(m, 'not_null') && !isPrimaryKey;
        const generatedFlag = readStr(m, 'attgenerated') ?? '';
        const identityFlag = readStr(m, 'attidentity') ?? '';
        const normalizedType = normalizePgType(rawType, typeKind);

        nullableByTable.get(id)?.set(colName, nullable);
        columnsByTable.get(id)?.push({
          name: colName,
          rawType,
          normalizedType,
          nullable,
          isPrimaryKey,
          primaryKeyOrdinal: pkOrdinal,
          isUnique: isPrimaryKey || (singleUniqueByTable.get(id)?.has(colName) ?? false),
          isGenerated: generatedFlag.length > 0,
          ...(identityFlag === 'a' ? { isGeneratedAlwaysIdentity: true } : {}),
          maxLength: parsePgMaxLength(rawType),
          defaultExpr: readStr(m, 'default_expr'),
        });

        let colTypes = nextKnownColumns.get(id);
        if (colTypes === undefined) {
          colTypes = new Map();
          nextKnownColumns.set(id, colTypes);
        }
        colTypes.set(colName, normalizedType);
      }

      for (const raw of fksRes.rows) {
        const m = asRecord(raw);
        const constraintName = readStr(m, 'constraint_name');
        const fromSchema = readStr(m, 'from_schema');
        const fromTableName = readStr(m, 'from_table');
        const toSchema = readStr(m, 'to_schema');
        const toTableName = readStr(m, 'to_table');
        if (
          constraintName === null ||
          fromSchema === null ||
          fromTableName === null ||
          toSchema === null ||
          toTableName === null
        ) {
          continue;
        }
        const fromTable = makeTableId(fromSchema, fromTableName);
        const toTable = makeTableId(toSchema, toTableName);
        const fromColumns = readStringArray(m, 'from_columns').map(asColumnName);
        const toColumns = readStringArray(m, 'to_columns').map(asColumnName);
        if (fromColumns.length === 0 || fromColumns.length !== toColumns.length) continue;

        const nullMap = nullableByTable.get(fromTable);
        const anyColumnNullable = fromColumns.some((col) => nullMap?.get(col) ?? false);
        const allColumnsNullable = fromColumns.every((col) => nullMap?.get(col) ?? false);
        const matchTypeRaw = readStr(m, 'match_type');

        fksByTable.get(fromTable)?.push({
          id: asEdgeId(`fk:${fromTable}:${constraintName}`),
          fromTable,
          toTable,
          fromColumns,
          toColumns,
          anyColumnNullable,
          allColumnsNullable,
          matchType: matchTypeRaw === 'f' ? 'FULL' : 'SIMPLE',
          deferrable: readBool(m, 'deferrable'),
          isVirtual: false,
        });
      }

      const tables: TableMeta[] = tableOrder.map(({ id, schema, name }) => {
        const columns = columnsByTable.get(id) ?? [];
        const primaryKey = columns
          .filter((c) => c.isPrimaryKey)
          .toSorted((a, b) => a.primaryKeyOrdinal - b.primaryKeyOrdinal)
          .map((c) => c.name);
        return {
          id,
          schema,
          name,
          columns,
          primaryKey,
          uniqueConstraints: uniquesByTable.get(id) ?? [],
          foreignKeys: fksByTable.get(id) ?? [],
        };
      });

      this.knownColumnsByTable = nextKnownColumns;

      return ok({
        dialect: 'postgres',
        capabilities: this.capabilities,
        tables,
      });
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to introspect PostgreSQL schema: ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async sampleColumnValues(
    table: TableId,
    columns: readonly ColumnName[],
    limit: number,
    signal: AbortSignalLike,
  ): Promise<Result<ReadonlyMap<ColumnName, readonly CellValue[]>, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'PostgreSQL sampling cancelled' });
    }
    const allowed = this.knownColumnsByTable.get(table);
    if (allowed === undefined) {
      return err({
        code: 'INTROSPECTION',
        message: `Unknown PostgreSQL table "${table}" requested for sampling`,
      });
    }
    const safeCols = columns.filter((c) => allowed.has(c));
    if (safeCols.length === 0) return ok(new Map());

    const clampedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 20;
    try {
      const colList = safeCols.map(quotePgIdentifier).join(', ');
      const res = await this.runReadOnlyTx((client) =>
        client.query(`SELECT ${colList} FROM ${quotePgTable(table)} LIMIT $1`, [clampedLimit]),
      );
      const samples = new Map<ColumnName, CellValue[]>();
      for (const col of safeCols) samples.set(col, []);
      for (const raw of res.rows) {
        const map = asRecord(raw);
        for (const col of safeCols) {
          const isJson = allowed.get(col) === 'json';
          samples.get(col)?.push(pgValueToCell(map.get(col), isJson));
        }
      }
      return ok(samples);
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to sample table "${table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async readEnumTypes(
    schemas: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<readonly PgEnumTypeMeta[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'Cancelled reading PostgreSQL enum types' });
    }
    const targetSchemas = schemas.length > 0 ? [...schemas] : [...this.defaultSchemas];
    try {
      const res = await this.runReadOnlyTx((client) =>
        client.query(
          `SELECT n.nspname AS schema_name, t.typname AS enum_name, e.enumlabel AS enum_label
           FROM pg_catalog.pg_type t
           JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid
           JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname = ANY($1::text[])
           ORDER BY n.nspname, t.typname, e.enumsortorder`,
          [targetSchemas],
        ),
      );
      const grouped = new Map<string, { schema: string; name: string; labels: string[] }>();
      for (const raw of res.rows) {
        const m = asRecord(raw);
        const schema = readStr(m, 'schema_name');
        const name = readStr(m, 'enum_name');
        const label = readStr(m, 'enum_label');
        if (schema === null || name === null || label === null) continue;
        const key = `${schema}.${name}`;
        let entry = grouped.get(key);
        if (entry === undefined) {
          entry = { schema, name, labels: [] };
          grouped.set(key, entry);
        }
        entry.labels.push(label);
      }
      return ok([...grouped.values()]);
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to read PostgreSQL enum types: ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async close(): Promise<void> {
    if (this.pool !== null) {
      const pool = this.pool;
      this.pool = null;
      await pool.end();
    }
  }
}
