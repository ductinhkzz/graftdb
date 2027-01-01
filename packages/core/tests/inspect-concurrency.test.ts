import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  makeTableId,
  ok,
  type DialectCapabilities,
  type RawSchemaMetadata,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { inspectSchema, type SchemaIntrospector } from '../src/index.js';

const CAPS: DialectCapabilities = {
  kind: 'postgres',
  supportsDeferrableConstraints: true,
  supportsWindowFunctions: true,
  supportsSerialSequences: true,
  maxBindParameters: 65_535,
};

function makeTables(count: number): TableMeta[] {
  return Array.from({ length: count }, (_, idx) => {
    const name = `t_${idx}`;
    return {
      id: makeTableId('public', name),
      schema: 'public',
      name,
      columns: [
        {
          name: asColumnName('id'),
          rawType: 'integer',
          normalizedType: 'integer',
          nullable: false,
          isPrimaryKey: true,
          primaryKeyOrdinal: 1,
          isUnique: true,
          isGenerated: false,
          maxLength: null,
          defaultExpr: null,
        },
        {
          name: asColumnName('payload'),
          rawType: 'text',
          normalizedType: 'string',
          nullable: true,
          isPrimaryKey: false,
          primaryKeyOrdinal: 0,
          isUnique: false,
          isGenerated: false,
          maxLength: null,
          defaultExpr: null,
        },
      ],
      primaryKey: [asColumnName('id')],
      uniqueConstraints: [],
      foreignKeys: [],
    };
  });
}

describe('inspectSchema bounded sampling', () => {
  it('bounds concurrent sampleColumnValues calls and handles NaN sampleLimit', async () => {
    const schema: RawSchemaMetadata = {
      dialect: 'postgres',
      capabilities: CAPS,
      tables: makeTables(16),
    };

    let inFlight = 0;
    let maxInFlight = 0;
    const seenLimits: number[] = [];

    const introspector: SchemaIntrospector = {
      capabilities: CAPS,
      async introspect() {
        return ok(schema);
      },
      async sampleColumnValues(_table, cols, limit) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seenLimits.push(limit);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return ok(new Map(cols.map((col) => [col, []])));
      },
      async close() {},
    };

    const result = await inspectSchema(
      { introspector },
      { samplePii: true, sampleLimit: Number.NaN, sampleConcurrency: 3 },
      new AbortController().signal,
    );

    expect(result.ok).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(1);
    expect(seenLimits.every((n) => n === 20)).toBe(true);
  });
});
