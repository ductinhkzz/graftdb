import type { DatabaseSync } from 'node:sqlite';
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
import { loadNodeSqlite } from './load-sqlite.js';

const SQLITE_SCHEMA = 'main';

export const SQLITE_CAPABILITIES: DialectCapabilities = {
  kind: 'sqlite',
  supportsDeferrableConstraints: false,
  supportsWindowFunctions: true,
  supportsSerialSequences: true,
  maxBindParameters: 999,
};

export function quoteSqliteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function asRecord(row: unknown): Record<string, unknown> | null {
  if (typeof row !== 'object' || row === null) {
    return null;
  }
  // node:sqlite returns null-prototype objects; Object.entries works cleanly without prototype assumptions.
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = value;
  }
  return out;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

function toCellValue(raw: unknown): CellValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'bigint') return raw;
  if (typeof raw === 'boolean') return raw;
  if (raw instanceof Uint8Array) return raw;
  return String(raw);
}

function parseMaxLength(rawType: string): number | null {
  const openIdx = rawType.indexOf('(');
  const closeIdx = rawType.indexOf(')');
  if (openIdx === -1 || closeIdx <= openIdx + 1) return null;
  const inner = rawType.slice(openIdx + 1, closeIdx).trim();
  if (inner.includes(',')) return null;
  const parsed = Number.parseInt(inner, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== inner) return null;
  return parsed;
}

