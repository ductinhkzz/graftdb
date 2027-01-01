import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
import {
  err,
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
import { compileMysqlFilter } from './mysql-filter-compiler.js';
import {
  MYSQL_CAPABILITIES,
  MysqlSchemaIntrospector,
  mysqlValueToCell,
  setMysqlExecutionTimeout,
} from './mysql-introspector.js';
import { quoteMysqlIdentifier, quoteMysqlTable, redactMysqlUrl } from './mysql-quote.js';

interface TableSchemaCache {
  readonly allowed: ReadonlySet<ColumnName>;
  readonly colTypes: ReadonlyMap<ColumnName, NormalizedColumnType>;
  readonly primaryKey: readonly ColumnName[];
}

function toMysqlParam(value: CellValue): unknown {
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'object') {
    if ('pgArray' in value) return JSON.stringify(value.pgArray) ?? '[]';
    return JSON.stringify(value.json) ?? 'null';
  }
  return value;
}

function rowArray(result: unknown): readonly unknown[] {
  return Array.isArray(result) ? result : [];
}

function mapMysqlRow(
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
    out[col] = mysqlValueToCell(map.get(col), isJson);
  }
  return out;
}

function formatError(error: unknown, url: string): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.replaceAll(url, redactMysqlUrl(url));
}

function buildMysqlTupleMatchClause(
  columns: readonly ColumnName[],
  tuples: readonly (readonly CellValue[])[],
): { readonly sql: string; readonly params: readonly unknown[] } {
  const params: unknown[] = [];

  if (columns.length === 1 && columns[0] !== undefined) {
    const placeholders = tuples.map((tuple) => {
      params.push(toMysqlParam(tuple[0] ?? null));
      return '?';
    });
    return {
      sql: `${quoteMysqlIdentifier(columns[0])} IN (${placeholders.join(', ')})`,
      params,
    };
  }

  const colExpr = `(${columns.map(quoteMysqlIdentifier).join(', ')})`;
  const rowsSql = tuples.map((tuple) => {
    const cells = columns.map((_col, colIdx) => {
      params.push(toMysqlParam(tuple[colIdx] ?? null));
      return '?';
    });
    return `(${cells.join(', ')})`;
  });
  return { sql: `${colExpr} IN (${rowsSql.join(', ')})`, params };
}

/**
 * Pinned MySQL 8+ read-only snapshot session (`REPEATABLE READ WITH CONSISTENT SNAPSHOT`).
 * Uses O(N) keyset pagination for single-PK default ordering and parameterized LIMIT/OFFSET otherwise.
 */
class MysqlReadSnapshotSession implements ReadSnapshotSession {
  readonly capabilities: DialectCapabilities = MYSQL_CAPABILITIES;
  private closed = false;

  constructor(
    private readonly connection: PoolConnection,
    private readonly cacheByTable: ReadonlyMap<TableId, TableSchemaCache>,
    private readonly connectionUrl: string,
  ) {}

