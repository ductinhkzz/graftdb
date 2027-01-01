import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import type {
  ColumnName,
  DeferredUpdateRecord,
  ExportManifest,
  RowRecord,
  TableId,
} from '@ghost-alpha/graftdb-contracts';
import type { AbortSignalLike, ExportSink } from '@ghost-alpha/graftdb-core';
import { drainAsyncIterable } from '../serialization/async-drain.js';
import { serializeCellForJson, serializeRowForJsonl } from '../serialization/cell-json.js';

function safeFileName(tableId: TableId): string {
  return `${tableId.replaceAll(/[^A-Za-z0-9._-]/g, '_')}.jsonl`;
}

async function writeWithHash(
  stream: WriteStream,
  hash: ReturnType<typeof createHash>,
  chunk: string,
): Promise<void> {
  hash.update(chunk);
  if (!stream.write(chunk)) {
    await once(stream, 'drain');
  }
}

function closeStream(stream: WriteStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.once('error', reject);
    stream.end(() => resolve());
  });
}

interface OpenFileState {
  readonly fileName: string;
  readonly stream: WriteStream;
  readonly hash: ReturnType<typeof createHash>;
}

/**
 * Deterministic JSONL directory export sink.
 * Writes into a staging directory swapped atomically on `finalize()` with per-file SHA-256 checksums
 * and zero wall-clock timestamps or secrets in `manifest.json`.
 */
export class JsonlSink implements ExportSink {
  private readonly stagingDir: string;
  private readonly files = new Map<TableId, OpenFileState>();
  private readonly fileChecksums: Record<string, string> = {};
  private closed = false;

  constructor(private readonly outputDir: string) {
    this.stagingDir = `${outputDir}.tmp-${randomBytes(6).toString('hex')}`;
  }

  async begin(_insertionOrder: readonly TableId[], signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('JSONL export cancelled before begin');
    }
    await mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
  }

  private getOrOpenTableFile(table: TableId): OpenFileState {
    const existing = this.files.get(table);
    if (existing !== undefined) return existing;
    const fileName = safeFileName(table);
    const stream = createWriteStream(join(this.stagingDir, fileName), {
      encoding: 'utf8',
      mode: 0o600,
    });
    const state: OpenFileState = {
      fileName,
      stream,
      hash: createHash('sha256'),
    };
    this.files.set(table, state);
    return state;
  }

  async writeTableBatch(
    table: TableId,
    columns: readonly ColumnName[],
    rows: readonly RowRecord[],
    signal: AbortSignalLike,
  ): Promise<void> {
    if (signal.aborted) {
      throw new Error('JSONL export cancelled during table export');
    }
    if (rows.length === 0) return;

    const state = this.getOrOpenTableFile(table);
    let chunk = '';
    for (const row of rows) {
      chunk += `${serializeRowForJsonl(columns, row)}\n`;
    }
    await writeWithHash(state.stream, state.hash, chunk);
  }

  async writeDeferredUpdates(
    updates: AsyncIterable<DeferredUpdateRecord>,
    signal: AbortSignalLike,
  ): Promise<void> {
    const fileName = 'deferred-updates.jsonl';
    const stream = createWriteStream(join(this.stagingDir, fileName), {
      encoding: 'utf8',
      mode: 0o600,
    });
    const hash = createHash('sha256');
    let wroteAny = false;

    try {
      await drainAsyncIterable(updates, async (record) => {
        if (signal.aborted) {
          throw new Error('JSONL export cancelled during deferred updates');
        }
        wroteAny = true;
        const fkUpdates: Record<string, unknown> = {};
        for (const [col, value] of Object.entries(record.fkUpdates)) {
          fkUpdates[col] = serializeCellForJson(value);
        }
        const line = `${JSON.stringify({
          table: record.table,
          pkColumns: record.pkColumns,
          pkValues: record.pkValues.map(serializeCellForJson),
          fkUpdates,
        })}\n`;
        await writeWithHash(stream, hash, line);
      });
      await closeStream(stream);
      if (wroteAny) {
        this.fileChecksums[fileName] = hash.digest('hex');
      } else {
        await rm(join(this.stagingDir, fileName), { force: true });
      }
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  async finalize(manifest: ExportManifest, signal: AbortSignalLike): Promise<void> {
    if (signal.aborted) {
      throw new Error('JSONL export cancelled before finalize');
    }

    const closing = [...this.files.values()].map(async (state) => {
      await closeStream(state.stream);
      this.fileChecksums[state.fileName] = state.hash.digest('hex');
    });
    await Promise.all(closing);
    this.closed = true;

    // Sort checksum keys for deterministic manifest.json byte output.
    const sortedChecksums: Record<string, string> = {};
    for (const key of Object.keys(this.fileChecksums).toSorted()) {
      const value = this.fileChecksums[key];
      if (value !== undefined) sortedChecksums[key] = value;
    }

    const manifestPayload = {
      version: 1,
      totalRows: manifest.totalRows,
      deferredUpdateCount: manifest.deferredUpdateCount,
      insertionOrder: manifest.insertionOrder,
      tableRowCounts: manifest.tableRowCounts,
      sha256: sortedChecksums,
    };

    await writeFile(
      join(this.stagingDir, 'manifest.json'),
      `${JSON.stringify(manifestPayload, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );

    // Atomic backup-and-swap so a failed rename never destroys the previous export.
    const hadPrevious = existsSync(this.outputDir);
    const backupDir = `${this.outputDir}.bak-${randomBytes(6).toString('hex')}`;
    if (hadPrevious) {
      await rename(this.outputDir, backupDir);
    }
    try {
      await rename(this.stagingDir, this.outputDir);
    } catch (error) {
      if (hadPrevious) {
        await rename(backupDir, this.outputDir);
      }
      throw error;
    }
    if (hadPrevious) {
      await rm(backupDir, { recursive: true, force: true });
    }
  }

  async abort(_reason: unknown): Promise<void> {
    if (!this.closed) {
      for (const state of this.files.values()) {
        state.stream.destroy();
      }
      this.closed = true;
    }
    await rm(this.stagingDir, { recursive: true, force: true });
  }
}
