import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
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
import { loadNodeSqlite } from './load-sqlite.js';
import { compileSqliteFilter } from './sqlite-filter-compiler.js';
import {
  SQLITE_CAPABILITIES,
  SqliteSchemaIntrospector,
  quoteSqliteIdentifier,
} from './sqlite-introspector.js';

const SQLITE_SCHEMA = 'main';

function stripSchemaPrefix(tableId: TableId): string {
  const prefix = `${SQLITE_SCHEMA}.`;
  return tableId.startsWith(prefix) ? tableId.slice(prefix.length) : tableId;
}

function toSqliteParam(value: CellValue): SQLInputValue {
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if ('pgArray' in value) return JSON.stringify(value.pgArray);
  return JSON.stringify(value.json);
}

function toCellValue(raw: unknown): CellValue {
  if (raw === null || raw === undefined) return null;
  if (
    typeof raw === 'string' ||
    typeof raw === 'number' ||
    typeof raw === 'bigint' ||
    typeof raw === 'boolean' ||
    raw instanceof Uint8Array
  ) {
    return raw;
  }
  return String(raw);
}

function mapRawRow(raw: unknown, columns: readonly ColumnName[]): RowRecord {
  const out: Record<string, CellValue> = {};
  if (typeof raw !== 'object' || raw === null) {
    for (const col of columns) out[col] = null;
    return out;
  }
  const entries = new Map<string, unknown>(Object.entries(raw));
  for (const col of columns) {
    out[col] = toCellValue(entries.get(col));
  }
  return out;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildTupleInClause(
  columns: readonly ColumnName[],
  tuples: readonly (readonly CellValue[])[],
): { readonly sql: string; readonly params: readonly SQLInputValue[] } {
  const params: SQLInputValue[] = [];
  if (columns.length === 1 && columns[0] !== undefined) {
    const placeholders = tuples.map((tuple) => {
      params.push(toSqliteParam(tuple[0] ?? null));
      return '?';
    });
    return {
      sql: `${quoteSqliteIdentifier(columns[0])} IN (${placeholders.join(', ')})`,
      params,
    };
  }

  const colExpr = `(${columns.map(quoteSqliteIdentifier).join(', ')})`;
  const rowPlaceholders = tuples.map((tuple) => {
    const inner = columns.map((_col, idx) => {
      params.push(toSqliteParam(tuple[idx] ?? null));
      return '?';
    });
    return `(${inner.join(', ')})`;
  });
  return {
    sql: `${colExpr} IN (VALUES ${rowPlaceholders.join(', ')})`,
    params,
  };
}

/**
 * Pinned read-only SQLite snapshot session shared across Stage 1 and Stage 2.
 * Executes inside an explicit `BEGIN` read transaction rolled back on `close()`.
 */
class SqliteReadSnapshotSession implements ReadSnapshotSession {
  readonly capabilities: DialectCapabilities = SQLITE_CAPABILITIES;
  private closed = false;
  private inTransaction = true;

  constructor(
    private readonly db: DatabaseSync,
    private readonly columnsByTable: ReadonlyMap<TableId, ReadonlySet<ColumnName>>,
    private readonly primaryKeyByTable: ReadonlyMap<TableId, readonly ColumnName[]>,
  ) {}

  private validateTableAndColumns(
    table: TableId,
    requestedColumns: readonly ColumnName[],
  ): Result<{ readonly tableName: string; readonly allowed: ReadonlySet<ColumnName> }, GraftError> {
    const allowed = this.columnsByTable.get(table);
    if (allowed === undefined) {
      return err({ code: 'INTROSPECTION', message: `Unknown SQLite table "${table}"` });
    }
    for (const col of requestedColumns) {
      if (!allowed.has(col)) {
        return err({
          code: 'FILTER_INVALID',
          message: `Unknown column "${col}" on table "${table}"`,
          table,
          column: col,
        });
      }
    }
    return ok({ tableName: stripSchemaPrefix(table), allowed });
  }

  async *querySeedKeys(
    req: SeedKeyQuery,
    signal: AbortSignalLike,
  ): AsyncIterable<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      yield err({ code: 'CANCELLED', message: 'Seed query cancelled' });
      return;
    }

    const check = this.validateTableAndColumns(req.table, req.columns);
    if (!check.ok) {
      yield err(check.error);
      return;
    }

    const params: SQLInputValue[] = [];
    let whereSql = '';
    if (req.where !== undefined) {
      const compiled = compileSqliteFilter(req.where, req.table, check.value.allowed);
      if (!compiled.ok) {
        yield err(compiled.error);
        return;
      }
      whereSql = ` WHERE ${compiled.value.sql}`;
      params.push(...compiled.value.params);
    }

    let orderBySql = '';
    const hasCustomOrder = req.orderBy !== undefined && req.orderBy.length > 0;
    const pkCols = this.primaryKeyByTable.get(req.table) ?? [];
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
        const dir = item.direction === 'asc' ? 'ASC' : 'DESC';
        parts.push(`${quoteSqliteIdentifier(item.column)} ${dir}`);
      }
      orderBySql = ` ORDER BY ${parts.join(', ')}`;
    } else if (pkCols.length > 0) {
      orderBySql = ` ORDER BY ${pkCols.map(quoteSqliteIdentifier).join(', ')}`;
    }

    const useKeyset =
      !hasCustomOrder && pkCols.length > 0 && pkCols.every((col) => req.columns.includes(col));
    const selectCols = req.columns.map(quoteSqliteIdentifier).join(', ');
    const quotedTable = quoteSqliteIdentifier(check.value.tableName);
    const maxTotal =
      req.mode === 'sample' ? (req.limit ?? req.batchSize) : Number.POSITIVE_INFINITY;
    let emitted = 0;
    let offset = 0;
    let lastPkTuple: readonly CellValue[] | undefined = undefined;

    try {
      while (emitted < maxTotal) {
        if (signal.aborted) {
          yield err({ code: 'CANCELLED', message: 'Seed query cancelled' });
          return;
        }
        const chunkLimit = Math.min(req.batchSize, maxTotal - emitted);
        const pageParams: SQLInputValue[] = [...params];
        let pagingWhere = whereSql;
        let pagingClause: string;

        const canKeysetNext =
          useKeyset && lastPkTuple !== undefined && lastPkTuple.every((value) => value !== null);
        if (useKeyset && (lastPkTuple === undefined || canKeysetNext)) {
          if (canKeysetNext && lastPkTuple !== undefined) {
            const keysetExpr =
              pkCols.length === 1 && pkCols[0] !== undefined
                ? `${quoteSqliteIdentifier(pkCols[0])} > ?`
                : `(${pkCols.map(quoteSqliteIdentifier).join(', ')}) > (${pkCols.map(() => '?').join(', ')})`;
            pagingWhere =
              pagingWhere.length > 0 ? `${pagingWhere} AND ${keysetExpr}` : ` WHERE ${keysetExpr}`;
            for (const pkVal of lastPkTuple) {
              pageParams.push(toSqliteParam(pkVal));
            }
          }
          pagingClause = ' LIMIT ?';
          pageParams.push(chunkLimit);
        } else {
          pagingClause = ' LIMIT ? OFFSET ?';
          pageParams.push(chunkLimit, offset);
        }

        const sql = `SELECT ${selectCols} FROM ${quotedTable}${pagingWhere}${orderBySql}${pagingClause}`;
        const rows = this.db.prepare(sql).all(...pageParams);
        if (rows.length === 0) break;

        const mapped = rows.map((raw) => mapRawRow(raw, req.columns));
        yield ok(mapped);
        emitted += mapped.length;
        offset += mapped.length;
        if (useKeyset) {
          const lastRow = mapped[mapped.length - 1];
          lastPkTuple =
            lastRow !== undefined ? pkCols.map((col) => lastRow[col] ?? null) : undefined;
        }
        if (rows.length < chunkLimit) break;
      }
    } catch (error) {
      yield err({
        code: 'INTROSPECTION',
        message: `Failed to query seed keys for "${req.table}": ${formatError(error)}`,
      });
    }
  }

  async lookupKeysByTuples(
    req: TupleKeyLookupQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'Tuple lookup cancelled' });
    }
    if (req.tuples.length === 0) {
      return ok([]);
    }

    const check = this.validateTableAndColumns(req.table, [
      ...req.matchColumns,
      ...req.selectColumns,
    ]);
    if (!check.ok) return err(check.error);

    try {
      const clause = buildTupleInClause(req.matchColumns, req.tuples);
      const selectCols = req.selectColumns.map(quoteSqliteIdentifier).join(', ');
      const sql = `SELECT ${selectCols} FROM ${quoteSqliteIdentifier(check.value.tableName)} WHERE ${clause.sql}`;
      const rows = this.db.prepare(sql).all(...clause.params);
      return ok(rows.map((raw) => mapRawRow(raw, req.selectColumns)));
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to lookup parent keys on "${req.table}": ${formatError(error)}`,
      });
    }
  }

  async fetchBoundedChildren(
    req: BoundedChildQuery,
    signal: AbortSignalLike,
  ): Promise<Result<readonly RowRecord[], GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'Child expansion cancelled' });
    }
    if (req.parentTuples.length === 0 || req.childLimit <= 0) {
      return ok([]);
    }

    const check = this.validateTableAndColumns(req.table, [
      ...req.fkColumns,
      ...req.selectColumns,
      ...req.orderByColumns,
    ]);
    if (!check.ok) return err(check.error);

    try {
      const clause = buildTupleInClause(req.fkColumns, req.parentTuples);
      const selectCols = req.selectColumns.map(quoteSqliteIdentifier).join(', ');
      const partitionCols = req.fkColumns.map(quoteSqliteIdentifier).join(', ');
      const orderCols =
        req.orderByColumns.length > 0
          ? req.orderByColumns.map(quoteSqliteIdentifier).join(', ')
          : partitionCols;

      const sql = `SELECT ${selectCols} FROM (SELECT ${selectCols}, ROW_NUMBER() OVER (PARTITION BY ${partitionCols} ORDER BY ${orderCols}) AS __graft_rn FROM ${quoteSqliteIdentifier(check.value.tableName)} WHERE ${clause.sql}) WHERE __graft_rn <= ?`;
      const rows = this.db.prepare(sql).all(...clause.params, req.childLimit);
      return ok(rows.map((raw) => mapRawRow(raw, req.selectColumns)));
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to expand children on "${req.table}": ${formatError(error)}`,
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
    const check = this.validateTableAndColumns(table, [...pkColumns, ...columns]);
    if (!check.ok) {
      yield err(check.error);
      return;
    }

    // Ensure PK columns are selected so we can reorder rows to exact requested PK sequence.
    const queryCols = [...new Set<ColumnName>([...columns, ...pkColumns])];
    const selectSql = queryCols.map(quoteSqliteIdentifier).join(', ');
    const quotedTable = quoteSqliteIdentifier(check.value.tableName);

    try {
      for (const chunk of pkChunks) {
        if (signal.aborted) {
          yield err({ code: 'CANCELLED', message: 'Row streaming cancelled' });
          return;
        }
        if (chunk.length === 0) continue;

        const clause = buildTupleInClause(pkColumns, chunk);
        const sql = `SELECT ${selectSql} FROM ${quotedTable} WHERE ${clause.sql}`;
        const rawRows = this.db.prepare(sql).all(...clause.params);

        const rowByPk = new Map<string, RowRecord>();
        for (const raw of rawRows) {
          const mapped = mapRawRow(raw, queryCols);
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
        yield ok(ordered);
      }
    } catch (error) {
      yield err({
        code: 'INTROSPECTION',
        message: `Failed to stream rows from "${table}": ${formatError(error)}`,
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.inTransaction) {
        this.db.exec('ROLLBACK');
        this.inTransaction = false;
      }
    } finally {
      this.db.close();
    }
  }
}

/**
 * Full read-only SQLite source adapter combining schema introspection, DDL reading,
 * and pinned repeatable-read snapshots via Node's built-in `node:sqlite`.
 */
export class SqliteSourceAdapter implements SourceDialectAdapter {
  readonly introspector: SqliteSchemaIntrospector;
  private cachedColumnsByTable: Map<TableId, Set<ColumnName>> | null = null;
  private cachedPrimaryKeyByTable: Map<TableId, readonly ColumnName[]> | null = null;

  constructor(readonly dbPath: string) {
    this.introspector = new SqliteSchemaIntrospector(dbPath);
  }

  async beginReadSnapshot(
    signal: AbortSignalLike,
  ): Promise<Result<ReadSnapshotSession, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'SQLite snapshot cancelled' });
    }

    if (this.cachedColumnsByTable === null || this.cachedPrimaryKeyByTable === null) {
      const schemaResult = await this.introspector.introspect({}, signal);
      if (!schemaResult.ok) return err(schemaResult.error);

      const columnsByTable = new Map<TableId, Set<ColumnName>>();
      const primaryKeyByTable = new Map<TableId, readonly ColumnName[]>();
      for (const table of schemaResult.value.tables) {
        const id = makeTableId(SQLITE_SCHEMA, table.name);
        columnsByTable.set(id, new Set(table.columns.map((c) => asColumnName(c.name))));
        primaryKeyByTable.set(id, table.primaryKey);
      }
      this.cachedColumnsByTable = columnsByTable;
      this.cachedPrimaryKeyByTable = primaryKeyByTable;
    }

    let db: DatabaseSync | null = null;
    try {
      const { DatabaseSync: DatabaseSyncCtor } = await loadNodeSqlite();
      db = new DatabaseSyncCtor(this.dbPath, { readOnly: true });
      db.exec('BEGIN');
      return ok(
        new SqliteReadSnapshotSession(db, this.cachedColumnsByTable, this.cachedPrimaryKeyByTable),
      );
    } catch (error) {
      db?.close();
      return err({
        code: 'DB_CONNECTION',
        message: `Failed to open SQLite snapshot: ${formatError(error)}`,
      });
    }
  }

  /** Reads CREATE TABLE / CREATE INDEX DDL statements for standalone exports. */
  async readSourceDdl(): Promise<Result<readonly string[], GraftError>> {
    let db: DatabaseSync | null = null;
    try {
      const { DatabaseSync: DatabaseSyncCtor } = await loadNodeSqlite();
      db = new DatabaseSyncCtor(this.dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
        )
        .all();

      const statements: string[] = [];
      for (const row of rows) {
        if (typeof row !== 'object' || row === null) continue;
        const map = new Map<string, unknown>(Object.entries(row));
        const sql = map.get('sql');
        if (typeof sql === 'string' && sql.trim().length > 0) {
          statements.push(sql.trim().endsWith(';') ? sql.trim() : `${sql.trim()};`);
        }
      }
      return ok(statements);
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to read SQLite DDL: ${formatError(error)}`,
      });
    } finally {
      db?.close();
    }
  }

  async close(): Promise<void> {
    await this.introspector.close();
  }
}