  private validate(
    table: TableId,
    cols: readonly ColumnName[],
  ): Result<TableSchemaCache, GraftError> {
    const entry = this.cacheByTable.get(table);
    if (entry === undefined) {
      return err({ code: 'INTROSPECTION', message: `Unknown MySQL table "${table}"` });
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
      yield err({ code: 'CANCELLED', message: 'MySQL seed query cancelled' });
      return;
    }
    const check = this.validate(req.table, req.columns);
    if (!check.ok) {
      yield err(check.error);
      return;
    }

    const baseParams: unknown[] = [];
    const baseWhereParts: string[] = [];

    if (req.where !== undefined) {
      const compiled = compileMysqlFilter(req.where, req.table, check.value.allowed);
      if (!compiled.ok) {
        yield err(compiled.error);
        return;
      }
      baseWhereParts.push(`(${compiled.value.sql})`);
      baseParams.push(...compiled.value.params);
    }

    let orderBySql = '';
    const hasCustomOrder = req.orderBy !== undefined && req.orderBy.length > 0;
    if (hasCustomOrder && req.orderBy !== undefined) {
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
          `${quoteMysqlIdentifier(item.column)} ${item.direction === 'asc' ? 'ASC' : 'DESC'}`,
        );
      }
      orderBySql = ` ORDER BY ${parts.join(', ')}`;
    } else if (check.value.primaryKey.length > 0) {
      orderBySql = ` ORDER BY ${check.value.primaryKey.map(quoteMysqlIdentifier).join(', ')}`;
    }

    const pkCols = check.value.primaryKey;
    const useKeyset =
      !hasCustomOrder && pkCols.length > 0 && pkCols.every((col) => req.columns.includes(col));

    const selectCols = req.columns.map(quoteMysqlIdentifier).join(', ');
    const quotedTable = quoteMysqlTable(req.table);
    const colTypes = check.value.colTypes;
    const conn = this.connection;
    const maxTotal = req.mode === 'sample' && req.limit !== undefined ? req.limit : null;

    let emitted = 0;
    let offset = 0;
    let lastPkTuple: readonly CellValue[] | undefined = undefined;
    let done = false;

    const batchIterable: AsyncIterable<Result<readonly RowRecord[], GraftError>> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<Result<readonly RowRecord[], GraftError>>> {
            if (done) return Promise.resolve({ done: true, value: undefined });
            if (signal.aborted) {
              done = true;
              return Promise.resolve({
                done: false,
                value: err({ code: 'CANCELLED', message: 'MySQL seed query cancelled' }),
              });
            }
            const remaining =
              maxTotal === null ? req.batchSize : Math.min(req.batchSize, maxTotal - emitted);
            if (remaining <= 0) {
              done = true;
              return Promise.resolve({ done: true, value: undefined });
            }

            const whereParts = [...baseWhereParts];
            const params = [...baseParams];
            const canKeysetNext =
              useKeyset &&
              lastPkTuple !== undefined &&
              lastPkTuple.every((value) => value !== null);
            let pagingSql: string;
            if (useKeyset && (lastPkTuple === undefined || canKeysetNext)) {
              if (canKeysetNext && lastPkTuple !== undefined) {
                const keysetExpr =
                  pkCols.length === 1 && pkCols[0] !== undefined
                    ? `${quoteMysqlIdentifier(pkCols[0])} > ?`
                    : `(${pkCols.map(quoteMysqlIdentifier).join(', ')}) > (${pkCols.map(() => '?').join(', ')})`;
                whereParts.push(keysetExpr);
                for (const pkVal of lastPkTuple) {
                  params.push(toMysqlParam(pkVal));
                }
              }
              pagingSql = ' LIMIT ?';
              params.push(remaining);
            } else {
              pagingSql = ' LIMIT ? OFFSET ?';
              params.push(remaining, offset);
            }

            const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';
            const sql = `SELECT ${selectCols} FROM ${quotedTable}${whereSql}${orderBySql}${pagingSql}`;

            return conn.query(sql, params).then(([rawRows]) => {
              const rows = rowArray(rawRows);
              if (rows.length === 0) {
                done = true;
                return { done: true, value: undefined };
              }
              const mapped = rows.map((raw) => mapMysqlRow(raw, req.columns, colTypes));
              emitted += mapped.length;
              offset += mapped.length;
              if (useKeyset) {
                const lastRow = mapped[mapped.length - 1];
                lastPkTuple =
                  lastRow !== undefined ? pkCols.map((col) => lastRow[col] ?? null) : undefined;
              }
              if (mapped.length < remaining || (maxTotal !== null && emitted >= maxTotal)) {
                done = true;
              }
              return { done: false, value: ok(mapped) };
            });
          },
        };
      },
    };

    try {
      yield* batchIterable;
    } catch (error) {
      yield err({
        code: 'INTROSPECTION',
        message: `Failed to query MySQL seed keys for "${req.table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async lookupKeysByTuples(
    req: TupleKeyLookupQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'MySQL tuple lookup cancelled' });
    }
    if (req.tuples.length === 0) return ok([]);

    const check = this.validate(req.table, [...req.matchColumns, ...req.selectColumns]);
    if (!check.ok) return err(check.error);

    try {
      const clause = buildMysqlTupleMatchClause(req.matchColumns, req.tuples);
      const selectCols = req.selectColumns.map(quoteMysqlIdentifier).join(', ');
      const sql = `SELECT ${selectCols} FROM ${quoteMysqlTable(req.table)} WHERE ${clause.sql}`;
      const [rows] = await this.connection.query(sql, [...clause.params]);
      return ok(
        rowArray(rows).map((raw) => mapMysqlRow(raw, req.selectColumns, check.value.colTypes)),
      );
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to lookup MySQL parent keys on "${req.table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async fetchBoundedChildren(
    req: BoundedChildQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'MySQL child expansion cancelled' });
    }
    if (req.parentTuples.length === 0 || req.childLimit <= 0) return ok([]);

    const check = this.validate(req.table, [
      ...req.fkColumns,
      ...req.selectColumns,
      ...req.orderByColumns,
    ]);
    if (!check.ok) return err(check.error);

    try {
      const clause = buildMysqlTupleMatchClause(req.fkColumns, req.parentTuples);
      const selectCols = req.selectColumns.map(quoteMysqlIdentifier).join(', ');
      const partitionCols = req.fkColumns.map(quoteMysqlIdentifier).join(', ');
      const orderCols =
        req.orderByColumns.length > 0
          ? req.orderByColumns.map(quoteMysqlIdentifier).join(', ')
          : partitionCols;
      const sql = `SELECT ${selectCols} FROM (SELECT ${selectCols}, ROW_NUMBER() OVER (PARTITION BY ${partitionCols} ORDER BY ${orderCols}) AS __graft_rn FROM ${quoteMysqlTable(req.table)} WHERE ${clause.sql}) sub WHERE __graft_rn <= ?`;
      const [rows] = await this.connection.query(sql, [...clause.params, req.childLimit]);
      return ok(
        rowArray(rows).map((raw) => mapMysqlRow(raw, req.selectColumns, check.value.colTypes)),
      );
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to expand MySQL children on "${req.table}": ${formatError(error, this.connectionUrl)}`,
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
    const selectSql = queryCols.map(quoteMysqlIdentifier).join(', ');
    const quotedTable = quoteMysqlTable(table);
    const conn = this.connection;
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
                  value: err({ code: 'CANCELLED', message: 'MySQL row streaming cancelled' }),
                });
              }
              const chunk = pkChunks[chunkIdx];
              chunkIdx += 1;
              if (chunk === undefined || chunk.length === 0) continue;

              const clause = buildMysqlTupleMatchClause(pkColumns, chunk);
              const sql = `SELECT ${selectSql} FROM ${quotedTable} WHERE ${clause.sql}`;
              return conn.query(sql, [...clause.params]).then(([rawRows]) => {
                const rowByPk = new Map<string, RowRecord>();
                for (const raw of rowArray(rawRows)) {
                  const mapped = mapMysqlRow(raw, queryCols, check.value.colTypes);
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
        message: `Failed to stream MySQL rows from "${table}": ${formatError(error, this.connectionUrl)}`,
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.connection.query('ROLLBACK');
    } finally {
      this.connection.release();
    }
  }
}

