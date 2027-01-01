import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  err,
  ok,
  type CellValue,
  type ColumnName,
  type DeferredUpdateRecord,
  type ExportManifest,
  type GraftError,
  type Result,
  type RowRecord,
  type SinkBeginOptions,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';
import type { AbortSignalLike, ExportSink } from '@ghost-alpha/graftdb-core';
import { loadNodeSqlite } from '../dialects/sqlite/load-sqlite.js';
import { quoteSqliteIdentifier } from '../dialects/sqlite/sqlite-introspector.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';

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

export interface DirectSqliteSinkOptions {
  readonly sourcePath?: string;
  readonly targetPath: string;
  readonly ddlStatements?: readonly string[];
  readonly tableNameResolver?: (tableId: TableId) => string;
  readonly truncate?: boolean;
}

function isNetworkSourceUrl(sourcePath: string | undefined): boolean {
  if (sourcePath === undefined) return false;
  return /^postgres(ql)?:\/\//i.test(sourcePath) || /^mysql2?:\/\//i.test(sourcePath);
}

/**
 * Safety guard preventing accidental overwrite of the source database via
 * exact paths, symlinks, hardlinks, or case-insensitive filesystem aliases.
 */
export function validateSqliteTargetSafety(
  sourcePath: string,
  targetPath: string,
): Result<void, GraftError> {
  const resolvedSource = resolve(sourcePath);
  const resolvedTarget = resolve(targetPath);

  if (resolvedSource === resolvedTarget) {
    return err({
      code: 'TARGET_UNSAFE',
      message: `Target SQLite database "${targetPath}" must be different from source database "${sourcePath}".`,
    });
  }

  if (existsSync(resolvedSource) && existsSync(resolvedTarget)) {
    const realSource = realpathSync(resolvedSource);
    const realTarget = realpathSync(resolvedTarget);
    if (realSource === realTarget) {
      return err({
        code: 'TARGET_UNSAFE',
        message: `Target SQLite database "${targetPath}" resolves to the same file as source database "${sourcePath}".`,
      });
    }
    const sourceStat = statSync(realSource);
    const targetStat = statSync(realTarget);
    if (sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino) {
      return err({
        code: 'TARGET_UNSAFE',
        message: `Target SQLite database "${targetPath}" shares the same inode as source database "${sourcePath}".`,
      });
    }
  }

  return ok(undefined);
}

/**
 * Direct SQLite target sink executing 100% parameterized Phase 1 INSERTs + Phase 2 UPDATEs
 * inside a single transaction with `PRAGMA foreign_keys = ON` and mandatory
 * `PRAGMA foreign_key_check` verification prior to COMMIT.
 */
export class DirectSqliteSink implements ExportSink {
  private db: DatabaseSync | null = null;
  private inTransaction = false;
  private disabledFkChecks = false;
  private readonly resolveTableName: (tableId: TableId) => string;

  constructor(private readonly options: DirectSqliteSinkOptions) {
    this.resolveTableName = options.tableNameResolver ?? stripSchemaPrefix;
  }

  async begin(
    insertionOrder: readonly TableId[],
    signal: AbortSignalLike,
    beginOptions?: SinkBeginOptions,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct SQLite export cancelled before begin');
    }

    if (this.options.sourcePath !== undefined && !isNetworkSourceUrl(this.options.sourcePath)) {
      const safety = validateSqliteTargetSafety(this.options.sourcePath, this.options.targetPath);
      if (!safety.ok) {
        throw new Error(safety.error.message);
      }
    }

    const { DatabaseSync: DatabaseSyncCtor } = await loadNodeSqlite();
    const db = new DatabaseSyncCtor(this.options.targetPath);
    this.db = db;
    try {
      let existingTableNames = new Set<string>();
      if (this.options.ddlStatements !== undefined && this.options.ddlStatements.length > 0) {
        db.exec('PRAGMA foreign_keys = ON;');
        const existingRows = db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
          )
          .all();
        existingTableNames = new Set(
          existingRows
            .map((r) =>
              typeof r === 'object' && r !== null ? new Map(Object.entries(r)).get('name') : null,
            )
            .filter((n): n is string => typeof n === 'string'),
        );
        if (existingTableNames.size === 0) {
          for (const stmt of this.options.ddlStatements) {
            db.exec(stmt);
          }
        }
      }

