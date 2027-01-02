import { randomBytes } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import type {
  CellValue,
  ColumnName,
  DeferredUpdateRecord,
  DialectKind,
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
} from '../dialects/mysql/mysql-quote.js';
import { quotePgIdentifier, quotePgTable } from '../dialects/postgres/pg-quote.js';
import type { SerialColumnRef } from '../dialects/postgres/pg-snapshot-session.js';
import { quoteSqliteIdentifier } from '../dialects/sqlite/sqlite-introspector.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';
import { openSafeWriteStream, type SafeWriteStream } from '../serialization/safe-write-stream.js';

const SQLITE_SCHEMA = 'main';

function stripSqliteSchema(tableId: TableId): string {
  const prefix = `${SQLITE_SCHEMA}.`;
  return tableId.startsWith(prefix) ? tableId.slice(prefix.length) : tableId;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

/**
 * Formats a CellValue as a deterministic SQLite SQL literal.
 * Escapes single quotes by doubling (`''`), encodes embedded NUL bytes via CAST(X'...' AS TEXT),
 * and encodes blobs as `X'...'`.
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
  if ('pgArray' in value) {
    return `'${JSON.stringify(value.pgArray).replaceAll("'", "''")}'`;
  }
  return `'${JSON.stringify(value.json).replaceAll("'", "''")}'`;
}

function escapePgArrayElement(item: unknown): string {
  if (item === null || item === undefined) return 'NULL';
  if (Array.isArray(item)) {
    return `{${item.map(escapePgArrayElement).join(',')}}`;
  }
  const text =
    typeof item === 'string'
      ? item
      : typeof item === 'boolean'
        ? item
          ? 'true'
          : 'false'
        : typeof item === 'number' || typeof item === 'bigint'
          ? String(item)
          : JSON.stringify(item);
  if (text.length === 0 || text.toUpperCase() === 'NULL' || /[{},"\s\\]/.test(text)) {
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  }
  return text;
}

function formatPgArrayLiteral(items: readonly unknown[]): string {
  const inner = `{${items.map(escapePgArrayElement).join(',')}}`;
  if (inner.includes('\\') || inner.includes('\n') || inner.includes('\r')) {
    const escaped = inner
      .replaceAll('\\', '\\\\')
      .replaceAll("'", "''")
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r');
    return `E'${escaped}'`;
  }
  return `'${inner.replaceAll("'", "''")}'`;
}

/**
 * Formats a CellValue as a deterministic PostgreSQL SQL literal.
 */
export function formatPgLiteral(value: CellValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'NULL';
    return Object.is(value, -0) ? '0' : value.toString();
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      throw new Error(
        'PostgreSQL text literals cannot contain embedded NUL (0x00) bytes; apply a pseudonymizer or redact rule before exporting.',
      );
    }
    if (value.includes('\\') || value.includes('\n') || value.includes('\r')) {
      const escaped = value
        .replaceAll('\\', '\\\\')
        .replaceAll("'", "''")
        .replaceAll('\n', '\\n')
        .replaceAll('\r', '\\r');
      return `E'${escaped}'`;
    }
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (value instanceof Uint8Array) {
    return `decode('${Buffer.from(value).toString('hex')}', 'hex')`;
  }
  if ('pgArray' in value) {
    return formatPgArrayLiteral(value.pgArray);
  }
  const jsonText = JSON.stringify(value.json) ?? 'null';
  return `'${jsonText.replaceAll("'", "''")}'::jsonb`;
}

function escapeMysqlString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\0', '\\0')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\u001a', '\\Z');
}

/**
 * Formats a CellValue as a deterministic MySQL 8+ SQL literal.
 */
export function formatMysqlLiteral(value: CellValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'NULL';
    return Object.is(value, -0) ? '0' : value.toString();
  }
  if (typeof value === 'string') {
    return `'${escapeMysqlString(value)}'`;
  }
  if (value instanceof Uint8Array) {
    return `X'${bytesToHex(value)}'`;
  }
  if ('pgArray' in value) {
    const jsonText = JSON.stringify(value.pgArray) ?? '[]';
    return `CAST('${escapeMysqlString(jsonText)}' AS JSON)`;
  }
  const jsonText = JSON.stringify(value.json) ?? 'null';
  return `CAST('${escapeMysqlString(jsonText)}' AS JSON)`;
}

