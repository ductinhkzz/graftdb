import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  asEdgeId,
  makeDomainKey,
  makeTableId,
  type ColumnMeta,
  type TableId,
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

  it('handles numeric/bigint strings, epoch DOBs, constant transformer, unique collision safety, min(maxLength), and drift warnings', () => {
    const aId = makeTableId('public', 'accounts');
    const bId = makeTableId('public', 'audit_accounts');
    const map = new Map<TableId, TableMeta>([
      [
        aId,
        {
          id: aId,
          schema: 'public',
          name: 'accounts',
          columns: [
            col('email', 255, true),
            col('ssn', 32, true),
            col('phone', 20, true),
            col('ip', 45, true),
            col('password_hash', 100),
            col('balance', null),
            col('big_balance', null),
            col('dob_epoch', null),
          ],
          primaryKey: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
      [
        bId,
        {
          id: bId,
          schema: 'public',
          name: 'audit_accounts',
          columns: [col('email', 24, false)],
          primaryKey: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
    ]);

    const eq = [
      {
        canonicalDomainKey: makeDomainKey(aId, asColumnName('email')),
        rootTable: aId,
        rootColumn: asColumnName('email'),
        members: [
          makeDomainKey(aId, asColumnName('email')),
          makeDomainKey(bId, asColumnName('email')),
        ],
      },
    ];

    const p = createPseudonymizer({
      secretBytes: Buffer.from('p0-secret-key-bytes-1234', 'utf8'),
      hmacSha256: testHmac,
      equivalenceClasses: eq,
      explicitRules: [
        { table: 'public.accounts', column: 'email', transformer: 'email' },
        { table: 'public.accounts', column: 'ssn', transformer: 'redact' },
        { table: 'public.accounts', column: 'phone', transformer: 'phone' },
        { table: 'public.accounts', column: 'ip', transformer: 'ip_address' },
        {
          table: 'public.accounts',
          column: 'password_hash',
          transformer: 'constant',
          value: '$2b$10$devhash',
        },
        { table: 'public.accounts', column: 'balance', transformer: 'number_jitter' },
        { table: 'public.accounts', column: 'big_balance', transformer: 'number_jitter' },
        { table: 'public.accounts', column: 'dob_epoch', transformer: 'date_shift' },
        { table: 'public.missing_table', column: 'email', transformer: 'email' },
        { table: 'public.accounts', column: 'renamed_col', transformer: 'phone' },
      ],
      detectedFindings: [],
      tablesById: map,
      defaultSchema: 'public',
      autoAnonymizeDetected: false,
    });

    // FK equivalence class uses min(maxLength) = 24 for both columns
    const emailA = String(
      p.pseudonymizeCell(aId, asColumnName('email'), 'alice.very.long@example.test'),
    );
    const emailB = String(
      p.pseudonymizeCell(bId, asColumnName('email'), 'alice.very.long@example.test'),
    );
    expect(emailA).toBe(emailB);
    expect(emailA.length).toBeLessThanOrEqual(24);

    // UNIQUE redact/phone/ip are distinct for distinct inputs
    expect(p.pseudonymizeCell(aId, asColumnName('ssn'), '111-11-1111')).not.toBe(
      p.pseudonymizeCell(aId, asColumnName('ssn'), '222-22-2222'),
    );
    expect(String(p.pseudonymizeCell(aId, asColumnName('phone'), '+15550001111'))).toMatch(
      /^\+19\d{10}$/,
    );
    expect(String(p.pseudonymizeCell(aId, asColumnName('ip'), '1.2.3.4'))).toMatch(/^2001:db8:/);

    // Constant transformer
    expect(p.pseudonymizeCell(aId, asColumnName('password_hash'), 'real-bcrypt')).toBe(
      '$2b$10$devhash',
    );

    // PG NUMERIC / BIGINT strings jitter instead of leaking unchanged
    const numeric = String(p.pseudonymizeCell(aId, asColumnName('balance'), '125000.50'));
    expect(numeric).toMatch(/^\d+\.\d{2}$/);
    expect(numeric).not.toBe('125000.50');
    const big = String(p.pseudonymizeCell(aId, asColumnName('big_balance'), '9007199254740993'));
    expect(big).toMatch(/^\d+$/);
    expect(big).not.toBe('9007199254740993');

    // Epoch number shifts deterministically
    const dobEpoch = p.pseudonymizeCell(aId, asColumnName('dob_epoch'), 803_174_400);
    expect(typeof dobEpoch).toBe('number');
    expect(dobEpoch).not.toBe(803_174_400);

    // Schema drift warnings emitted for unknown table/column
    expect(p.warnings.some((w) => w.includes('missing_table'))).toBe(true);
    expect(p.warnings.some((w) => w.includes('renamed_col'))).toBe(true);
  });

  it('masks nested JSON/JSONB paths and JSON strings deterministically while preserving untouched keys', () => {
    const uId = makeTableId('public', 'users');
    const tables = new Map<TableId, TableMeta>([
      [
        uId,
        {
          id: uId,
          schema: 'public',
          name: 'users',
          columns: [col('metadata', null), col('raw_json_text', null)],
          primaryKey: [],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
    ]);
    const rules = [
      {
        table: 'public.users',
        column: 'metadata',
        transformer: 'json_mask' as const,
        jsonPaths: [
          { path: '$.customer.email', transformer: 'email' as const },
          { path: '$.items[*].phone', transformer: 'phone' as const },
          { path: '$..token', transformer: 'constant' as const, value: 'masked_tok' },
        ],
      },
      {
        table: 'public.users',
        column: 'raw_json_text',
        transformer: 'json_mask' as const,
        jsonPaths: [{ path: '$.email', transformer: 'email' as const }],
      },
    ];

    const p = createPseudonymizer({
      secretBytes: Buffer.from('json-mask-secret-v1', 'utf8'),
      hmacSha256: testHmac,
      equivalenceClasses: [],
      explicitRules: rules,
      detectedFindings: [],
      tablesById: tables,
      defaultSchema: 'public',
      autoAnonymizeDetected: false,
    });

    const inputObj = {
      tier: 'enterprise',
      customer: { email: 'vip.canary@example.test', plan: 'pro' },
      items: [
        { sku: 'A', phone: '+15551112222' },
        { sku: 'B', phone: '+15553334444', nested: { token: 'sk_live_secret' } },
      ],
    };
    const out = p.pseudonymizeCell(uId, asColumnName('metadata'), { json: inputObj });
    expect(typeof out === 'object' && out !== null && 'json' in out).toBe(true);
    if (typeof out === 'object' && out !== null && 'json' in out) {
      const jsonText = JSON.stringify(out.json);
      expect(jsonText).not.toContain('vip.canary@example.test');
      expect(jsonText).not.toContain('+15551112222');
      expect(jsonText).not.toContain('+15553334444');
      expect(jsonText).not.toContain('sk_live_secret');
      expect(jsonText).toContain('masked_tok');
      expect(jsonText).toContain('"tier":"enterprise"');
      expect(jsonText).toContain('"plan":"pro"');
    }

    const outStr = String(
      p.pseudonymizeCell(
        uId,
        asColumnName('raw_json_text'),
        JSON.stringify({ email: 'text.canary@example.test', note: 'keep' }),
      ),
    );
    expect(outStr).not.toContain('text.canary@example.test');
    expect(outStr).toContain('"note":"keep"');
  });
});
