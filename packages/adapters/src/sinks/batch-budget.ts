import type { CellValue, ColumnName, RowRecord } from '@ghost-alpha/graftdb-contracts';

/** Conservative default payload byte ceiling per multi-row INSERT/UPDATE query (4 MiB). */
export const DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024;

/**
 * Estimates the serialized SQL/parameter payload size (in bytes) of a single cell.
 * Deliberately over-estimates multi-byte UTF-8 and JSON escaping so queries stay safely
 * below database limits such as MySQL `max_allowed_packet` and V8 string caps.
 */
export function estimateCellBytes(value: CellValue): number {
  if (value === null) return 4;
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'bigint') {
    return 16;
  }
  if (typeof value === 'string') {
    return value.length * 2 + 16;
  }
  if (value instanceof Uint8Array) {
    return value.byteLength * 2 + 16;
  }
  if ('pgArray' in value) {
    const serialized = JSON.stringify(value.pgArray);
    return (serialized?.length ?? 4) * 2 + 16;
  }
  const serialized = JSON.stringify(value.json);
  return (serialized?.length ?? 4) * 2 + 16;
}

/** Estimates total payload bytes for a single row across the target columns. */
function estimateRowBytes(row: RowRecord, columns: readonly ColumnName[]): number {
  let bytes = 32;
  for (const col of columns) {
    bytes += estimateCellBytes(row[col] ?? null);
  }
  return bytes;
}

/**
 * Partitions rows into contiguous batches respecting both parameter count (`maxParams`)
 * and estimated serialized byte budget (`maxBytes`). Always emits at least one row per
 * batch even if a single row exceeds `maxBytes`.
 */
export function splitRowsByBudget(
  rows: readonly RowRecord[],
  columns: readonly ColumnName[],
  maxParams: number,
  maxBytes: number = DEFAULT_MAX_BATCH_BYTES,
): readonly (readonly RowRecord[])[] {
  if (rows.length === 0 || columns.length === 0) return [];
  const maxRowsByParams = Math.max(1, Math.floor(maxParams / columns.length));
  const effectiveMaxBytes = Math.max(1, maxBytes);

  const chunks: RowRecord[][] = [];
  let current: RowRecord[] = [];
  let currentBytes = 0;

  for (const row of rows) {
    const rowBytes = estimateRowBytes(row, columns);
    const exceedsParams = current.length >= maxRowsByParams;
    const exceedsBytes = current.length > 0 && currentBytes + rowBytes > effectiveMaxBytes;
    if (exceedsParams || exceedsBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(row);
    currentBytes += rowBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}
