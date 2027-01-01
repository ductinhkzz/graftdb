import { Pool, type PoolClient } from 'pg';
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
  quotePgIdentifier,
  quotePgTable,
  redactPgUrl,
  validatePostgresTargetSafety,
} from '../dialects/postgres/pg-quote.js';
import type { SerialColumnRef } from '../dialects/postgres/pg-snapshot-session.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';

const PG_MAX_PARAMS = 60_000;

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

export interface DirectPostgresSinkOptions {
  readonly sourceUrl: string;
  readonly targetUrl: string;
  readonly allowRemoteTarget?: boolean;
  readonly serialColumns?: readonly SerialColumnRef[];
  readonly overridingSystemValueTables?: ReadonlySet<TableId>;
  readonly truncate?: boolean;
}

/**
 * Direct PostgreSQL target sink executing 100% parameterized multi-row Phase 1 INSERTs
 * and Phase 2 deferred UPDATEs inside a single transaction, honoring `DEFERRABLE` cycles,
 * enforcing `SET CONSTRAINTS ALL IMMEDIATE` before commit, and resetting serial sequences.
 */
export class DirectPostgresSink implements ExportSink {
  private pool: Pool | null = null;
  private client: PoolClient | null = null;
  private inTransaction = false;
  private hasDeferrableCycles = false;

  constructor(private readonly options: DirectPostgresSinkOptions) {}

  async begin(
    insertionOrder: readonly TableId[],
    signal: AbortSignalLike,
    beginOptions?: SinkBeginOptions,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct PostgreSQL export cancelled before begin');
    }

    const safety = validatePostgresTargetSafety(
      this.options.sourceUrl,
      this.options.targetUrl,
      this.options.allowRemoteTarget ?? false,
    );
    if (!safety.ok) {
      throw new Error(safety.error.message);
    }

    const pool = new Pool({ connectionString: this.options.targetUrl, max: 1 });
    this.pool = pool;
    try {
      const client = await pool.connect();
      this.client = client;
      await client.query('BEGIN');
      this.inTransaction = true;
      this.hasDeferrableCycles = beginOptions?.hasDeferrableCycles ?? false;
      if (beginOptions?.disableFkChecks) {
        await client.query("SET LOCAL session_replication_role = 'replica'");
      }
      if (this.hasDeferrableCycles) {
        await client.query('SET CONSTRAINTS ALL DEFERRED');
      }
      if (this.options.truncate && insertionOrder.length > 0) {
        const quotedTables = insertionOrder.toReversed().map(quotePgTable).join(', ');
        await client.query(`TRUNCATE TABLE ${quotedTables} CASCADE`);
      }
    } catch (error) {
      await this.abort(error);
      const raw = error instanceof Error ? error.message : String(error);
      const sanitized = raw.replaceAll(this.options.targetUrl, redactPgUrl(this.options.targetUrl));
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
      throw new Error('Direct PostgreSQL export cancelled during table export');
    }
    const client = this.client;
    if (client === null || rows.length === 0 || columns.length === 0) return;

    const quotedTable = quotePgTable(table);
    const quotedCols = columns.map(quotePgIdentifier).join(', ');
    const maxRowsPerQuery = Math.max(1, Math.floor(PG_MAX_PARAMS / columns.length));

    const offsets: number[] = [];
    for (let offset = 0; offset < rows.length; offset += maxRowsPerQuery) {
      offsets.push(offset);
    }

    await offsets.reduce<Promise<void>>(
      (chain, offset) =>
        chain.then(async () => {
          const chunk = rows.slice(offset, offset + maxRowsPerQuery);
          const params: unknown[] = [];
          let paramIdx = 1;
          const valuesGroups = chunk.map((row) => {
            const placeholders = columns.map((col) => {
              params.push(toPgParam(row[col] ?? null));
              const p = `$${paramIdx}`;
              paramIdx += 1;
              return p;
            });
            return `(${placeholders.join(', ')})`;
          });
          const overrideClause =
            (this.options.overridingSystemValueTables?.has(table) ?? false)
              ? ' OVERRIDING SYSTEM VALUE'
              : '';
          await client.query(
            `INSERT INTO ${quotedTable} (${quotedCols})${overrideClause} VALUES ${valuesGroups.join(', ')}`,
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
    const client = this.client;
    if (client === null) return;

    await drainAsyncIterable(updates, async (record) => {
      if (signal.aborted) {
        throw new Error('Direct PostgreSQL export cancelled during deferred updates');
      }
      const quotedTable = quotePgTable(record.table);
      const fkEntries = Object.entries(record.fkUpdates);
      const params: unknown[] = [];
      let idx = 1;
      const setSql = fkEntries
        .map(([col, val]) => {
          params.push(toPgParam(val));
          const p = `$${idx}`;
          idx += 1;
          return `${quotePgIdentifier(col)} = ${p}`;
        })
        .join(', ');
      const whereSql = record.pkColumns
        .map((col, colIdx) => {
          params.push(toPgParam(record.pkValues[colIdx] ?? null));
          const p = `$${idx}`;
          idx += 1;
          return `${quotePgIdentifier(col)} = ${p}`;
        })
        .join(' AND ');
      await client.query(`UPDATE ${quotedTable} SET ${setSql} WHERE ${whereSql}`, params);
    });
  }

  async finalize(manifest: ExportManifest, signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('Direct PostgreSQL export cancelled before commit');
    }
    const client = this.client;
    if (client === null) return;

    if (this.hasDeferrableCycles) {
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    }

    const exportedTables = new Set(manifest.insertionOrder);
    const serials = (this.options.serialColumns ?? []).filter((ref) =>
      exportedTables.has(ref.table),
    );
    const resetSerial = async (index: number): Promise<void> => {
      const ref = serials[index];
      if (ref === undefined) return;
      const qt = quotePgTable(ref.table);
      const qc = quotePgIdentifier(ref.column);
      await client.query(
        `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${qc}) FROM ${qt}), 1), (SELECT MAX(${qc}) FROM ${qt}) IS NOT NULL)`,
        [qt, ref.column],
      );
      await resetSerial(index + 1);
    };
    await resetSerial(0);

    await client.query('COMMIT');
    this.inTransaction = false;
    client.release();
    this.client = null;
    if (this.pool !== null) {
      const pool = this.pool;
      this.pool = null;
      await pool.end();
    }
  }

  async abort(_reason: unknown): Promise<void> {
    const client = this.client;
    this.client = null;
    try {
      if (client !== null) {
        try {
          if (this.inTransaction) {
            await client.query('ROLLBACK');
            this.inTransaction = false;
          }
        } finally {
          client.release();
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
