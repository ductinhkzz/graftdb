import { randomBytes } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { once } from 'node:events';
import type {
  CellValue,
  ColumnName,
  DeferredUpdateRecord,
  ExportManifest,
  RowRecord,
  TableId,
} from '@graftdb/contracts';
import type { AbortSignalLike, ExportSink } from '@graftdb/core';
import { quoteSqliteIdentifier } from '../dialects/sqlite/sqlite-introspector.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';

const SQLITE_SCHEMA = 'main';

function stripSchemaPrefix(tableId: TableId): string {
  const prefix = `${SQLITE_SCHEMA}.`;
  return tableId.startsWith(prefix) ? tableId.slice(prefix.length) : tableId;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

/**
 * Formats a CellValue as a deterministic SQLite SQL literal.
 * Escapes single quotes by doubling (`''`) and encodes blobs as `X'...'`.
 */
export function formatSqliteLiteral(value: CellValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'NULL';
    return Object.is(value, -0) ? '0' : value.toString();
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      return `CAST(X'${bytesToHex(Buffer.from(value, 'utf8'))}' AS TEXT)`;
    }
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (value instanceof Uint8Array) {
    return `X'${bytesToHex(value)}'`;
  }
  return `'${JSON.stringify(value.json).replaceAll("'", "''")}'`;
}

async function writeChunk(stream: WriteStream, chunk: string): Promise<void> {
  if (!stream.write(chunk)) {
    await once(stream, 'drain');
  }
}

export interface SqlDumpSinkOptions {
  readonly outputPath: string;
  readonly ddlStatements?: readonly string[];
}

/**
 * Streaming, deterministic SQLite SQL dump sink.
 * Writes atomically via a temp file renamed on `finalize()` with zero wall-clock timestamps,
 * guaranteeing byte-for-byte identical SHA-256 outputs across repeated runs.
 */
export class SqlDumpSink implements ExportSink {
  private readonly tempPath: string;
  private stream: WriteStream | null = null;
  private closed = false;

  constructor(private readonly options: SqlDumpSinkOptions) {
    this.tempPath = `${options.outputPath}.tmp-${randomBytes(6).toString('hex')}`;
  }

  async begin(_insertionOrder: readonly TableId[], signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('SQL dump cancelled before begin');
    }
    const stream = createWriteStream(this.tempPath, { encoding: 'utf8', mode: 0o600 });
    this.stream = stream;

    const lines: string[] = [
      '-- GraftDB deterministic SQL export (SQLite)',
      'PRAGMA foreign_keys = ON;',
      'BEGIN TRANSACTION;',
      '',
    ];
    if (this.options.ddlStatements !== undefined && this.options.ddlStatements.length > 0) {
      lines.push('-- Schema DDL');
      for (const stmt of this.options.ddlStatements) {
        lines.push(stmt.endsWith(';') ? stmt : `${stmt};`);
      }
      lines.push('');
    }
    try {
      await writeChunk(stream, `${lines.join('\n')}\n`);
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
      throw new Error('SQL dump cancelled during table export');
    }
    const stream = this.stream;
    if (stream === null || rows.length === 0) return;

    const quotedTable = quoteSqliteIdentifier(stripSchemaPrefix(table));
    const quotedCols = columns.map(quoteSqliteIdentifier).join(', ');
    let buffer = '';
    for (const row of rows) {
      const valuesSql = columns.map((col) => formatSqliteLiteral(row[col] ?? null)).join(', ');
      buffer += `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${valuesSql});\n`;
    }
    await writeChunk(stream, buffer);
  }

  async writeDeferredUpdates(
    updates: AsyncIterable<DeferredUpdateRecord>,
    signal: AbortSignalLike,
  ): Promise<void> {
    const stream = this.stream;
    if (stream === null) return;

    let wroteHeader = false;
    await drainAsyncIterable(updates, async (record) => {
      if (signal.aborted) {
        throw new Error('SQL dump cancelled during deferred updates');
      }
      if (!wroteHeader) {
        await writeChunk(stream, '\n-- Phase 2 deferred FK updates (cycle resolution)\n');
        wroteHeader = true;
      }
      const quotedTable = quoteSqliteIdentifier(stripSchemaPrefix(record.table));
      const setClauses = Object.entries(record.fkUpdates).map(
        ([col, value]) => `${quoteSqliteIdentifier(col)} = ${formatSqliteLiteral(value)}`,
      );
      const whereClauses = record.pkColumns.map(
        (col, idx) =>
          `${quoteSqliteIdentifier(col)} = ${formatSqliteLiteral(record.pkValues[idx] ?? null)}`,
      );
      await writeChunk(
        stream,
        `UPDATE ${quotedTable} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')};\n`,
      );
    });
  }

  async finalize(_manifest: ExportManifest, signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('SQL dump cancelled before finalize');
    }
    const stream = this.stream;
    if (stream === null) return;

    await writeChunk(stream, '\nCOMMIT;\n');
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.end(() => resolve());
    });
    this.closed = true;
    await rename(this.tempPath, this.options.outputPath);
  }

  async abort(_reason: unknown): Promise<void> {
    if (this.stream !== null && !this.closed) {
      this.stream.destroy();
      this.closed = true;
    }
    await rm(this.tempPath, { force: true });
  }
}