function normalizeSqliteType(rawType: string): NormalizedColumnType {
  const upper = rawType.toUpperCase();
  if (upper.includes('BOOL')) return 'boolean';
  if (upper.includes('UUID')) return 'uuid';
  if (upper.includes('JSON')) return 'json';
  if (upper.includes('DATETIME') || upper.includes('TIMESTAMP')) return 'datetime';
  if (upper.includes('DATE')) return 'date';
  if (upper.includes('INT')) return 'integer';
  if (upper.includes('CHAR') || upper.includes('CLOB') || upper.includes('TEXT')) return 'string';
  if (upper.includes('BLOB')) return 'binary';
  if (
    upper.includes('REAL') ||
    upper.includes('FLOA') ||
    upper.includes('DOUB') ||
    upper.includes('DEC') ||
    upper.includes('NUM')
  ) {
    return 'float';
  }
  return 'unknown';
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RawFkRow {
  readonly id: number;
  readonly seq: number;
  readonly targetTableName: string;
  readonly from: string;
  /** Null when DDL omits target columns (SQLite resolves to the target table's PK columns by seq). */
  readonly to: string | null;
}

interface PartialTableDraft {
  readonly id: TableId;
  readonly name: string;
  readonly columns: readonly ColumnMeta[];
  readonly primaryKey: readonly ColumnName[];
  readonly uniqueConstraints: readonly UniqueConstraintMeta[];
  readonly nullableByName: ReadonlyMap<string, boolean>;
  readonly rawFkGroups: ReadonlyMap<number, readonly RawFkRow[]>;
}

/**
 * Strictly read-only SQLite schema introspector powered by Node's built-in `node:sqlite`.
 * Requires zero native npm dependencies (`node-gyp`).
 */
export class SqliteSchemaIntrospector implements SchemaIntrospector {
  readonly capabilities: DialectCapabilities = SQLITE_CAPABILITIES;
  private db: DatabaseSync | null = null;
  private knownColumnsByTable = new Map<TableId, Set<ColumnName>>();

  constructor(private readonly dbPath: string) {}

  private async ensureOpen(): Promise<Result<DatabaseSync, GraftError>> {
    if (this.db !== null) {
      return ok(this.db);
    }
    try {
      const { DatabaseSync: DatabaseSyncCtor } = await loadNodeSqlite();
      this.db = new DatabaseSyncCtor(this.dbPath, { readOnly: true });
      return ok(this.db);
    } catch (error) {
      return err({
        code: 'DB_CONNECTION',
        message: `Failed to open SQLite database in read-only mode: ${formatErrorMessage(error)}`,
      });
    }
  }

  async introspect(
    _options: IntrospectOptions,
    signal: AbortSignalLike,
  ): Promise<Result<RawSchemaMetadata, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'SQLite introspection cancelled' });
    }

    const dbResult = await this.ensureOpen();
    if (!dbResult.ok) return err(dbResult.error);
    const db = dbResult.value;

    try {
      const tableRows = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        )
        .all();

      // Pass 1: Introspect columns, PKs, global non-partial unique indexes, and raw FK rows.
      const drafts: PartialTableDraft[] = [];
      const primaryKeyByTableName = new Map<string, readonly ColumnName[]>();
      const nextKnownColumns = new Map<TableId, Set<ColumnName>>();

      for (const rawRow of tableRows) {
        if (signal.aborted) {
          return err({ code: 'CANCELLED', message: 'SQLite introspection cancelled' });
        }
        const record = asRecord(rawRow);
        const tableName = record !== null ? readString(record, 'name') : null;
        if (tableName === null) continue;

        const tableId = makeTableId(SQLITE_SCHEMA, tableName);
        const draft = this.introspectTableDraft(db, tableId, tableName);
        drafts.push(draft);
        primaryKeyByTableName.set(tableName, draft.primaryKey);
        nextKnownColumns.set(tableId, new Set(draft.columns.map((column) => column.name)));
      }

      // Pass 2: Resolve foreign keys with accurate SQLite PK fallback when `to` is NULL.
      const tables: TableMeta[] = [];
      for (const draft of drafts) {
        const fkResult = this.resolveTableForeignKeys(draft, primaryKeyByTableName);
        if (!fkResult.ok) {
          return err(fkResult.error);
        }
        tables.push({
          id: draft.id,
          schema: SQLITE_SCHEMA,
          name: draft.name,
          columns: draft.columns,
          primaryKey: draft.primaryKey,
          uniqueConstraints: draft.uniqueConstraints,
          foreignKeys: fkResult.value,
        });
      }

      this.knownColumnsByTable = nextKnownColumns;

      return ok({
        dialect: 'sqlite',
        capabilities: this.capabilities,
        tables,
      });
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to introspect SQLite schema: ${formatErrorMessage(error)}`,
      });
    }
  }

  private introspectTableDraft(
    db: DatabaseSync,
    tableId: TableId,
    tableName: string,
  ): PartialTableDraft {
    const quotedTable = quoteSqliteIdentifier(tableName);

    // 1. Global (non-partial, non-expression) unique constraints via index_list + index_info.
    const uniqueConstraints: UniqueConstraintMeta[] = [];
    const singleColumnUnique = new Set<string>();
    const indexListRows = db.prepare(`PRAGMA index_list(${quotedTable})`).all();

    for (const rawIdx of indexListRows) {
      const idx = asRecord(rawIdx);
      if (idx === null) continue;
      const isUnique = readNumber(idx, 'unique') === 1;
      const isPartial = readNumber(idx, 'partial') === 1;
      const idxName = readString(idx, 'name');
      // Partial unique indexes (`WHERE ...`) do not enforce global uniqueness.
      if (!isUnique || isPartial || idxName === null) continue;

      const idxInfoRows = db.prepare(`PRAGMA index_info(${quoteSqliteIdentifier(idxName)})`).all();
      const idxCols: Array<{ seqno: number; name: ColumnName }> = [];
      let hasExpressionColumn = false;

      for (const rawIdxCol of idxInfoRows) {
        const col = asRecord(rawIdxCol);
        if (col === null) continue;
        const colName = readString(col, 'name');
        if (colName === null) {
          // Expression-based index column (`lower(email)` etc.); skip the entire index
          // so multi-column indexes are never truncated into a false narrower constraint.
          hasExpressionColumn = true;
          break;
        }
        const seqno = readNumber(col, 'seqno') ?? 0;
        idxCols.push({ seqno, name: asColumnName(colName) });
      }

      if (hasExpressionColumn || idxCols.length === 0) continue;
      idxCols.sort((a, b) => a.seqno - b.seqno);
      const colNames = idxCols.map((c) => c.name);
      if (colNames.length === 1 && colNames[0] !== undefined) {
        singleColumnUnique.add(colNames[0]);
      }
      uniqueConstraints.push({ name: idxName, columns: colNames });
    }

    // 2. Columns via table_xinfo (exposes generated columns via `hidden`).
    const colRows = db.prepare(`PRAGMA table_xinfo(${quotedTable})`).all();
    const columns: ColumnMeta[] = [];
    const pkCols: Array<{ ordinal: number; name: ColumnName }> = [];
    const nullableByName = new Map<string, boolean>();

    for (const rawCol of colRows) {
      const col = asRecord(rawCol);
      if (col === null) continue;
      const name = readString(col, 'name');
      if (name === null) continue;

      const hidden = readNumber(col, 'hidden') ?? 0;
      // SQLite hidden=1 marks internal virtual-table columns; 2/3 mark generated columns.
      if (hidden === 1) continue;

      const rawType = readString(col, 'type') ?? '';
      const pkOrdinal = readNumber(col, 'pk') ?? 0;
      const isPrimaryKey = pkOrdinal > 0;
      const notNull = readNumber(col, 'notnull') === 1;
      const nullable = !notNull && !isPrimaryKey;
      const colName = asColumnName(name);

      nullableByName.set(name, nullable);
      if (isPrimaryKey) {
        pkCols.push({ ordinal: pkOrdinal, name: colName });
      }

      columns.push({
        name: colName,
        rawType,
        normalizedType: normalizeSqliteType(rawType),
        nullable,
        isPrimaryKey,
        primaryKeyOrdinal: pkOrdinal,
        isUnique: isPrimaryKey || singleColumnUnique.has(name),
        isGenerated: hidden === 2 || hidden === 3,
        maxLength: parseMaxLength(rawType),
        defaultExpr: readString(col, 'dflt_value'),
      });
    }

    pkCols.sort((a, b) => a.ordinal - b.ordinal);
    const primaryKey = pkCols.map((c) => c.name);

    // 3. Collect raw FK rows grouped by `id` and sorted by `seq` for composite FKs.
    const fkRows = db.prepare(`PRAGMA foreign_key_list(${quotedTable})`).all();
    const groupedFks = new Map<number, RawFkRow[]>();

    for (const rawFk of fkRows) {
      const fk = asRecord(rawFk);
      if (fk === null) continue;
      const id = readNumber(fk, 'id');
      const seq = readNumber(fk, 'seq') ?? 0;
      const targetTableName = readString(fk, 'table');
      const from = readString(fk, 'from');
      const to = readString(fk, 'to');
      if (id === null || targetTableName === null || from === null) continue;

      let group = groupedFks.get(id);
      if (group === undefined) {
        group = [];
        groupedFks.set(id, group);
      }
      group.push({ id, seq, targetTableName, from, to });
    }

    for (const parts of groupedFks.values()) {
      parts.sort((a, b) => a.seq - b.seq);
    }

    return {
      id: tableId,
      name: tableName,
      columns,
      primaryKey,
      uniqueConstraints,
      nullableByName,
      rawFkGroups: groupedFks,
    };
  }

  private resolveTableForeignKeys(
    draft: PartialTableDraft,
    primaryKeyByTableName: ReadonlyMap<string, readonly ColumnName[]>,
  ): Result<ForeignKeyEdge[], GraftError> {
    const foreignKeys: ForeignKeyEdge[] = [];

    for (const [id, parts] of draft.rawFkGroups.entries()) {
      const first = parts[0];
      if (first === undefined) continue;

      const toTable = makeTableId(SQLITE_SCHEMA, first.targetTableName);
      const fromColumns: ColumnName[] = [];
      const toColumns: ColumnName[] = [];

      for (const part of parts) {
        fromColumns.push(asColumnName(part.from));
        if (part.to !== null) {
          toColumns.push(asColumnName(part.to));
          continue;
        }
        // SQLite omits `to` when DDL uses shorthand `REFERENCES parent_table`.
        // Resolve strictly against the referenced table's primary key column at `seq`.
        const targetPk = primaryKeyByTableName.get(part.targetTableName);
        const resolvedCol = targetPk?.[part.seq];
        if (resolvedCol === undefined) {
          return err({
            code: 'INTROSPECTION',
            message: `Cannot resolve omitted target column for foreign key "${draft.id}.${part.from}" -> "${toTable}" (seq ${part.seq}): referenced table primary key column not found.`,
          });
        }
        toColumns.push(resolvedCol);
      }

      const anyColumnNullable = parts.some((p) => draft.nullableByName.get(p.from) ?? false);
      const allColumnsNullable = parts.every((p) => draft.nullableByName.get(p.from) ?? false);

      foreignKeys.push({
        id: asEdgeId(`fk:${draft.id}(${fromColumns.join(',')})->${toTable}:${id}`),
        fromTable: draft.id,
        toTable,
        fromColumns,
        toColumns,
        anyColumnNullable,
        allColumnsNullable,
        matchType: 'SIMPLE',
        deferrable: false,
        isVirtual: false,
      });
    }

    return ok(foreignKeys);
  }

  async sampleColumnValues(
    table: TableId,
    columns: readonly ColumnName[],
    limit: number,
    signal: AbortSignalLike,
  ): Promise<Result<ReadonlyMap<ColumnName, readonly CellValue[]>, GraftError>> {
    if (signal.aborted) {
      return err({ code: 'CANCELLED', message: 'SQLite sampling cancelled' });
    }

    const dbResult = await this.ensureOpen();
    if (!dbResult.ok) return err(dbResult.error);
    const db = dbResult.value;

    const allowedCols = this.knownColumnsByTable.get(table);
    if (allowedCols === undefined) {
      return err({
        code: 'INTROSPECTION',
        message: `Unknown table "${table}" requested for sampling`,
      });
    }

    const safeCols = columns.filter((col) => allowedCols.has(col));
    if (safeCols.length === 0) {
      return ok(new Map());
    }

    const prefix = `${SQLITE_SCHEMA}.`;
    const tableName = table.startsWith(prefix) ? table.slice(prefix.length) : table;
    const clampedLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 20;

    try {
      const colList = safeCols.map(quoteSqliteIdentifier).join(', ');
      const sql = `SELECT ${colList} FROM ${quoteSqliteIdentifier(tableName)} LIMIT ?`;
      const rows = db.prepare(sql).all(clampedLimit);

      const samples = new Map<ColumnName, CellValue[]>();
      for (const col of safeCols) {
        samples.set(col, []);
      }

      for (const rawRow of rows) {
        const record = asRecord(rawRow);
        if (record === null) continue;
        for (const col of safeCols) {
          samples.get(col)?.push(toCellValue(record[col]));
        }
      }

      return ok(samples);
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `Failed to sample table "${table}": ${formatErrorMessage(error)}`,
      });
    }
  }

  async close(): Promise<void> {
    if (this.db !== null) {
      this.db.close();
      this.db = null;
    }
  }
}
