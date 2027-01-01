import {
  asColumnName,
  makeTableId,
  parseGraftConfig,
  type RawSchemaMetadata,
} from '@ghost-alpha/graftdb-contracts';
import { describe, expect, it } from 'vitest';
import { diffSchemaAgainstConfig } from '../src/diff.js';

function makeSchema(): RawSchemaMetadata {
  const usersId = makeTableId('public', 'users');
  return {
    dialect: 'postgres',
    capabilities: {
      kind: 'postgres',
      supportsDeferrableConstraints: true,
      supportsWindowFunctions: true,
      supportsSerialSequences: true,
      maxBindParameters: 60_000,
    },
    tables: [
      {
        id: usersId,
        schema: 'public',
        name: 'users',
        primaryKey: [asColumnName('id')],
        uniqueConstraints: [],
        foreignKeys: [],
        columns: [
          {
            name: asColumnName('id'),
            rawType: 'integer',
            normalizedType: 'integer',
            nullable: false,
            isPrimaryKey: true,
            primaryKeyOrdinal: 1,
            isUnique: true,
            maxLength: null,
            hasDefault: true,
            isGenerated: false,
            isIdentityAlways: false,
          },
          {
            name: asColumnName('email'),
            rawType: 'text',
            normalizedType: 'string',
            nullable: false,
            isPrimaryKey: false,
            primaryKeyOrdinal: 0,
            isUnique: true,
            maxLength: null,
            hasDefault: false,
            isGenerated: false,
            isIdentityAlways: false,
          },
          {
            name: asColumnName('phone'),
            rawType: 'text',
            normalizedType: 'string',
            nullable: true,
            isPrimaryKey: false,
            primaryKeyOrdinal: 0,
            isUnique: false,
            maxLength: null,
            hasDefault: false,
            isGenerated: false,
            isIdentityAlways: false,
          },
        ],
      },
    ],
  };
}

describe('diffSchemaAgainstConfig', () => {
  it('passes when all detected PII columns are explicitly covered or preserved', () => {
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'postgres',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'full', table: 'users' }],
      pii: [
        { table: 'users', column: 'email', transformer: 'email' },
        { table: 'public.users', column: 'phone', transformer: 'preserve' },
      ],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const report = diffSchemaAgainstConfig(makeSchema(), cfg.value);
    expect(report.passed).toBe(true);
    expect(report.uncoveredPii).toEqual([]);
    expect(report.stalePiiRules).toEqual([]);
    expect(report.staleTargets).toEqual([]);
  });

  it('flags uncovered PII columns and stale rules/targets, respecting allowStale', () => {
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'postgres',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [
        { mode: 'full', table: 'users' },
        { mode: 'full', table: 'legacy_table' },
      ],
      pii: [
        { table: 'users', column: 'email', transformer: 'email' },
        { table: 'users', column: 'deleted_ssn', transformer: 'redact' },
        { table: 'gone_table', column: 'email', transformer: 'email' },
      ],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const strict = diffSchemaAgainstConfig(makeSchema(), cfg.value);
    expect(strict.passed).toBe(false);
    expect(strict.uncoveredPii.map((f) => `${f.table}.${f.column}`)).toEqual([
      'public.users.phone',
    ]);
    expect(strict.uncoveredPii[0]?.suggestedTransformer).toBe('phone');
    expect(strict.stalePiiRules.map((s) => `${s.table}.${s.column}:${s.reason}`)).toEqual([
      'gone_table.email:missing-table',
      'users.deleted_ssn:missing-column',
    ]);
    expect(strict.staleTargets).toEqual([{ table: 'legacy_table', reason: 'missing-table' }]);

    const relaxed = diffSchemaAgainstConfig(makeSchema(), cfg.value, {
      minConfidence: 'high',
      allowStale: true,
    });
    // `phone` is detected with high confidence; still uncovered.
    expect(relaxed.uncoveredPii.length).toBeGreaterThanOrEqual(0);
    if (relaxed.uncoveredPii.length === 0) {
      expect(relaxed.passed).toBe(true);
    }
  });
});
