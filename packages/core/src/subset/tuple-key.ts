import {
  asEncodedTupleKey,
  type CellValue,
  type EncodedTupleKey,
} from '@ghost-alpha/graftdb-contracts';

const HEX_DIGITS = '0123456789abcdef';

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    out += (HEX_DIGITS[b >> 4] ?? '0') + (HEX_DIGITS[b & 0x0f] ?? '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const len = Math.floor(hex.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Encodes any composite PK/FK tuple into an unambiguous, collision-free string key.
 * Format: `<typeTag><payloadLength>:<payload>` joined with `;` (no delimiter ambiguity).
 *
 * Guarantees:
 * - `["a|b", "c"]` !== `["a", "b|c"]`
 * - `[null]` !== `["null"]`
 * - `[1]` !== `["1"]`
 */
export function encodeTupleKey(values: readonly CellValue[]): EncodedTupleKey {
  let out = '';
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (i > 0) out += ';';
    if (value === null || value === undefined) {
      out += 'N0:';
    } else if (typeof value === 'boolean') {
      out += value ? 'B1:1' : 'B1:0';
    } else if (typeof value === 'bigint') {
      const s = value.toString();
      out += `G${s.length}:${s}`;
    } else if (typeof value === 'number') {
      const s = Object.is(value, -0) ? '0' : value.toString();
      out += `F${s.length}:${s}`;
    } else if (typeof value === 'string') {
      out += `S${value.length}:${value}`;
    } else if (value instanceof Uint8Array) {
      const hex = bytesToHex(value);
      out += `X${hex.length}:${hex}`;
    } else if ('pgArray' in value) {
      const json = JSON.stringify(value.pgArray) ?? '[]';
      out += `A${json.length}:${json}`;
    } else {
      const json = JSON.stringify(value.json) ?? 'null';
      out += `J${json.length}:${json}`;
    }
  }
  return asEncodedTupleKey(out);
}

/** Decodes a key produced by `encodeTupleKey` back into typed `CellValue` elements. */
export function decodeTupleKey(key: EncodedTupleKey): CellValue[] {
  if (key.length === 0) return [];
  const result: CellValue[] = [];
  let pos = 0;

  while (pos < key.length) {
    const tag = key[pos];
    pos += 1;
    const colonIdx = key.indexOf(':', pos);
    if (tag === undefined || colonIdx === -1) {
      throw new Error(`Malformed encoded tuple key at position ${pos - 1}`);
    }
    const lenStr = key.slice(pos, colonIdx);
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(len) || len < 0 || String(len) !== lenStr) {
      throw new Error(`Invalid length prefix "${lenStr}" in tuple key`);
    }
    pos = colonIdx + 1;
    if (pos + len > key.length) {
      throw new Error(`Truncated payload in tuple key at position ${pos}`);
    }
    const payload = key.slice(pos, pos + len);
    pos += len;

    switch (tag) {
      case 'N':
        result.push(null);
        break;
      case 'B':
        result.push(payload === '1');
        break;
      case 'G':
        result.push(BigInt(payload));
        break;
      case 'F':
        result.push(Number(payload));
        break;
      case 'S':
        result.push(payload);
        break;
      case 'X':
        result.push(hexToBytes(payload));
        break;
      case 'A':
        result.push({ pgArray: JSON.parse(payload) as readonly unknown[] });
        break;
      case 'J':
        result.push({ json: JSON.parse(payload) });
        break;
      default:
        throw new Error(`Unknown tuple key tag "${tag}"`);
    }

    if (pos < key.length) {
      if (key[pos] !== ';') {
        throw new Error(`Expected delimiter ";" at position ${pos}`);
      }
      pos += 1;
    }
  }

  return result;
}
