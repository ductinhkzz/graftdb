import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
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
import {
  parseMysqlDatabaseName,
  quoteMysqlIdentifier,
  quoteMysqlTable,
  redactMysqlUrl,
} from './mysql-quote.js';

export const MYSQL_CAPABILITIES: DialectCapabilities = {
  kind: 'mysql',
  supportsDeferrableConstraints: false,
  supportsWindowFunctions: true,
  supportsSerialSequences: false,
  maxBindParameters: 60_000,
};

function asRecord(raw: unknown): Map<string, unknown> {
  if (typeof raw !== 'object' || raw === null) return new Map();
  return new Map(Object.entries(raw));
}

function readStr(map: ReadonlyMap<string, unknown>, key: string): string | null {
  const val = map.get(key) ?? map.get(key.toLowerCase());
  return typeof val === 'string' ? val : null;
}

function readNum(map: ReadonlyMap<string, unknown>, key: string): number | null {
  const val = map.get(key) ?? map.get(key.toLowerCase());
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'string') {
    const parsed = Number.parseInt(val, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeMysqlType(columnType: string, dataType: string): NormalizedColumnType {
  const colLower = columnType.toLowerCase();
  const dataLower = dataType.toLowerCase();
  if (colLower === 'tinyint(1)' || colLower === 'bit(1)' || dataLower === 'boolean') {
    return 'boolean';
  }
  if (dataLower === 'json') return 'json';
  if (
    dataLower === 'blob' ||
    dataLower === 'tinyblob' ||
    dataLower === 'mediumblob' ||
    dataLower === 'longblob' ||
    dataLower === 'binary' ||
    dataLower === 'varbinary' ||
    dataLower === 'bit'
  ) {
    return 'binary';
  }
  if (dataLower === 'date') return 'date';
  if (dataLower === 'datetime' || dataLower === 'timestamp') return 'datetime';
  if (
    dataLower === 'tinyint' ||
    dataLower === 'smallint' ||
    dataLower === 'mediumint' ||
    dataLower === 'int' ||
    dataLower === 'integer' ||
    dataLower === 'bigint' ||
    dataLower === 'year'
  ) {
    return 'integer';
  }
  if (
    dataLower === 'decimal' ||
    dataLower === 'numeric' ||
    dataLower === 'float' ||
    dataLower === 'double'
  ) {
    return 'float';
  }
  if (
    dataLower === 'char' ||
    dataLower === 'varchar' ||
    dataLower === 'tinytext' ||
    dataLower === 'text' ||
    dataLower === 'mediumtext' ||
    dataLower === 'longtext' ||
    dataLower === 'enum' ||
    dataLower === 'set'
  ) {
    return 'string';
  }
  return 'unknown';
}

export function mysqlValueToCell(raw: unknown, isJsonColumn: boolean): CellValue {
  if (raw === null || raw === undefined) return null;
  if (isJsonColumn) {
    if (typeof raw === 'string') {
      try {
        return { json: JSON.parse(raw) };
      } catch {
        return { json: raw };
      }
    }
    return { json: raw };
  }
  if (typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'bigint') return raw;
  if (typeof raw === 'string') return raw;
  if (raw instanceof Date) return raw.toISOString();
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw);
  if (raw instanceof Uint8Array) return raw;
  return { json: raw };
}

function formatError(error: unknown, connectionUrl: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replaceAll(connectionUrl, redactMysqlUrl(connectionUrl));
}

function rowArray(result: unknown): readonly unknown[] {
  return Array.isArray(result) ? result : [];
}

function buildPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export async function setMysqlExecutionTimeout(
  conn: PoolConnection,
  timeoutMs: number,
): Promise<void> {
  const safeMs = Math.max(0, Math.trunc(timeoutMs));
  try {
    await conn.query(`SET SESSION MAX_EXECUTION_TIME = ${safeMs}`);
  } catch (error) {
    const record = asRecord(error);
    const code = readStr(record, 'code');
    const errno = readNum(record, 'errno');
    // MariaDB does not expose MySQL's MAX_EXECUTION_TIME session variable.
    if (code === 'ER_UNKNOWN_SYSTEM_VARIABLE' || errno === 1193) {
      return;
    }
    throw error;
  }
}

/**
 * Strictly read-only MySQL 8+ / MariaDB schema introspector powered by `information_schema`.
 * Enforces `SET SESSION TRANSACTION READ ONLY` and bounded `MAX_EXECUTION_TIME` per connection.
 */
export class MysqlSchemaIntrospector implements SchemaIntrospector {
  readonly capabilities: DialectCapabilities = MYSQL_CAPABILITIES;
  private pool: Pool | null = null;
  private knownColumnsByTable = new Map<TableId, Map<ColumnName, NormalizedColumnType>>();

  constructor(
    private readonly connectionUrl: string,
    private readonly defaultSchemas?: readonly string[],
  ) {}

  private getPool(): Pool {
    if (this.pool === null) {
      this.pool = createPool({
        uri: this.connectionUrl,
        connectionLimit: 4,
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: false,
        multipleStatements: false,
      });
    }
    return this.pool;
  }

  private async resolveSchemas(
    conn: PoolConnection,
    requested: readonly string[] | undefined,
  ): Promise<string[]> {
    if (requested !== undefined && requested.length > 0) {
      return [...requested];
    }
    if (this.defaultSchemas !== undefined && this.defaultSchemas.length > 0) {
      return [...this.defaultSchemas];
    }
    const fromUrl = parseMysqlDatabaseName(this.connectionUrl);
    if (fromUrl !== null) {
      return [fromUrl];
    }
    const [rows] = await conn.query('SELECT DATABASE() AS db_name');
    const first = rowArray(rows)[0];
    const dbName = readStr(asRecord(first), 'db_name');
    return dbName !== null && dbName.length > 0 ? [dbName] : [];
  }

  async introspect(
    options: IntrospectOptions,
    signal: AbortSignalLike,
  ): Promise<Result<RawSchemaMetadata, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'MySQL introspection cancelled' });
    }

    let conn: PoolConnection | null = null;
    try {
      conn = await this.getPool().getConnection();
      await conn.query('SET SESSION TRANSACTION READ ONLY');
      await setMysqlExecutionTimeout(conn, 30_000);

      const schemas = await this.resolveSchemas(conn, options.includeSchemas);
      if (schemas.length === 0) {
        return err({
          code: 'INTROSPECTION',
          message:
            'No MySQL database/schema selected. Include the database name in the URL or pass --schema <db_name>.',
        });
      }

      const ph = buildPlaceholders(schemas.length);
      const [tablesRes] = await conn.query(
        `SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name
         FROM information_schema.TABLES
         WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_SCHEMA IN (${ph})
         ORDER BY TABLE_SCHEMA, TABLE_NAME`,
        schemas,
      );
      const [colsRes] = await conn.query(
        `SELECT
           TABLE_SCHEMA AS schema_name,
           TABLE_NAME AS table_name,
           COLUMN_NAME AS column_name,
           ORDINAL_POSITION AS ordinal_position,
           DATA_TYPE AS data_type,
           COLUMN_TYPE AS column_type,
           IS_NULLABLE AS is_nullable,
           COLUMN_KEY AS column_key,
           CHARACTER_MAXIMUM_LENGTH AS max_length,
           COLUMN_DEFAULT AS default_expr,
           EXTRA AS extra
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA IN (${ph})
         ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
        schemas,
      );
      const [statsRes] = await conn.query(
        `SELECT
           TABLE_SCHEMA AS schema_name,
           TABLE_NAME AS table_name,
           INDEX_NAME AS index_name,
           NON_UNIQUE AS non_unique,
           SEQ_IN_INDEX AS seq_in_index,
           COLUMN_NAME AS column_name,
           SUB_PART AS sub_part
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA IN (${ph}) AND NON_UNIQUE = 0
         ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
        schemas,
      );
      const [fksRes] = await conn.query(
        `SELECT
           kcu.CONSTRAINT_NAME AS constraint_name,
           kcu.TABLE_SCHEMA AS from_schema,
           kcu.TABLE_NAME AS from_table,
           kcu.COLUMN_NAME AS from_column,
           kcu.ORDINAL_POSITION AS ordinal_position,
           kcu.REFERENCED_TABLE_SCHEMA AS to_schema,
           kcu.REFERENCED_TABLE_NAME AS to_table,
           kcu.REFERENCED_COLUMN_NAME AS to_column
         FROM information_schema.KEY_COLUMN_USAGE kcu
         JOIN information_schema.TABLE_CONSTRAINTS tc
           ON tc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
          AND tc.TABLE_NAME = kcu.TABLE_NAME
          AND tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
         WHERE tc.CONSTRAINT_TYPE = 'FOREIGN KEY'
           AND kcu.TABLE_SCHEMA IN (${ph})
           AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY kcu.TABLE_SCHEMA, kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
        schemas,
      );

      if (signal.aborted) {
        return err({ code: 'CANCELLED', message: 'MySQL introspection cancelled' });
      }

      const tableOrder: { id: TableId; schema: string; name: string }[] = [];
      const columnsByTable = new Map<TableId, ColumnMeta[]>();
      const nullableByTable = new Map<TableId, Map<ColumnName, boolean>>();
      const pkOrdinalByTable = new Map<TableId, Map<ColumnName, number>>();
      const singleUniqueByTable = new Map<TableId, Set<ColumnName>>();
      const uniquesByTable = new Map<TableId, UniqueConstraintMeta[]>();
      const fksByTable = new Map<TableId, ForeignKeyEdge[]>();

      for (const raw of rowArray(tablesRes)) {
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

      // Group unique/primary index columns by (tableId, indexName).
      interface IndexAccum {
        readonly tableId: TableId;
        readonly indexName: string;
        hasInvalidColumn: boolean;
        readonly cols: { seq: number; name: string }[];
      }
      const indexMap = new Map<string, IndexAccum>();
      for (const raw of rowArray(statsRes)) {
        const m = asRecord(raw);
        const schema = readStr(m, 'schema_name');
        const tableName = readStr(m, 'table_name');
        const indexName = readStr(m, 'index_name');
        const colName = readStr(m, 'column_name');
        const subPart = readNum(m, 'sub_part');
        const seq = readNum(m, 'seq_in_index') ?? 0;
        if (schema === null || tableName === null || indexName === null) continue;
        const tableId = makeTableId(schema, tableName);
        const key = `${tableId}\u0000${indexName}`;
        let accum = indexMap.get(key);
        if (accum === undefined) {
          accum = { tableId, indexName, hasInvalidColumn: false, cols: [] };
          indexMap.set(key, accum);
        }
        // Skip functional/expression indexes (NULL column_name) and prefix-only unique indexes.
        if (colName === null || subPart !== null) {
          accum.hasInvalidColumn = true;
          continue;
        }
        accum.cols.push({ seq, name: colName });
      }

      for (const accum of indexMap.values()) {
        if (accum.hasInvalidColumn || accum.cols.length === 0) continue;
        const orderedCols = accum.cols
          .toSorted((a, b) => a.seq - b.seq)
          .map((c) => asColumnName(c.name));
        if (accum.indexName === 'PRIMARY') {
          const pkMap = pkOrdinalByTable.get(accum.tableId);
          if (pkMap !== undefined) {
            orderedCols.forEach((col, idx) => pkMap.set(col, idx + 1));
          }
          continue;
        }
        uniquesByTable.get(accum.tableId)?.push({ name: accum.indexName, columns: orderedCols });
        if (orderedCols.length === 1 && orderedCols[0] !== undefined) {
          singleUniqueByTable.get(accum.tableId)?.add(orderedCols[0]);
        }
      }

      const nextKnownColumns = new Map<TableId, Map<ColumnName, NormalizedColumnType>>();
      for (const raw of rowArray(colsRes)) {
        const m = asRecord(raw);
        const schema = readStr(m, 'schema_name');
        const tableName = readStr(m, 'table_name');
        const colNameStr = readStr(m, 'column_name');
        const dataType = readStr(m, 'data_type') ?? '';
        const columnType = readStr(m, 'column_type') ?? dataType;
        const extra = (readStr(m, 'extra') ?? '').toUpperCase();
        if (schema === null || tableName === null || colNameStr === null) continue;

        const id = makeTableId(schema, tableName);
        const colName = asColumnName(colNameStr);
        const pkOrdinal = pkOrdinalByTable.get(id)?.get(colName) ?? 0;
        const isPrimaryKey = pkOrdinal > 0;
        const nullable = readStr(m, 'is_nullable') === 'YES' && !isPrimaryKey;
        const isGenerated = extra.includes('GENERATED');
        const normalizedType = normalizeMysqlType(columnType, dataType);
        const rawMaxLen = readNum(m, 'max_length');
        const maxLength =
          normalizedType === 'string' && rawMaxLen !== null && rawMaxLen > 0 ? rawMaxLen : null;

        nullableByTable.get(id)?.set(colName, nullable);
        columnsByTable.get(id)?.push({
          name: colName,
          rawType: columnType,
          normalizedType,
          nullable,
          isPrimaryKey,
          primaryKeyOrdinal: pkOrdinal,
          isUnique: isPrimaryKey || (singleUniqueByTable.get(id)?.has(colName) ?? false),
          isGenerated,
          maxLength,
          defaultExpr: readStr(m, 'default_expr'),
        });

        let colTypes = nextKnownColumns.get(id);
        if (colTypes === undefined) {
          colTypes = new Map();
          nextKnownColumns.set(id, colTypes);
        }
        colTypes.set(colName, normalizedType);
      }

      // Group multi-column foreign keys by (fromTable, constraintName).
      interface FkAccum {
        readonly constraintName: string;
        readonly fromTable: TableId;
        readonly toTable: TableId;
        readonly pairs: { seq: number; fromCol: string; toCol: string }[];
      }
      const fkMap = new Map<string, FkAccum>();
      for (const raw of rowArray(fksRes)) {
        const m = asRecord(raw);
        const constraintName = readStr(m, 'constraint_name');
        const fromSchema = readStr(m, 'from_schema');
        const fromTableName = readStr(m, 'from_table');
        const fromCol = readStr(m, 'from_column');
        const toSchema = readStr(m, 'to_schema');
        const toTableName = readStr(m, 'to_table');
        const toCol = readStr(m, 'to_column');
        const seq = readNum(m, 'ordinal_position') ?? 0;
        if (
          constraintName === null ||
          fromSchema === null ||
          fromTableName === null ||
          fromCol === null ||
          toSchema === null ||
          toTableName === null ||
          toCol === null
        ) {
          continue;
        }
        const fromTable = makeTableId(fromSchema, fromTableName);
        const toTable = makeTableId(toSchema, toTableName);
        const key = `${fromTable}\u0000${constraintName}`;
        let accum = fkMap.get(key);
        if (accum === undefined) {
          accum = { constraintName, fromTable, toTable, pairs: [] };
          fkMap.set(key, accum);
        }
        accum.pairs.push({ seq, fromCol, toCol });
      }

      for (const accum of fkMap.values()) {
        const sortedPairs = accum.pairs.toSorted((a, b) => a.seq - b.seq);
        const fromColumns = sortedPairs.map((p) => asColumnName(p.fromCol));
        const toColumns = sortedPairs.map((p) => asColumnName(p.toCol));
        if (fromColumns.length === 0) continue;
        const nullMap = nullableByTable.get(accum.fromTable);
        const anyColumnNullable = fromColumns.some((col) => nullMap?.get(col) ?? false);
        const allColumnsNullable = fromColumns.every((col) => nullMap?.get(col) ?? false);

        fksByTable.get(accum.fromTable)?.push({
          id: asEdgeId(`fk:${accum.fromTable}:${accum.constraintName}`),
          fromTable: accum.fromTable,
          toTable: accum.toTable,
          fromColumns,
          toColumns,
          anyColumnNullable,
          allColumnsNullable,
          // InnoDB enforces MATCH SIMPLE semantics by default.
          matchType: 'SIMPLE',
          deferrable: false,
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
        dialect: 'mysql',
        capabilities: this.capabilities,
        tables,
      });
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to introspect MySQL schema: ${formatError(error, this.connectionUrl)}`,
      });
    } finally {
      conn?.release();
    }
  }

  async sampleColumnValues(
    table: TableId,
    columns: readonly ColumnName[],
    limit: number,
    signal: AbortSignalLike,
  ): Promise<Result<ReadonlyMap<ColumnName, readonly CellValue[]>, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'MySQL sampling cancelled' });
    }
    const allowed = this.knownColumnsByTable.get(table);
    if (allowed === undefined) {
      return err({
        code: 'INTROSPECTION',
        message: `Unknown MySQL table "${table}" requested for sampling`,
      });
    }
    const safeCols = columns.filter((c) => allowed.has(c));
    if (safeCols.length === 0) return ok(new Map());

    const clampedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 20;
    let conn: PoolConnection | null = null;
    try {
      conn = await this.getPool().getConnection();
      await conn.query('SET SESSION TRANSACTION READ ONLY');
      await setMysqlExecutionTimeout(conn, 30_000);
      const colList = safeCols.map(quoteMysqlIdentifier).join(', ');
      const [rows] = await conn.query(`SELECT ${colList} FROM ${quoteMysqlTable(table)} LIMIT ?`, [
        clampedLimit,
      ]);
      const samples = new Map<ColumnName, CellValue[]>();
      for (const col of safeCols) samples.set(col, []);
      for (const raw of rowArray(rows)) {
        const map = asRecord(raw);
        for (const col of safeCols) {
          const isJson = allowed.get(col) === 'json';
          samples.get(col)?.push(mysqlValueToCell(map.get(col), isJson));
        }
      }
      return ok(samples);
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to sample table "${table}": ${formatError(error, this.connectionUrl)}`,
      });
    } finally {
      conn?.release();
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
