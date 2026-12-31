import { describe, expect, it } from 'vitest';
import { decodeTupleKey, encodeTupleKey } from '../src/index.js';

describe('tuple-key encoding', () => {
  it('prevents delimiter and type collisions across composite tuples', () => {
    expect(encodeTupleKey(['a;b', 'c'])).not.toBe(encodeTupleKey(['a', 'b;c']));
    expect(encodeTupleKey(['a:b', 'c'])).not.toBe(encodeTupleKey(['a', 'b:c']));
    expect(encodeTupleKey([null])).not.toBe(encodeTupleKey(['null']));
    expect(encodeTupleKey([1])).not.toBe(encodeTupleKey(['1']));
    expect(encodeTupleKey([true])).not.toBe(encodeTupleKey([1]));
  });

  it('round-trips every supported CellValue variant losslessly', () => {
    const bytes = new Uint8Array([0x00, 0x7f, 0xff]);
    const input = [
      null,
      true,
      false,
      42,
      -3.14,
      9007199254740993n,
      'hello;world:1',
      bytes,
      { json: { a: [1, 2] } },
    ] as const;
    const encoded = encodeTupleKey(input);
    const decoded = decodeTupleKey(encoded);
    expect(decoded).toEqual([
      null,
      true,
      false,
      42,
      -3.14,
      9007199254740993n,
      'hello;world:1',
      bytes,
      { json: { a: [1, 2] } },
    ]);
  });
});
