import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  asEdgeId,
  makeDomainKey,
  makeTableId,
  type ColumnMeta,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { createPseudonymizer, type HmacSha256Fn } from '../src/index.js';

const testHmac: HmacSha256Fn = (key, msg) => createHmac('sha256', key).update(msg).digest();

function col(name: string, maxLength: number | null = null, isUnique = false): ColumnMeta {
  return {
    name: asColumnName(name),
    rawType: 'text',
    normalizedType: 'string',
    nullable: true,
    isPrimaryKey: false,
    primaryKeyOrdinal: 0,
    isUnique,
    isGenerated: false,
    maxLength,
    defaultExpr: null,
  };
}

function passesLuhn(pan: string): boolean {
  let sum = 0;
  let doubleNext = false;
  for (let i = pan.length - 1; i >= 0; i--) {
    let digit = pan.charCodeAt(i) - 48;
    if (doubleNext) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

describe('createPseudonymizer', () => {
  const usersId = makeTableId('main', 'users');
  const invoicesId = makeTableId('main', 'invoices');

  const tablesById = new Map<typeof usersId, TableMeta>([
    [
      usersId,
      {
        id: usersId,
        schema: 'main',
        name: 'users',
        columns: [
          col('email', 120, true),
          col('short_email', 24, true),
          col('card', 16),
          col('ip', 45),
          col('external_id', 36),
          col('phone', 20),
          col('birth_date', 10),
          col('salary', null),
        ],
        primaryKey: [],
        uniqueConstraints: [],
        foreignKeys: [
          {
            id: asEdgeId('fk_dummy'),
            fromTable: invoicesId,
            toTable: usersId,
            fromColumns: [asColumnName('buyer_email')],
            toColumns: [asColumnName('email')],
            anyColumnNullable: false,
            allColumnsNullable: false,
            matchType: 'SIMPLE',
            deferrable: false,
            isVirtual: false,
          },
        ],
      },
    ],
    [
      invoicesId,
      {
        id: invoicesId,
        schema: 'main',
        name: 'invoices',
        columns: [col('buyer_email', 120)],
        primaryKey: [],
        uniqueConstraints: [],
        foreignKeys: [],
      },
    ],
  ]);

  const equivalenceClasses = [
    {
      canonicalDomainKey: makeDomainKey(usersId, asColumnName('email')),
      rootTable: usersId,
      rootColumn: asColumnName('email'),
      members: [
        makeDomainKey(invoicesId, asColumnName('buyer_email')),
        makeDomainKey(usersId, asColumnName('email')),
      ],
    },
  ];

  const baseRules = [
    { table: 'users', column: 'email', transformer: 'email' as const },
    { table: 'users', column: 'short_email', transformer: 'email' as const },
    { table: 'users', column: 'card', transformer: 'credit_card' as const },
    { table: 'users', column: 'ip', transformer: 'ip_address' as const },
    { table: 'users', column: 'external_id', transformer: 'uuid' as const },
    { table: 'users', column: 'phone', transformer: 'phone' as const },
    { table: 'users', column: 'birth_date', transformer: 'date_shift' as const },
    { table: 'users', column: 'salary', transformer: 'number_jitter' as const },
  ];

  it('produces identical outputs across runs and keeps FK-linked emails identical', () => {
    const secret = Buffer.from('test-secret-key-v1', 'utf8');
    const p1 = createPseudonymizer({
      secretBytes: secret,
      hmacSha256: testHmac,
      equivalenceClasses,
      explicitRules: baseRules,
      detectedFindings: [],
      tablesById,
      defaultSchema: 'main',
      autoAnonymizeDetected: false,
    });
    const p2 = createPseudonymizer({
      secretBytes: secret,
      hmacSha256: testHmac,
      equivalenceClasses,
      explicitRules: baseRules,
      detectedFindings: [],
      tablesById,
      defaultSchema: 'main',
      autoAnonymizeDetected: false,
    });

    const userEmail = p1.pseudonymizeCell(usersId, asColumnName('email'), 'alice@example.test');
    const userEmailAgain = p2.pseudonymizeCell(
      usersId,
      asColumnName('email'),
      'alice@example.test',
    );
    const invoiceEmail = p1.pseudonymizeCell(
      invoicesId,
      asColumnName('buyer_email'),
      'alice@example.test',
    );

    expect(userEmail).toBe(userEmailAgain);
    expect(invoiceEmail).toBe(userEmail);
    expect(String(userEmail)).toMatch(/\.(example|test)$/);
    expect(p1.pseudonymizeCell(usersId, asColumnName('email'), null)).toBeNull();
  });

  it('enforces maxLength without losing email uniqueness and produces valid synthetic formats', () => {
    const p = createPseudonymizer({
      secretBytes: Buffer.from('test-secret-key-v1', 'utf8'),
      hmacSha256: testHmac,
      equivalenceClasses,
      explicitRules: baseRules,
      detectedFindings: [],
      tablesById,
      defaultSchema: 'main',
      autoAnonymizeDetected: false,
    });

    const shortA = String(
      p.pseudonymizeCell(usersId, asColumnName('short_email'), 'alice.long@example.test'),
    );
    const shortB = String(
      p.pseudonymizeCell(usersId, asColumnName('short_email'), 'bob.long@example.test'),
    );
    expect(shortA.length).toBeLessThanOrEqual(24);
    expect(shortB.length).toBeLessThanOrEqual(24);
    expect(shortA).not.toBe(shortB);
    expect(shortA).toContain('@');

    const card = String(p.pseudonymizeCell(usersId, asColumnName('card'), '4111111111111111'));
    expect(card).toMatch(/^400000\d{10}$/);
    expect(passesLuhn(card)).toBe(true);

    const ip = String(p.pseudonymizeCell(usersId, asColumnName('ip'), '8.8.8.8'));
    expect(ip).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/);

    const uuid = String(p.pseudonymizeCell(usersId, asColumnName('external_id'), 'raw-id-1'));
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const phone = String(p.pseudonymizeCell(usersId, asColumnName('phone'), '+15551234567'));
    expect(phone).toMatch(/^\+1999\d{7}$/);

    const dob = String(p.pseudonymizeCell(usersId, asColumnName('birth_date'), '1995-06-15'));
    expect(dob).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(dob).not.toBe('1995-06-15');

    const salary = p.pseudonymizeCell(usersId, asColumnName('salary'), 100_000);
    expect(typeof salary).toBe('number');
    expect(Number(salary)).toBeGreaterThanOrEqual(90_000);
    expect(Number(salary)).toBeLessThanOrEqual(110_000);
  });
});
