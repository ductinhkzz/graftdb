import { Pool, type PoolClient } from 'pg';
import Cursor from 'pg-cursor';
import {
  asColumnName,
  err,
  makeTableId,
  ok,
  type BoundedChildQuery,
  type CellValue,
  type ColumnName,
  type DialectCapabilities,
  type GraftError,
  type NormalizedColumnType,
  type Result,
  type RowRecord,
  type SeedKeyQuery,
  type TableId,
  type TupleKeyLookupQuery,
} from '@ghost-alpha/graftdb-contracts';
import {
  encodeTupleKey,
  type AbortSignalLike,
  type ReadSnapshotSession,
  type SourceDialectAdapter,
} from '@ghost-alpha/graftdb-core';
import { compilePgFilter } from './pg-filter-compiler.js';
import {
  PG_CAPABILITIES,
  PostgresSchemaIntrospector,
  pgValueToCell,
  type PgEnumTypeMeta,
} from './pg-introspector.js';
import { quotePgIdentifier, quotePgTable, redactPgUrl } from './pg-quote.js';
import { PG_DETERMINISTIC_TYPES } from './pg-types.js';

export interface SerialColumnRef {
  readonly table: TableId;
  readonly column: ColumnName;
}

interface TableSchemaCache {
  readonly allowed: ReadonlySet<ColumnName>;
  readonly colTypes: ReadonlyMap<ColumnName, NormalizedColumnType>;
  readonly rawTypes: ReadonlyMap<ColumnName, string>;
  readonly primaryKey: readonly ColumnName[];
}

function toPgParam(value: CellValue): unknown {
  if (value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'object') {
    if ('pgArray' in value) return value.pgArray;
    return JSON.stringify(value.json);
  }
  return value;
}

function mapPgRow(
  raw: unknown,
  columns: readonly ColumnName[],
  colTypes: ReadonlyMap<ColumnName, NormalizedColumnType>,
): RowRecord {
  const out: Record<string, CellValue> = {};
  if (typeof raw !== 'object' || raw === null) {
    for (const col of columns) out[col] = null;
    return out;
  }
  const map = new Map<string, unknown>(Object.entries(raw));
  for (const col of columns) {
    const isJson = colTypes.get(col) === 'json';
    out[col] = pgValueToCell(map.get(col), isJson);
  }
  return out;
}

function readCursorBatch(cursor: Cursor, batchSize: number): Promise<readonly unknown[]> {
  return new Promise<readonly unknown[]>((resolve, reject) => {
    cursor.read(batchSize, (error, rows) => {
      if (error !== undefined && error !== null) {
        reject(error);
        return;
      }
      resolve(rows);
    });
  });
}

function closeCursor(cursor: Cursor): Promise<void> {
  return new Promise<void>((resolve) => {
    cursor.close(() => resolve());
  });
}

function formatError(error: unknown, url: string): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.replaceAll(url, redactPgUrl(url));
}

function buildPgTupleMatchClause(
  columns: readonly ColumnName[],
  rawTypes: ReadonlyMap<ColumnName, string>,
  tuples: readonly (readonly CellValue[])[],
  startParamIndex = 1,
): { readonly sql: string; readonly params: readonly unknown[]; readonly nextParamIndex: number } {
  const params: unknown[] = [];
  let idx = startParamIndex;

  if (columns.length === 1 && columns[0] !== undefined) {
    const col = columns[0];
    const pgType = rawTypes.get(col)?.trim() || 'text';
    const arr = tuples.map((t) => toPgParam(t[0] ?? null));
    params.push(arr);
    const sql = `${quotePgIdentifier(col)} = ANY($${idx}::${pgType}[])`;
    return { sql, params, nextParamIndex: idx + 1 };
  }

  // Composite key matching via typed VALUES rows for exact multi-column indexing.
  const colExpr = `(${columns.map(quotePgIdentifier).join(', ')})`;
  const rowsSql = tuples.map((tuple) => {
    const cells = columns.map((col, colIdx) => {
      const pgType = rawTypes.get(col)?.trim() || 'text';
      params.push(toPgParam(tuple[colIdx] ?? null));
      const p = `$${idx}::${pgType}`;
      idx += 1;
      return p;
    });
    return `(${cells.join(', ')})`;
  });
  return { sql: `${colExpr} IN (VALUES ${rowsSql.join(', ')})`, params, nextParamIndex: idx };
}

/**
 * Pinned PostgreSQL read-only snapshot session (`REPEATABLE READ READ ONLY`).
 * Streams seed queries through server-side portals via `pg-cursor`.
 */
