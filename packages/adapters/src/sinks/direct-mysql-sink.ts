import { createPool, type Pool, type PoolConnection } from 'mysql2/promise';
import type {
  CellValue,
  ColumnName,
  DeferredUpdateRecord,
  ExportManifest,
  RowRecord,
  SinkBeginOptions,
  TableId,
} from '@ghost-alpha/graftdb-contracts';
import type { AbortSignalLike, ExportSink } from '@ghost-alpha/graftdb-core';
import {
  hasMultipleMysqlSchemas,
  quoteMysqlIdentifier,
  quoteMysqlTableQualified,
  redactMysqlUrl,
  validateMysqlTargetSafety,
} from '../dialects/mysql/mysql-quote.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';

const MYSQL_MAX_PARAMS = 60_000;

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

export interface DirectMysqlSinkOptions {
  readonly sourceUrl: string;
  readonly targetUrl: string;
  readonly allowRemoteTarget?: boolean;
  readonly truncate?: boolean;
}

/**
 * Direct MySQL 8+ target sink executing 100% parameterized multi-row Phase 1 INSERTs
 * and Phase 2 deferred UPDATEs inside a single transaction.
 */
export class DirectMysqlSink implements ExportSink {
  private pool: Pool | null = null;
  private connection: PoolConnection | null = null;
  private inTransaction = false;
  private disabledFkChecks = false;
  private qualifySchema = false;

  constructor(private readonly options: DirectMysqlSinkOptions) {}

  async begin(
    insertionOrder: readonly TableId[],
    signal: AbortSignalLike,
    beginOptions?: SinkBeginOptions,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct MySQL export cancelled before begin');
    }
    // Omit single-DB qualifier so rows insert into the target URL's database rather than source DB.
    this.qualifySchema = hasMultipleMysqlSchemas(insertionOrder);

    const safety = validateMysqlTargetSafety(
      this.options.sourceUrl,
      this.options.targetUrl,
      this.options.allowRemoteTarget ?? false,
    );
    if (!safety.ok) {
      throw new Error(safety.error.message);
    }

    const pool = createPool({
      uri: this.options.targetUrl,
      connectionLimit: 1,
      multipleStatements: false,
    });
    this.pool = pool;
    try {
      const connection = await pool.getConnection();
      this.connection = connection;
      await connection.query('START TRANSACTION');
      this.inTransaction = true;
      if (beginOptions?.disableFkChecks) {
        await connection.query('SET FOREIGN_KEY_CHECKS = 0');
        this.disabledFkChecks = true;
      }
      if (this.options.truncate && insertionOrder.length > 0) {
        if (!this.disabledFkChecks) {
          await connection.query('SET FOREIGN_KEY_CHECKS = 0');
        }
        await insertionOrder.toReversed().reduce<Promise<void>>(
          (chain, tableId) =>
            chain.then(async () => {
              await connection.query(
                `DELETE FROM ${quoteMysqlTableQualified(tableId, this.qualifySchema)}`,
              );
            }),
          Promise.resolve(),
        );
        if (!this.disabledFkChecks) {
          await connection.query('SET FOREIGN_KEY_CHECKS = 1');
        }
      }
    } catch (error) {
      await this.abort(error);
      const raw = error instanceof Error ? error.message : String(error);
      const sanitized = raw.replaceAll(
        this.options.targetUrl,
        redactMysqlUrl(this.options.targetUrl),
      );
      throw new Error(sanitized, { cause: error });
    }
  }

  async writeTableBatch(
    table: TableId,
    columns: readonly ColumnName[],
    rows: readonly RowRecord[],
    signal: AbortSignalLike,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct MySQL export cancelled during table export');
    }
    const connection = this.connection;
    if (connection === null || rows.length === 0 || columns.length === 0) return;

    const quotedTable = quoteMysqlTableQualified(table, this.qualifySchema);
    const quotedCols = columns.map(quoteMysqlIdentifier).join(', ');
    const maxRowsPerQuery = Math.max(1, Math.floor(MYSQL_MAX_PARAMS / columns.length));

    const offsets: number[] = [];
    for (let offset = 0; offset < rows.length; offset += maxRowsPerQuery) {
      offsets.push(offset);
    }

    await offsets.reduce<Promise<void>>(
      (chain, offset) =>
        chain.then(async () => {
          const chunk = rows.slice(offset, offset + maxRowsPerQuery);
          const params: unknown[] = [];
          const valuesGroups = chunk.map((row) => {
            const placeholders = columns.map((col) => {
              params.push(toMysqlParam(row[col] ?? null));
              return '?';
            });
            return `(${placeholders.join(', ')})`;
          });
          await connection.query(
            `INSERT INTO ${quotedTable} (${quotedCols}) VALUES ${valuesGroups.join(', ')}`,
            params,
          );
        }),
      Promise.resolve(),
    );
  }

  async writeDeferredUpdates(
    updates: AsyncIterable<DeferredUpdateRecord>,
    signal: AbortSignalLike,
  ): Promise<void> {
    const connection = this.connection;
    if (connection === null) return;

    await drainAsyncIterable(updates, async (record) => {
      if (signal.aborted) {
        throw new Error('Direct MySQL export cancelled during deferred updates');
      }
      const quotedTable = quoteMysqlTableQualified(record.table, this.qualifySchema);
      const fkEntries = Object.entries(record.fkUpdates);
      const params: unknown[] = [];
      const setSql = fkEntries
        .map(([col, val]) => {
          params.push(toMysqlParam(val));
          return `${quoteMysqlIdentifier(col)} = ?`;
        })
        .join(', ');
      const whereSql = record.pkColumns
        .map((col, colIdx) => {
          params.push(toMysqlParam(record.pkValues[colIdx] ?? null));
          return `${quoteMysqlIdentifier(col)} = ?`;
        })
        .join(' AND ');
      await connection.query(`UPDATE ${quotedTable} SET ${setSql} WHERE ${whereSql}`, params);
    });
  }

  async finalize(_manifest: ExportManifest, signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct MySQL export cancelled before commit');
    }
    const connection = this.connection;
    if (connection === null) return;

    if (this.disabledFkChecks) {
      await connection.query('SET FOREIGN_KEY_CHECKS = 1');
      this.disabledFkChecks = false;
    }

    await connection.query('COMMIT');
    this.inTransaction = false;
    connection.release();
    this.connection = null;
    if (this.pool !== null) {
      const pool = this.pool;
      this.pool = null;
      await pool.end();
    }
  }

  async abort(_reason: unknown): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    try {
      if (connection !== null) {
        try {
          if (this.disabledFkChecks) {
            await connection.query('SET FOREIGN_KEY_CHECKS = 1');
            this.disabledFkChecks = false;
          }
          if (this.inTransaction) {
            await connection.query('ROLLBACK');
            this.inTransaction = false;
          }
        } finally {
          connection.release();
        }
      }
    } finally {
      if (this.pool !== null) {
        const pool = this.pool;
        this.pool = null;
        await pool.end();
      }
    }
  }
}