/**
 * Full read-only MySQL 8+ / MariaDB source adapter combining `information_schema`
 * introspection and pinned `REPEATABLE READ WITH CONSISTENT SNAPSHOT` sessions.
 */
export class MysqlSourceAdapter implements SourceDialectAdapter {
  readonly introspector: MysqlSchemaIntrospector;
  private snapshotPool: Pool | null = null;
  private cachedSchema: Map<TableId, TableSchemaCache> | null = null;

  constructor(
    private readonly connectionUrl: string,
    private readonly includeSchemas?: readonly string[],
  ) {
    this.introspector = new MysqlSchemaIntrospector(connectionUrl, includeSchemas);
  }

  private getPool(): Pool {
    if (this.snapshotPool === null) {
      this.snapshotPool = createPool({
        uri: this.connectionUrl,
        connectionLimit: 2,
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: false,
        multipleStatements: false,
      });
    }
    return this.snapshotPool;
  }

  async beginReadSnapshot(
    signal: AbortSignalLike,
  ): Promise<Result<ReadSnapshotSession, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'MySQL snapshot cancelled' });
    }

    if (this.cachedSchema === null) {
      const introspectOpts =
        this.includeSchemas !== undefined && this.includeSchemas.length > 0
          ? { includeSchemas: this.includeSchemas }
          : {};
      const schemaRes = await this.introspector.introspect(introspectOpts, signal);
      if (!schemaRes.ok) return err(schemaRes.error);
      const cache = new Map<TableId, TableSchemaCache>();
      for (const table of schemaRes.value.tables) {
        const colTypes = new Map<ColumnName, NormalizedColumnType>();
        for (const col of table.columns) {
          colTypes.set(col.name, col.normalizedType);
        }
        cache.set(table.id, {
          allowed: new Set(table.columns.map((c) => c.name)),
          colTypes,
          primaryKey: table.primaryKey,
        });
      }
      this.cachedSchema = cache;
    }

    let connection: PoolConnection | null = null;
    try {
      connection = await this.getPool().getConnection();
      await connection.query('SET SESSION TRANSACTION READ ONLY');
      await setMysqlExecutionTimeout(connection, 60_000);
      await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
      return ok(new MysqlReadSnapshotSession(connection, this.cachedSchema, this.connectionUrl));
    } catch (error) {
      connection?.release();
      return err({
        code: 'DB_CONNECTION',
        message: `Failed to start MySQL read snapshot: ${formatError(error, this.connectionUrl)}`,
      });
    }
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