interface SqlDialectFormatter {
  readonly label: string;
  readonly quoteTable: (tableId: TableId, qualifySchema: boolean) => string;
  readonly quoteColumn: (col: string) => string;
  readonly formatLiteral: (value: CellValue) => string;
  readonly preamble: (beginOptions?: SinkBeginOptions) => readonly string[];
  readonly finalizeStatements: (
    manifest: ExportManifest,
    serialColumns: readonly SerialColumnRef[],
    beginOptions?: SinkBeginOptions,
  ) => readonly string[];
}

const SQL_FORMATTERS: Record<DialectKind, SqlDialectFormatter> = {
  sqlite: {
    label: 'SQLite',
    quoteTable: (t) => quoteSqliteIdentifier(stripSqliteSchema(t)),
    quoteColumn: quoteSqliteIdentifier,
    formatLiteral: formatSqliteLiteral,
    preamble: (opts) => [
      '-- GraftDB deterministic SQL export (SQLite)',
      opts?.disableFkChecks ? 'PRAGMA foreign_keys = OFF;' : 'PRAGMA foreign_keys = ON;',
      'BEGIN TRANSACTION;',
      '',
    ],
    finalizeStatements: () => ['COMMIT;'],
  },
  postgres: {
    label: 'PostgreSQL',
    quoteTable: (t) => quotePgTable(t),
    quoteColumn: quotePgIdentifier,
    formatLiteral: formatPgLiteral,
    preamble: (opts) => [
      '-- GraftDB deterministic SQL export (PostgreSQL)',
      'BEGIN;',
      ...(opts?.disableFkChecks ? ["SET LOCAL session_replication_role = 'replica';"] : []),
      ...(opts?.hasDeferrableCycles ? ['SET CONSTRAINTS ALL DEFERRED;'] : []),
      '',
    ],
    finalizeStatements: (manifest, serialColumns) => {
      const exportedTables = new Set(manifest.insertionOrder);
      const resets: string[] = [];
      for (const ref of serialColumns) {
        if (!exportedTables.has(ref.table)) continue;
        const qt = quotePgTable(ref.table);
        const qc = quotePgIdentifier(ref.column);
        const seqTableArg = qt.replaceAll("'", "''");
        const seqColArg = ref.column.replaceAll("'", "''");
        resets.push(
          `SELECT setval(pg_get_serial_sequence('${seqTableArg}', '${seqColArg}'), COALESCE((SELECT MAX(${qc}) FROM ${qt}), 1), (SELECT MAX(${qc}) FROM ${qt}) IS NOT NULL);`,
        );
      }
      if (resets.length === 0) return ['COMMIT;'];
      return ['', '-- Reset serial / identity sequences', ...resets, '', 'COMMIT;'];
    },
  },
  mysql: {
    label: 'MySQL',
    quoteTable: quoteMysqlTableQualified,
    quoteColumn: quoteMysqlIdentifier,
    formatLiteral: formatMysqlLiteral,
    preamble: (opts) => [
      '-- GraftDB deterministic SQL export (MySQL)',
      'SET NAMES utf8mb4;',
      opts?.disableFkChecks ? 'SET FOREIGN_KEY_CHECKS = 0;' : 'SET FOREIGN_KEY_CHECKS = 1;',
      'START TRANSACTION;',
      '',
    ],
    finalizeStatements: (_manifest, _serials, opts) =>
      opts?.disableFkChecks ? ['SET FOREIGN_KEY_CHECKS = 1;', 'COMMIT;'] : ['COMMIT;'],
  },
};

export interface SqlDumpSinkOptions {
  readonly outputPath: string;
  readonly dialect?: DialectKind;
  readonly ddlStatements?: readonly string[];
  readonly serialColumns?: readonly SerialColumnRef[];
  readonly overridingSystemValueTables?: ReadonlySet<TableId>;
  readonly onConflict?: 'error' | 'do-nothing';
  readonly disableTriggers?: boolean;
}

/**
 * Streaming, deterministic SQL dump sink supporting SQLite, PostgreSQL, and MySQL 8+.
 * Writes atomically via a temp file renamed on `finalize()` with zero wall-clock timestamps,
 * guaranteeing byte-for-byte identical SHA-256 outputs across repeated runs.
 */
