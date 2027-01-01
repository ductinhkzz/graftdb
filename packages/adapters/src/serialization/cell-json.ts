import type { CellValue } from '@ghost-alpha/graftdb-contracts';

/**
 * JSON-safe tagged encoding for CellValue preserving `bigint` and `Uint8Array` losslessly.
 */
export function serializeCellForJson(value: CellValue): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') {
    return { graftType: 'bigint', value: value.toString() };
  }
  if (value instanceof Uint8Array) {
    return { graftType: 'bytes', base64: Buffer.from(value).toString('base64') };
  }
  if ('pgArray' in value) {
    return { graftType: 'pg_array', value: value.pgArray };
  }
  return { graftType: 'json', value: value.json };
}

export function deserializeCellFromJson(raw: unknown): CellValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const entries = new Map<string, unknown>(Object.entries(raw));
    const tag = entries.get('graftType');
    if (tag === 'bigint') {
      const value = entries.get('value');
      if (typeof value === 'string') return BigInt(value);
    }
    if (tag === 'bytes') {
      const base64 = entries.get('base64');
      if (typeof base64 === 'string') return new Uint8Array(Buffer.from(base64, 'base64'));
    }
    if (tag === 'pg_array') {
      const value = entries.get('value');
      if (Array.isArray(value)) return { pgArray: value };
    }
    if (tag === 'json') {
      return { json: entries.get('value') };
    }
    return { json: raw };
  }
  return { json: raw };
}

export function serializeRowForJsonl(
  columns: readonly string[],
  row: Readonly<Record<string, CellValue>>,
): string {
  const payload: Record<string, unknown> = {};
  for (const col of columns) {
    payload[col] = serializeCellForJson(row[col] ?? null);
  }
  return JSON.stringify(payload);
}
