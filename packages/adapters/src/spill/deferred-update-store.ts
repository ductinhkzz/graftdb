import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  asColumnName,
  asTableId,
  type CellValue,
  type DeferredUpdateRecord,
} from '@ghost-alpha/graftdb-contracts';
import type { DeferredUpdateSpillStore } from '@ghost-alpha/graftdb-core';
import { deserializeCellFromJson, serializeCellForJson } from '../serialization/cell-json.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';

interface SerializedDeferredRecord {
  readonly table: string;
  readonly pkColumns: readonly string[];
  readonly pkValues: readonly unknown[];
  readonly fkUpdates: Readonly<Record<string, unknown>>;
}

function encodeRecord(record: DeferredUpdateRecord): string {
  const fkUpdates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record.fkUpdates)) {
    fkUpdates[key] = serializeCellForJson(value);
  }
  const serialized: SerializedDeferredRecord = {
    table: record.table,
    pkColumns: record.pkColumns,
    pkValues: record.pkValues.map(serializeCellForJson),
    fkUpdates,
  };
  return `${JSON.stringify(serialized)}\n`;
}

function decodeRecord(line: string): DeferredUpdateRecord | null {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const map = new Map<string, unknown>(Object.entries(parsed));
  const table = map.get('table');
  const pkColumns = map.get('pkColumns');
  const pkValues = map.get('pkValues');
  const fkUpdatesRaw = map.get('fkUpdates');
  if (
    typeof table !== 'string' ||
    !Array.isArray(pkColumns) ||
    !Array.isArray(pkValues) ||
    typeof fkUpdatesRaw !== 'object' ||
    fkUpdatesRaw === null
  ) {
    return null;
  }

  const decodedPkCols = pkColumns
    .filter((c): c is string => typeof c === 'string')
    .map(asColumnName);
  const decodedPkVals = pkValues.map(deserializeCellFromJson);
  const fkUpdates: Record<string, CellValue> = {};
  for (const [k, v] of Object.entries(fkUpdatesRaw)) {
    fkUpdates[k] = deserializeCellFromJson(v);
  }

  return {
    table: asTableId(table),
    pkColumns: decodedPkCols,
    pkValues: decodedPkVals,
    fkUpdates,
  };
}

/**
 * Bounded-memory store for Phase 2 deferred UPDATE records.
 * Keeps up to `maxInMemory` records in RAM and spills overflow to a `0o600` temp NDJSON file.
 */
export class FileBackedDeferredUpdateStore implements DeferredUpdateSpillStore {
  private readonly buffer: DeferredUpdateRecord[] = [];
  private spillPath: string | null = null;
  private spillStream: ReturnType<typeof createWriteStream> | null = null;
  private totalCount = 0;

  constructor(private readonly maxInMemory = 10_000) {}

  get count(): number {
    return this.totalCount;
  }

  get didSpill(): boolean {
    return this.spillPath !== null;
  }

  private async writeSpillLine(line: string): Promise<void> {
    const stream = this.spillStream;
    if (stream === null) return;
    if (!stream.write(line)) {
      await once(stream, 'drain');
    }
  }

  async append(record: DeferredUpdateRecord): Promise<void> {
    this.totalCount += 1;
    if (this.spillPath === null && this.buffer.length < this.maxInMemory) {
      this.buffer.push(record);
      return;
    }

    if (this.spillPath === null) {
      const path = join(tmpdir(), `graftdb-deferred-${randomBytes(8).toString('hex')}.ndjson`);
      const stream = createWriteStream(path, { encoding: 'utf8', mode: 0o600 });
      this.spillPath = path;
      this.spillStream = stream;

      const buffered = this.buffer.splice(0, this.buffer.length);
      await drainAsyncIterable(
        (async function* () {
          for (const existing of buffered) yield existing;
        })(),
        (existing) => this.writeSpillLine(encodeRecord(existing)),
      );
    }

    await this.writeSpillLine(encodeRecord(record));
  }

  private async closeSpillStream(): Promise<void> {
    const stream = this.spillStream;
    if (stream === null) return;
    this.spillStream = null;
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.end(() => resolve());
    });
  }

  async *iterate(): AsyncIterable<DeferredUpdateRecord> {
    if (this.spillPath === null) {
      for (const record of this.buffer) {
        yield record;
      }
      return;
    }

    await this.closeSpillStream();
    const stream = createReadStream(this.spillPath, { encoding: 'utf8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (line.trim().length === 0) continue;
        const record = decodeRecord(line);
        if (record !== null) {
          yield record;
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }

  async cleanup(): Promise<void> {
    this.buffer.length = 0;
    this.totalCount = 0;
    if (this.spillStream !== null) {
      this.spillStream.destroy();
      this.spillStream = null;
    }
    if (this.spillPath !== null) {
      const pathToDelete = this.spillPath;
      this.spillPath = null;
      await rm(pathToDelete, { force: true });
    }
  }
}
