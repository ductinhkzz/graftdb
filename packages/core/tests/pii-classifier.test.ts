import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  makeTableId,
  type ColumnMeta,
  type NormalizedColumnType,
  type RawSchemaMetadata,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { classifySchemaPii, refinePiiWithSamples, tokenizeIdentifier } from '../src/index.js';

function col(
  name: string,
  normalizedType: NormalizedColumnType = 'string',
  isPrimaryKey = false,
): ColumnMeta {
  return {
    name: asColumnName(name),
    rawType: normalizedType,
    normalizedType,
    nullable: !isPrimaryKey,
    isPrimaryKey,
    primaryKeyOrdinal: isPrimaryKey ? 1 : 0,
    isUnique: isPrimaryKey,
    isGenerated: false,
    maxLength: null,
    defaultExpr: null,
  };
}

function table(name: string, columns: ColumnMeta[]): TableMeta {
  return {
    id: makeTableId('main', name),
    schema: 'main',
    name,
    columns,
    primaryKey: columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
    uniqueConstraints: [],
    foreignKeys: [],
  };
}

describe('PII classifier', () => {
  it('tokenizes snake_case, kebab-case, and camelCase identifiers cleanly', () => {
    expect(tokenizeIdentifier('customerPhoneNumber')).toEqual(['customer', 'phone', 'number']);
    expect(tokenizeIdentifier('ip-addr_v4')).toEqual(['ip', 'addr', 'v4']);
    expect(tokenizeIdentifier('APIKey')).toEqual(['api', 'key']);
  });

  it('detects common PII columns while ignoring booleans, product names, and surrogate PKs', () => {
    const schema: RawSchemaMetadata = {
      dialect: 'sqlite',
      capabilities: {
        kind: 'sqlite',
        supportsDeferrableConstraints: false,
        supportsWindowFunctions: true,
        supportsSerialSequences: true,
        maxBindParameters: 999,
      },
      tables: [
        table('users', [
          col('id', 'integer', true),
          col('email', 'string'),
          col('email_verified', 'boolean'),
          col('is_phone_confirmed', 'integer'),
          col('name', 'string'),
          col('phone_number', 'string'),
          col('ip_addr', 'string'),
        ]),
        table('products', [col('id', 'integer', true), col('name', 'string')]),
        table('billing', [col('id', 'integer', true), col('card_number', 'string')]),
      ],
    };

    const findings = classifySchemaPii(schema);
    const keyMap = new Map(findings.map((f) => [`${f.table}.${f.column}`, f.category]));

    expect(keyMap.get('main.users.email')).toBe('email');
    expect(keyMap.get('main.users.name')).toBe('full_name');
    expect(keyMap.get('main.users.phone_number')).toBe('phone');
    expect(keyMap.get('main.users.ip_addr')).toBe('ip_address');
    expect(keyMap.get('main.billing.card_number')).toBe('credit_card');

    expect(keyMap.has('main.users.id')).toBe(false);
    expect(keyMap.has('main.users.email_verified')).toBe(false);
    expect(keyMap.has('main.users.is_phone_confirmed')).toBe(false);
    expect(keyMap.has('main.products.name')).toBe(false);
  });

  it('boosts generic columns using bounded sample values without ReDoS', () => {
    const tableId = makeTableId('main', 'contacts');
    const samples = new Map([
      [asColumnName('raw_contact'), ['alex@example.test', 'maya@example.test', null]],
      [asColumnName('client_ip'), ['192.0.2.10', '198.51.100.4', '203.0.113.9']],
      [asColumnName('notes'), ['hello world', 'ordinary note', 'no sensitive data']],
    ]);

    const refined = refinePiiWithSamples([], tableId, samples);
    const byCol = new Map(refined.map((f) => [f.column, f]));

    expect(byCol.get(asColumnName('raw_contact'))?.category).toBe('email');
    expect(byCol.get(asColumnName('raw_contact'))?.confidence).toBe('high');
    expect(byCol.get(asColumnName('raw_contact'))?.source).toBe('sample');
    expect(byCol.get(asColumnName('client_ip'))?.category).toBe('ip_address');
    expect(byCol.has(asColumnName('notes'))).toBe(false);
  });

  it('guards timestamp/integer/status columns and still detects person names on join tables', () => {
    const schema: RawSchemaMetadata = {
      dialect: 'postgres',
      capabilities: {
        kind: 'postgres',
        supportsDeferrableConstraints: true,
        supportsWindowFunctions: true,
        supportsSerialSequences: true,
        maxBindParameters: 65_535,
      },
      tables: [
        table('users', [
          col('id', 'integer', true),
          col('email', 'string'),
          col('email_verified_at', 'datetime'),
          col('password_updated_at', 'unknown'),
          col('email_count', 'integer'),
          col('ip_version', 'integer'),
          col('email_status', 'string'),
          col('date_of_birth', 'date'),
        ]),
        table('org_members', [col('id', 'integer', true), col('full_name', 'string')]),
        table('company_employees', [col('id', 'integer', true), col('name', 'string')]),
      ],
    };

    const findings = classifySchemaPii(schema);
    const keyMap = new Map(findings.map((f) => [`${f.table}.${f.column}`, f.category]));

    expect(keyMap.get('main.users.email')).toBe('email');
    expect(keyMap.get('main.users.date_of_birth')).toBe('date_of_birth');
    expect(keyMap.get('main.org_members.full_name')).toBe('full_name');
    expect(keyMap.get('main.company_employees.name')).toBe('full_name');

    expect(keyMap.has('main.users.email_verified_at')).toBe(false);
    expect(keyMap.has('main.users.password_updated_at')).toBe(false);
    expect(keyMap.has('main.users.email_count')).toBe(false);
    expect(keyMap.has('main.users.ip_version')).toBe(false);
    expect(keyMap.has('main.users.email_status')).toBe(false);
  });

  it('detects nested PII paths inside sampled JSON/JSONB columns', () => {
    const tableId = makeTableId('public', 'events');
    const samples = new Map([
      [
        asColumnName('payload'),
        [
          { json: { actor: { email: 'alice@corp.example', phone: '+1-555-010-2000' } } },
          '{"meta":{"client_ip":"203.0.113.7"}}',
        ],
      ],
      [asColumnName('flags'), [{ json: { darkMode: true, count: 3 } }]],
    ]);

    const refined = refinePiiWithSamples([], tableId, samples);
    const payloadFinding = refined.find((f) => f.column === asColumnName('payload'));
    expect(payloadFinding?.confidence).toBe('high');
    expect(payloadFinding?.source).toBe('sample');
    expect(payloadFinding?.reason).toContain('Nested JSON PII paths detected:');
    expect(payloadFinding?.reason).toContain('$.actor.email');
    expect(refined.some((f) => f.column === asColumnName('flags'))).toBe(false);
  });
});
