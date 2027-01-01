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
import { DEFAULT_MAX_BATCH_BYTES, estimateCellBytes, splitRowsByBudget } from './batch-budget.js';

const PG_MAX_PARAMS = 60_000;
const DEFERRED_BATCH_LIMIT = 200;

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
  readonly maxBatchBytes?: number;
}

function estimateDeferredRecordBytes(record: DeferredUpdateRecord): number {
  let bytes = 64;
  for (const val of record.pkValues) bytes += estimateCellBytes(val);
  for (const val of Object.values(record.fkUpdates)) bytes += estimateCellBytes(val);
  return bytes;
}

function splitTableSchemaName(tableId: TableId): {
  readonly schema: string;
  readonly name: string;
} {
  const dotIdx = tableId.indexOf('.');
  if (dotIdx <= 0) {
    return { schema: 'public', name: tableId };
  }
  return {
    schema: tableId.slice(0, dotIdx),
    name: tableId.slice(dotIdx + 1),
  };
}

async function flushPgDeferredSingle(
  client: PoolClient,
  record: DeferredUpdateRecord,
): Promise<void> {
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
}

async function flushPgDeferredBatch(
  client: PoolClient,
  records: readonly DeferredUpdateRecord[],
  colTypes: ReadonlyMap<string, string> | undefined,
): Promise<void> {
  if (records.length === 0) return;
  if (records.length === 1 && records[0] !== undefined) {
    await flushPgDeferredSingle(client, records[0]);
    return;
  }

  const first = records[0];
  if (first === undefined) return;
  const fkCols = Object.keys(first.fkUpdates);
  const pkCols = first.pkColumns;
  const allCols = [...pkCols, ...fkCols];
  const resolvedTypes = colTypes !== undefined ? allCols.map((c) => colTypes.get(c)) : [];
  const hasAllTypes =
    resolvedTypes.length === allCols.length && resolvedTypes.every((t) => t !== undefined);

  if (!hasAllTypes) {
    await records.reduce<Promise<void>>(
      (chain, record) => chain.then(() => flushPgDeferredSingle(client, record)),
      Promise.resolve(),
    );
    return;
  }

  const quotedTable = quotePgTable(first.table);
  const valueAliases = [...pkCols.map((_c, i) => `__pk${i}`), ...fkCols.map((_c, i) => `__fk${i}`)];
  const params: unknown[] = [];
  let idx = 1;
  const valuesSql = records
    .map((record) => {
      const cells: string[] = [];
      for (let i = 0; i < pkCols.length; i += 1) {
        params.push(toPgParam(record.pkValues[i] ?? null));
        cells.push(`$${idx}::${resolvedTypes[i]}`);
        idx += 1;
      }
      for (let i = 0; i < fkCols.length; i += 1) {
        const col = fkCols[i];
        const val = col !== undefined ? (record.fkUpdates[col] ?? null) : null;
        params.push(toPgParam(val));
        cells.push(`$${idx}::${resolvedTypes[pkCols.length + i]}`);
        idx += 1;
      }
      return `(${cells.join(', ')})`;
    })
    .join(', ');

  const setSql = fkCols
    .map((col, i) => `${quotePgIdentifier(col)} = __v.${quotePgIdentifier(`__fk${i}`)}`)
    .join(', ');
  const whereSql = pkCols
    .map((col, i) => `__t.${quotePgIdentifier(col)} = __v.${quotePgIdentifier(`__pk${i}`)}`)
    .join(' AND ');
  const aliasSql = valueAliases.map(quotePgIdentifier).join(', ');

  await client.query(
    `UPDATE ${quotedTable} AS __t SET ${setSql} FROM (VALUES ${valuesSql}) AS __v(${aliasSql}) WHERE ${whereSql}`,
    params,
  );
}

/**
 * Direct PostgreSQL target sink executing 100% parameterized multi-row Phase 1 INSERTs
 * and batched Phase 2 deferred UPDATEs inside a single transaction, honoring `DEFERRABLE` cycles,
 * enforcing `SET CONSTRAINTS ALL IMMEDIATE` before commit, and resetting serial sequences.
 */
export class DirectPostgresSink implements ExportSink {
  private pool: Pool | null = null;
  private client: PoolClient | null = null;
  private inTransaction = false;
  private hasDeferrableCycles = false;
  private readonly targetColumnTypes = new Map<TableId, ReadonlyMap<string, string>>();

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
    const chunks = splitRowsByBudget(
      rows,
      columns,
      PG_MAX_PARAMS,
      this.options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
    );
    const overrideClause =
      (this.options.overridingSystemValueTables?.has(table) ?? false)
        ? ' OVERRIDING SYSTEM VALUE'
        : '';

    await chunks.reduce<Promise<void>>(
      (chain, chunk) =>
        chain.then(async () => {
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
          await client.query(
            `INSERT INTO ${quotedTable} (${quotedCols})${overrideClause} VALUES ${valuesGroups.join(', ')}`,
            params,
          );
        }),
      Promise.resolve(),
    );
  }

  private async loadTargetColumnTypes(
    client: PoolClient,
    table: TableId,
  ): Promise<ReadonlyMap<string, string>> {
    const cached = this.targetColumnTypes.get(table);
    if (cached !== undefined) return cached;
    const { schema, name } = splitTableSchemaName(table);
    const res = await client.query(
      `SELECT a.attname AS column_name,
              pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND c.relname = $2
         AND a.attnum > 0
         AND NOT a.attisdropped`,
      [schema, name],
    );
    const map = new Map<string, string>();
    for (const raw of res.rows) {
      if (typeof raw !== 'object' || raw === null) continue;
      const entry = new Map<string, unknown>(Object.entries(raw));
      const col = entry.get('column_name');
      const typ = entry.get('formatted_type');
      if (typeof col === 'string' && typeof typ === 'string' && typ.trim().length > 0) {
        map.set(col, typ.trim());
      }
    }
    this.targetColumnTypes.set(table, map);
    return map;
  }

  async writeDeferredUpdates(
    updates: AsyncIterable<DeferredUpdateRecord>,
    signal: AbortSignalLike,
  ): Promise<void> {
    const client = this.client;
    if (client === null) return;

    const maxBytes = this.options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    let activeKey = '';
    let activeBatch: DeferredUpdateRecord[] = [];
    let activeBytes = 0;

    const flushActive = async (): Promise<void> => {
      if (activeBatch.length === 0) return;
      const batch = activeBatch;
      activeBatch = [];
      activeBytes = 0;
      const first = batch[0];
      const colTypes =
        first !== undefined && batch.length > 1
          ? await this.loadTargetColumnTypes(client, first.table)
          : undefined;
      await flushPgDeferredBatch(client, batch, colTypes);
    };

    await drainAsyncIterable(updates, async (record) => {
      if (signal.aborted) {
        throw new Error('Direct PostgreSQL export cancelled during deferred updates');
      }
      const fkCols = Object.keys(record.fkUpdates).toSorted();
      const key = `${record.table}|${fkCols.join(',')}|${record.pkColumns.join(',')}`;
      const paramsPerRow = Math.max(1, record.pkColumns.length + fkCols.length);
      const maxBatchRows = Math.min(
        DEFERRED_BATCH_LIMIT,
        Math.max(1, Math.floor(PG_MAX_PARAMS / paramsPerRow)),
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
