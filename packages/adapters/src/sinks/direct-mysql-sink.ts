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
import { DEFAULT_MAX_BATCH_BYTES, estimateCellBytes, splitRowsByBudget } from './batch-budget.js';

const MYSQL_MAX_PARAMS = 60_000;
const DEFERRED_BATCH_LIMIT = 200;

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
  readonly maxBatchBytes?: number;
}

function estimateDeferredRecordBytes(record: DeferredUpdateRecord): number {
  let bytes = 64;
  for (const val of record.pkValues) bytes += estimateCellBytes(val);
  for (const val of Object.values(record.fkUpdates)) bytes += estimateCellBytes(val);
  return bytes;
}

async function flushMysqlDeferredSingle(
  connection: PoolConnection,
  record: DeferredUpdateRecord,
  qualifySchema: boolean,
): Promise<void> {
  const quotedTable = quoteMysqlTableQualified(record.table, qualifySchema);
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
}

async function flushMysqlDeferredBatch(
  connection: PoolConnection,
  records: readonly DeferredUpdateRecord[],
  qualifySchema: boolean,
): Promise<void> {
  if (records.length === 0) return;
  if (records.length === 1 && records[0] !== undefined) {
    await flushMysqlDeferredSingle(connection, records[0], qualifySchema);
    return;
  }

  const first = records[0];
  if (first === undefined) return;
  const quotedTable = quoteMysqlTableQualified(first.table, qualifySchema);
  const fkCols = Object.keys(first.fkUpdates);
  const pkCols = first.pkColumns;
  const params: unknown[] = [];

  let setSql: string;
  let whereSql: string;
  if (pkCols.length === 1 && pkCols[0] !== undefined) {
    const pkCol = quoteMysqlIdentifier(pkCols[0]);
    setSql = fkCols
      .map((fkCol) => {
        const qFk = quoteMysqlIdentifier(fkCol);
        const whens = records
          .map((record) => {
            params.push(toMysqlParam(record.pkValues[0] ?? null));
            params.push(toMysqlParam(record.fkUpdates[fkCol] ?? null));
            return 'WHEN ? THEN ?';
          })
          .join(' ');
        return `${qFk} = CASE ${pkCol} ${whens} ELSE ${qFk} END`;
      })
      .join(', ');
    const inPlaceholders = records
      .map((record) => {
        params.push(toMysqlParam(record.pkValues[0] ?? null));
        return '?';
      })
      .join(', ');
    whereSql = `${pkCol} IN (${inPlaceholders})`;
  } else {
    const pkMatchExpr = pkCols.map((c) => `${quoteMysqlIdentifier(c)} = ?`).join(' AND ');
    setSql = fkCols
      .map((fkCol) => {
        const qFk = quoteMysqlIdentifier(fkCol);
        const whens = records
          .map((record) => {
            for (let i = 0; i < pkCols.length; i += 1) {
              params.push(toMysqlParam(record.pkValues[i] ?? null));
            }
            params.push(toMysqlParam(record.fkUpdates[fkCol] ?? null));
            return `WHEN (${pkMatchExpr}) THEN ?`;
          })
          .join(' ');
        return `${qFk} = CASE ${whens} ELSE ${qFk} END`;
      })
      .join(', ');
    const colTuple = `(${pkCols.map(quoteMysqlIdentifier).join(', ')})`;
    const rowTuples = records
      .map((record) => {
        const qs = pkCols.map((_c, i) => {
          params.push(toMysqlParam(record.pkValues[i] ?? null));
          return '?';
        });
        return `(${qs.join(', ')})`;
      })
      .join(', ');
    whereSql = `${colTuple} IN (${rowTuples})`;
  }

  await connection.query(`UPDATE ${quotedTable} SET ${setSql} WHERE ${whereSql}`, params);
}

/**
 * Direct MySQL 8+ target sink executing 100% parameterized multi-row Phase 1 INSERTs
 * and batched Phase 2 deferred UPDATEs inside a single transaction.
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
    const chunks = splitRowsByBudget(
      rows,
      columns,
      MYSQL_MAX_PARAMS,
      this.options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
    );

    await chunks.reduce<Promise<void>>(
      (chain, chunk) =>
        chain.then(async () => {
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

    const maxBytes = this.options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    let activeKey = '';
    let activeBatch: DeferredUpdateRecord[] = [];
    let activeBytes = 0;

    const flushActive = async (): Promise<void> => {
      if (activeBatch.length === 0) return;
      const batch = activeBatch;
      activeBatch = [];
      activeBytes = 0;
      await flushMysqlDeferredBatch(connection, batch, this.qualifySchema);
    };

    await drainAsyncIterable(updates, async (record) => {
      if (signal.aborted) {
        throw new Error('Direct MySQL export cancelled during deferred updates');
      }
      const fkCols = Object.keys(record.fkUpdates).toSorted();
      const key = `${record.table}|${fkCols.join(',')}|${record.pkColumns.join(',')}`;
      const paramsPerRow = Math.max(
        1,
        fkCols.length * (record.pkColumns.length + 1) + record.pkColumns.length,
      );
      const maxBatchRows = Math.min(
        DEFERRED_BATCH_LIMIT,
        Math.max(1, Math.floor(MYSQL_MAX_PARAMS / paramsPerRow)),
      );
      const rowBytes = estimateDeferredRecordBytes(record);
      const shouldFlush =
        activeBatch.length > 0 &&
        (key !== activeKey ||
          activeBatch.length >= maxBatchRows ||
          activeBytes + rowBytes > maxBytes);
      if (shouldFlush) {
        await flushActive();
      }
      activeKey = key;
      activeBatch.push(record);
      activeBytes += rowBytes;
    });

    await flushActive();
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