class PostgresReadSnapshotSession implements ReadSnapshotSession {
  readonly capabilities: DialectCapabilities = PG_CAPABILITIES;
  private closed = false;

  constructor(
    private readonly client: PoolClient,
    private readonly cacheByTable: ReadonlyMap<TableId, TableSchemaCache>,
    private readonly connectionUrl: string,
  ) {}

  private validate(
    table: TableId,
    cols: readonly ColumnName[],
  ): Result<TableSchemaCache, GraftError> {
    const entry = this.cacheByTable.get(table);
    if (entry === undefined) {
      return err({ code: 'INTROSPECTION', message: `Unknown PostgreSQL table "${table}"` });
    }
    for (const col of cols) {
      if (!entry.allowed.has(col)) {
        return err({
          code: 'FILTER_INVALID',
          message: `Unknown column "${col}" on table "${table}"`,
          table,
          column: col,
        });
      }
    }
    return ok(entry);
  }

  async *querySeedKeys(
    req: SeedKeyQuery,
    signal: AbortSignalLike,
  ): AsyncIterable<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      yield err({ code: 'CANCELLED', message: 'PostgreSQL seed query cancelled' });
      return;
    }
    const check = this.validate(req.table, req.columns);
    if (!check.ok) {
      yield err(check.error);
      return;
    }

    const params: unknown[] = [];
    let paramIdx = 1;
    let whereSql = '';

    if (req.where !== undefined) {
      const compiled = compilePgFilter(req.where, req.table, check.value.allowed, paramIdx);
      if (!compiled.ok) {
        yield err(compiled.error);
        return;
      }
      whereSql = ` WHERE ${compiled.value.sql}`;
      params.push(...compiled.value.params);
      paramIdx = compiled.value.nextParamIndex;
    }

    let orderBySql = '';
    if (req.orderBy !== undefined && req.orderBy.length > 0) {
      const parts: string[] = [];
      for (const item of req.orderBy) {
        if (!check.value.allowed.has(item.column)) {
          yield err({
            code: 'FILTER_INVALID',
            message: `Unknown orderBy column "${item.column}" on table "${req.table}"`,
            table: req.table,
            column: item.column,
          });
          return;
        }
        parts.push(
          `${quotePgIdentifier(item.column)} ${item.direction === 'asc' ? 'ASC' : 'DESC'}`,
        );
      }
      orderBySql = ` ORDER BY ${parts.join(', ')}`;
    } else if (check.value.primaryKey.length > 0) {
      orderBySql = ` ORDER BY ${check.value.primaryKey.map(quotePgIdentifier).join(', ')}`;
    }

    let limitSql = '';
    if (req.mode === 'sample' && req.limit !== undefined) {
      limitSql = ` LIMIT $${paramIdx}`;
      params.push(req.limit);
    }

    const selectCols = req.columns.map(quotePgIdentifier).join(', ');
    const sql = `SELECT ${selectCols} FROM ${quotePgTable(req.table)}${whereSql}${orderBySql}${limitSql}`;
    const cursor = this.client.query(new Cursor(sql, [...params]));

    try {
      const colTypes = check.value.colTypes;
      let done = false;
      // Iterative async iterator avoids both `await` in loops and recursive generator frame growth.
      const batchIterable: AsyncIterable<Result<readonly RowRecord[], GraftError>> = {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<Result<readonly RowRecord[], GraftError>>> {
              if (done) {
                return Promise.resolve({ done: true, value: undefined });
              }
              if (signal.aborted) {
                done = true;
                return Promise.resolve({
                  done: false,
                  value: err({ code: 'CANCELLED', message: 'PostgreSQL seed query cancelled' }),
                });
              }
              return readCursorBatch(cursor, req.batchSize).then((batch) => {
                if (batch.length === 0) {
                  done = true;
                  return { done: true, value: undefined };
                }
                if (batch.length < req.batchSize) {
                  done = true;
                }
                return {
                  done: false,
                  value: ok(batch.map((raw) => mapPgRow(raw, req.columns, colTypes))),
                };
              });
            },
          };
        },
      };
      yield* batchIterable;
    } catch (error) {
      yield err({
        code: 'INTROSPECTION',
        message: `Failed to query PostgreSQL seed keys for "${req.table}": ${formatError(error, this.connectionUrl)}`,
      });
    } finally {
      await closeCursor(cursor);
    }
  }

  async lookupKeysByTuples(
    req: TupleKeyLookupQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'PostgreSQL tuple lookup cancelled' });
    }
    if (req.tuples.length === 0) return ok([]);

    const check = this.validate(req.table, [...req.matchColumns, ...req.selectColumns]);
    if (!check.ok) return err(check.error);

    try {
      const clause = buildPgTupleMatchClause(req.matchColumns, check.value.rawTypes, req.tuples, 1);
      const selectCols = req.selectColumns.map(quotePgIdentifier).join(', ');
      const sql = `SELECT ${selectCols} FROM ${quotePgTable(req.table)} WHERE ${clause.sql}`;
      const res = await this.client.query(sql, [...clause.params]);
      return ok(res.rows.map((raw) => mapPgRow(raw, req.selectColumns, check.value.colTypes)));
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to lookup PostgreSQL parent keys on "${req.table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async fetchBoundedChildren(
    req: BoundedChildQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'PostgreSQL child expansion cancelled' });
    }
    if (req.parentTuples.length === 0 || req.childLimit <= 0) return ok([]);

    const check = this.validate(req.table, [
      ...req.fkColumns,
      ...req.selectColumns,
      ...req.orderByColumns,
    ]);
    if (!check.ok) return err(check.error);

    try {
      const clause = buildPgTupleMatchClause(
        req.fkColumns,
        check.value.rawTypes,
        req.parentTuples,
        1,
      );
      const selectCols = req.selectColumns.map(quotePgIdentifier).join(', ');
      const partitionCols = req.fkColumns.map(quotePgIdentifier).join(', ');
      const orderCols =
        req.orderByColumns.length > 0
          ? req.orderByColumns.map(quotePgIdentifier).join(', ')
          : partitionCols;
      const limitPlaceholder = `$${clause.nextParamIndex}`;
      const sql = `SELECT ${selectCols} FROM (SELECT ${selectCols}, ROW_NUMBER() OVER (PARTITION BY ${partitionCols} ORDER BY ${orderCols}) AS __graft_rn FROM ${quotePgTable(req.table)} WHERE ${clause.sql}) sub WHERE __graft_rn <= ${limitPlaceholder}`;
      const res = await this.client.query(sql, [...clause.params, req.childLimit]);
      return ok(res.rows.map((raw) => mapPgRow(raw, req.selectColumns, check.value.colTypes)));
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to expand PostgreSQL children on "${req.table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async *streamRowsByPrimaryKeys(
    table: TableId,
    pkColumns: readonly ColumnName[],
    pkChunks: readonly (readonly (readonly CellValue[])[])[],
    columns: readonly ColumnName[],
    signal: AbortSignalLike,
  ): AsyncIterable<Result<readonly RowRecord[], GraftError>> {
    const check = this.validate(table, [...pkColumns, ...columns]);
    if (!check.ok) {
      yield err(check.error);
      return;
    }

    const queryCols = [...new Set<ColumnName>([...columns, ...pkColumns])];
    const selectSql = queryCols.map(quotePgIdentifier).join(', ');
    const quotedTable = quotePgTable(table);
    const client = this.client;
    let chunkIdx = 0;
    const chunkIterable: AsyncIterable<Result<readonly RowRecord[], GraftError>> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<Result<readonly RowRecord[], GraftError>>> {
            while (chunkIdx < pkChunks.length) {
              if (signal.aborted) {
                chunkIdx = pkChunks.length;
                return Promise.resolve({
                  done: false,
                  value: err({ code: 'CANCELLED', message: 'PostgreSQL row streaming cancelled' }),
                });
              }
              const chunk = pkChunks[chunkIdx];
              chunkIdx += 1;
              if (chunk === undefined || chunk.length === 0) continue;

              const clause = buildPgTupleMatchClause(pkColumns, check.value.rawTypes, chunk, 1);
              const sql = `SELECT ${selectSql} FROM ${quotedTable} WHERE ${clause.sql}`;
              return client.query(sql, [...clause.params]).then((res) => {
                const rowByPk = new Map<string, RowRecord>();
                for (const raw of res.rows) {
                  const mapped = mapPgRow(raw, queryCols, check.value.colTypes);
                  const pkKey = encodeTupleKey(pkColumns.map((col) => mapped[col] ?? null));
                  const outputRow: Record<string, CellValue> = {};
                  for (const col of columns) {
                    outputRow[col] = mapped[col] ?? null;
                  }
                  rowByPk.set(pkKey, outputRow);
                }

                const ordered: RowRecord[] = [];
                for (const pkTuple of chunk) {
                  const row = rowByPk.get(encodeTupleKey(pkTuple));
                  if (row !== undefined) ordered.push(row);
                }
                return { done: false, value: ok(ordered) };
              });
            }
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };

    try {
      yield* chunkIterable;
    } catch (error) {
      yield err({
        code: 'INTROSPECTION',
        message: `Failed to stream PostgreSQL rows from "${table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.client.query('ROLLBACK');
    } finally {
      this.client.release();
    }
  }
}

/**
 * Full read-only PostgreSQL source adapter combining `pg_catalog` introspection,
 * pinned `REPEATABLE READ READ ONLY` snapshots, and serial/identity sequence discovery.
 */
export class PostgresSourceAdapter implements SourceDialectAdapter {
  readonly introspector: PostgresSchemaIntrospector;
  private snapshotPool: Pool | null = null;
  private cachedSchema: Map<TableId, TableSchemaCache> | null = null;

  constructor(
    private readonly connectionUrl: string,
    private readonly includeSchemas: readonly string[] = ['public'],
  ) {
    this.introspector = new PostgresSchemaIntrospector(connectionUrl, includeSchemas);
  }

  private getPool(): Pool {
    if (this.snapshotPool === null) {
      this.snapshotPool = new Pool({
        connectionString: this.connectionUrl,
        max: 2,
        types: PG_DETERMINISTIC_TYPES,
      });
    }
    return this.snapshotPool;
  }

  async beginReadSnapshot(
    signal: AbortSignalLike,
  ): Promise<Result<ReadSnapshotSession, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'PostgreSQL snapshot cancelled' });
    }

    if (this.cachedSchema === null) {
      const schemaRes = await this.introspector.introspect(
        { includeSchemas: this.includeSchemas },
        signal,
      );
      if (!schemaRes.ok) return err(schemaRes.error);
      const cache = new Map<TableId, TableSchemaCache>();
      for (const table of schemaRes.value.tables) {
        const colTypes = new Map<ColumnName, NormalizedColumnType>();
        const rawTypes = new Map<ColumnName, string>();
        for (const col of table.columns) {
          colTypes.set(col.name, col.normalizedType);
          rawTypes.set(col.name, col.rawType);
        }
        cache.set(table.id, {
          allowed: new Set(table.columns.map((c) => c.name)),
          colTypes,
          rawTypes,
          primaryKey: table.primaryKey,
        });
      }
      this.cachedSchema = cache;
    }

    let client: PoolClient | null = null;
    try {
      client = await this.getPool().connect();
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout = '60000'");
      return ok(new PostgresReadSnapshotSession(client, this.cachedSchema, this.connectionUrl));
    } catch (error) {
      client?.release();
      return err({
        code: 'DB_CONNECTION',
        message: `Failed to start PostgreSQL read snapshot: ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  /** Discovers serial / identity columns so Postgres exports can emit `setval()` resets. */
  async readSerialColumns(
    signal: AbortSignalLike,
  ): Promise<Result<readonly SerialColumnRef[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'Cancelled reading serial columns' });
    }
    let client: PoolClient | null = null;
    let inTx = false;
    try {
      client = await this.getPool().connect();
      await client.query('BEGIN READ ONLY');
      inTx = true;
      await client.query("SET LOCAL statement_timeout = '30000'");
      const res = await client.query(
        `SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name
         FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r'
           AND n.nspname = ANY($1::text[])
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND pg_catalog.pg_get_serial_sequence(
                 pg_catalog.format('%I.%I', n.nspname, c.relname),
                 a.attname
               ) IS NOT NULL
         ORDER BY n.nspname, c.relname, a.attname`,
        [[...this.includeSchemas]],
      );
      const refs: SerialColumnRef[] = [];
      for (const raw of res.rows) {
        if (typeof raw !== 'object' || raw === null) continue;
        const map = new Map<string, unknown>(Object.entries(raw));
        const schema = map.get('schema_name');
        const table = map.get('table_name');
        const col = map.get('column_name');
        if (typeof schema === 'string' && typeof table === 'string' && typeof col === 'string') {
          refs.push({
            table: makeTableId(schema, table),
            column: asColumnName(col),
          });
        }
      }
      return ok(refs);
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to read PostgreSQL serial columns: ${formatError(error, this.connectionUrl)}`,
      });
    } finally {
      if (client !== null) {
        try {
          if (inTx) {
            await client.query('ROLLBACK');
          }
        } finally {
          client.release();
        }
      }
    }
  }

  /** Discovers custom PostgreSQL enum types in deterministic order for DDL synthesis. */
  async readEnumTypes(
    signal: AbortSignalLike,
  ): Promise<Result<readonly PgEnumTypeMeta[], GraftError>> {
    return this.introspector.readEnumTypes(this.includeSchemas, signal);
  }

  async close(): Promise<void> {
    await this.introspector.close();
    if (this.snapshotPool !== null) {
      const pool = this.snapshotPool;
      this.snapshotPool = null;
      await pool.end();
    }
  }
}