      this.disabledFkChecks = beginOptions?.disableFkChecks ?? false;
      db.exec(
        this.disabledFkChecks || this.options.truncate
          ? 'PRAGMA foreign_keys = OFF;'
          : 'PRAGMA foreign_keys = ON;',
      );
      db.exec('BEGIN TRANSACTION;');
      this.inTransaction = true;

      if (this.options.truncate && insertionOrder.length > 0) {
        const allTables =
          existingTableNames.size > 0
            ? existingTableNames
            : new Set(
                db
                  .prepare(
                    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
                  )
                  .all()
                  .map((r) =>
                    typeof r === 'object' && r !== null
                      ? new Map(Object.entries(r)).get('name')
                      : null,
                  )
                  .filter((n): n is string => typeof n === 'string'),
              );
        for (let i = insertionOrder.length - 1; i >= 0; i -= 1) {
          const tableId = insertionOrder[i];
          if (tableId === undefined) continue;
          const tableName = this.resolveTableName(tableId);
          if (allTables.has(tableName)) {
            db.exec(`DELETE FROM ${quoteSqliteIdentifier(tableName)};`);
          }
        }
        if (!this.disabledFkChecks) {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      }
    } catch (error) {
      await this.abort(error);
      throw error;
    }
  }

  async writeTableBatch(
    table: TableId,
    columns: readonly ColumnName[],
    rows: readonly RowRecord[],
    signal: AbortSignalLike,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct SQLite export cancelled during table export');
    }
    const db = this.db;
    if (db === null || rows.length === 0) return;

    const quotedTable = quoteSqliteIdentifier(this.resolveTableName(table));
    const quotedCols = columns.map(quoteSqliteIdentifier).join(', ');
    const placeholders = columns.map(() => '?').join(', ');
    const stmt = db.prepare(`INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders})`);

    for (const row of rows) {
      const values = columns.map((col) => toSqliteParam(row[col] ?? null));
      stmt.run(...values);
    }
  }

  async writeDeferredUpdates(
    updates: AsyncIterable<DeferredUpdateRecord>,
    signal: AbortSignalLike,
  ): Promise<void> {
    const db = this.db;
    if (db === null) return;

    await drainAsyncIterable(updates, async (record) => {
      if (signal.aborted) {
        throw new Error('Direct SQLite export cancelled during deferred updates');
      }
      const quotedTable = quoteSqliteIdentifier(this.resolveTableName(record.table));
      const fkEntries = Object.entries(record.fkUpdates);
      const setSql = fkEntries.map(([col]) => `${quoteSqliteIdentifier(col)} = ?`).join(', ');
      const whereSql = record.pkColumns
        .map((col) => `${quoteSqliteIdentifier(col)} = ?`)
        .join(' AND ');
      const params: SQLInputValue[] = [
        ...fkEntries.map(([, value]) => toSqliteParam(value)),
        ...record.pkValues.map((value) => toSqliteParam(value)),
      ];
      db.prepare(`UPDATE ${quotedTable} SET ${setSql} WHERE ${whereSql}`).run(...params);
    });
  }

  async finalize(_manifest: ExportManifest, signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct SQLite export cancelled before commit');
    }
    const db = this.db;
    if (db === null) return;

    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) {
      throw new Error(
        `Referential integrity verification failed with ${violations.length} foreign key violation(s). Rolling back.`,
      );
    }

    db.exec('COMMIT;');
    this.inTransaction = false;
    if (this.disabledFkChecks) {
      db.exec('PRAGMA foreign_keys = ON;');
      this.disabledFkChecks = false;
    }
    db.close();
    this.db = null;
  }

  async abort(_reason: unknown): Promise<void> {
    const db = this.db;
    if (db === null) return;
    try {
      if (this.inTransaction) {
        db.exec('ROLLBACK;');
        this.inTransaction = false;
      }
    } finally {
      db.close();
      this.db = null;
    }
  }
}