export class SqlDumpSink implements ExportSink {
  private readonly tempPath: string;
  private readonly formatter: SqlDialectFormatter;
  private stream: SafeWriteStream | null = null;
  private closed = false;
  private beginOptions: SinkBeginOptions | undefined = undefined;
  private qualifySchema = false;

  constructor(private readonly options: SqlDumpSinkOptions) {
    this.tempPath = `${options.outputPath}.tmp-${randomBytes(6).toString('hex')}`;
    this.formatter = SQL_FORMATTERS[options.dialect ?? 'sqlite'];
  }

  async begin(
    insertionOrder: readonly TableId[],
    signal: AbortSignalLike,
    beginOptions?: SinkBeginOptions,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('SQL dump cancelled before begin');
    }
    const stream = openSafeWriteStream(this.tempPath, {
      encoding: 'utf8',
      mode: 0o600,
      flags: 'wx',
    });
    this.stream = stream;
    const effectiveBeginOptions: SinkBeginOptions = {
      hasDeferrableCycles: beginOptions?.hasDeferrableCycles ?? false,
      disableFkChecks:
        (beginOptions?.disableFkChecks ?? false) || this.options.disableTriggers === true,
    };
    this.beginOptions = effectiveBeginOptions;
    // Omit single-DB qualifier in MySQL dumps so they replay cleanly into any target database.
    this.qualifySchema = hasMultipleMysqlSchemas(insertionOrder);

    const lines: string[] = [...this.formatter.preamble(effectiveBeginOptions)];
    if (this.options.ddlStatements !== undefined && this.options.ddlStatements.length > 0) {
      lines.push('-- Schema DDL');
      for (const stmt of this.options.ddlStatements) {
        lines.push(stmt.endsWith(';') ? stmt : `${stmt};`);
      }
      lines.push('');
    }
    try {
      await stream.write(`${lines.join('\n')}\n`);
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

    const quotedTable = this.formatter.quoteTable(table, this.qualifySchema);
    const quotedCols = columns.map((c) => this.formatter.quoteColumn(c)).join(', ');
    const overrideClause =
      this.options.dialect === 'postgres' &&
      (this.options.overridingSystemValueTables?.has(table) ?? false)
        ? ' OVERRIDING SYSTEM VALUE'
        : '';
    const isDoNothing = this.options.onConflict === 'do-nothing';
    const insertKeyword =
      isDoNothing && this.options.dialect === 'mysql' ? 'INSERT IGNORE INTO' : 'INSERT INTO';
    const conflictSuffix =
      isDoNothing && this.options.dialect !== 'mysql' ? ' ON CONFLICT DO NOTHING' : '';
    const chunks: string[] = [];
    let buffer = '';
    for (const row of rows) {
      const valuesSql = columns
        .map((col) => this.formatter.formatLiteral(row[col] ?? null))
        .join(', ');
      buffer += `${insertKeyword} ${quotedTable} (${quotedCols})${overrideClause} VALUES (${valuesSql})${conflictSuffix};\n`;
      if (buffer.length >= 262_144) {
        chunks.push(buffer);
        buffer = '';
      }
    }
    if (buffer.length > 0) {
      chunks.push(buffer);
    }
    await chunks.reduce<Promise<void>>(
      (chain, chunk) => chain.then(() => stream.write(chunk)),
      Promise.resolve(),
    );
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
        await stream.write('\n-- Phase 2 deferred FK updates (cycle resolution)\n');
        wroteHeader = true;
      }
      const quotedTable = this.formatter.quoteTable(record.table, this.qualifySchema);
      const setClauses = Object.entries(record.fkUpdates).map(
        ([col, value]) =>
          `${this.formatter.quoteColumn(col)} = ${this.formatter.formatLiteral(value)}`,
      );
      const whereClauses = record.pkColumns.map(
        (col, idx) =>
          `${this.formatter.quoteColumn(col)} = ${this.formatter.formatLiteral(record.pkValues[idx] ?? null)}`,
      );
      await stream.write(
        `UPDATE ${quotedTable} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')};\n`,
      );
    });
  }

  async finalize(manifest: ExportManifest, signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('SQL dump cancelled before finalize');
    }
    const stream = this.stream;
    if (stream === null) return;

    const tail = this.formatter.finalizeStatements(
      manifest,
      this.options.serialColumns ?? [],
      this.beginOptions,
    );
    await stream.write(`\n${tail.join('\n')}\n`);
    await stream.close();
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
