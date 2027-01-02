import { describe, expect, it } from 'vitest';
import { asColumnName, asTableId } from '@ghost-alpha/graftdb-contracts';
import {
  compileMysqlFilter,
  formatMysqlLiteral,
  parseMysqlDatabaseName,
  quoteMysqlIdentifier,
  redactMysqlUrl,
  validateMysqlTargetSafety,
} from '../src/index.js';

describe('MySQL quote, URL redaction, and target safety', () => {
  it('escapes backticks safely in identifiers', () => {
    expect(quoteMysqlIdentifier('users')).toBe('`users`');
    expect(quoteMysqlIdentifier('weird`table')).toBe('`weird``table`');
  });

  it('extracts database name from MySQL URLs', () => {
    expect(parseMysqlDatabaseName('mysql://root:pass@127.0.0.1:3306/app_db')).toBe('app_db');
    expect(parseMysqlDatabaseName('mysql://root:pass@127.0.0.1:3306/')).toBeNull();
    expect(parseMysqlDatabaseName('not-a-url')).toBeNull();
  });

  it('redacts passwords and sensitive query parameters from MySQL URLs', () => {
    const redacted = redactMysqlUrl(
      'mysql://admin:supersecret@db.internal:3306/app?sslpassword=keypass&token=tok123&charset=utf8mb4',
    );
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('keypass');
    expect(redacted).not.toContain('tok123');
    expect(redacted).toContain('charset=utf8mb4');
  });

  it('rejects remote targets unless explicitly allowed and blocks loopback self-overwrite', () => {
    expect(
      validateMysqlTargetSafety(
        'mysql://root:p@localhost:3306/src',
        'mysql://root:p@127.0.0.1:3306/src',
        false,
      ).ok,
    ).toBe(false);
    expect(
      validateMysqlTargetSafety(
        'mysql://root:p@localhost:3306/src',
        'mysql://root:p@127.0.0.1:3306/dst',
        false,
      ).ok,
    ).toBe(true);
    expect(
      validateMysqlTargetSafety(
        'mysql://root:p@localhost:3306/src',
        'mysql://root:p@prod.db.internal:3306/dst',
        false,
      ).ok,
    ).toBe(false);
    expect(
      validateMysqlTargetSafety(
        'mysql://root:p@localhost:3306/src',
        'mysql://root:p@prod.db.internal:3306/dst',
        true,
      ).ok,
    ).toBe(true);
  });
});

describe('compileMysqlFilter & formatMysqlLiteral', () => {
  const tableId = asTableId('app_db.orders');
  const allowed = new Set([asColumnName('status'), asColumnName('amount'), asColumnName('note')]);

  it('compiles nested FilterExpr AST into parameterized ? SQL', () => {
    const res = compileMysqlFilter(
      {
        kind: 'and',
        predicates: [
          { kind: 'cmp', column: 'status', op: 'eq', value: 'paid' },
          { kind: 'in', column: 'amount', values: [10, 20] },
          { kind: 'nullCheck', column: 'note', isNull: false },
        ],
      },
      tableId,
      allowed,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.sql).toBe('(`status` = ?) AND (`amount` IN (?, ?)) AND (`note` IS NOT NULL)');
    expect(res.value.params).toEqual(['paid', 10, 20]);

    const ext = compileMysqlFilter(
      {
        kind: 'and',
        predicates: [
          { kind: 'like', column: 'note', pattern: '%acme%', caseInsensitive: true },
          { kind: 'between', column: 'amount', low: 5, high: 50, negated: true },
          { kind: 'not', predicate: { kind: 'in', column: 'status', values: ['void'] } },
        ],
      },
      tableId,
      allowed,
    );
    expect(ext.ok).toBe(true);
    if (ext.ok) {
      expect(ext.value.sql).toBe(
        '(LOWER(`note`) LIKE LOWER(?)) AND (`amount` NOT BETWEEN ? AND ?) AND (NOT (`status` IN (?)))',
      );
      expect(ext.value.params).toEqual(['%acme%', 5, 50, 'void']);
    }
  });

  it('rejects unknown column references (prevents SQLi)', () => {
    const res = compileMysqlFilter(
      { kind: 'cmp', column: 'status; DROP TABLE users;--', op: 'eq', value: 'paid' },
      tableId,
      allowed,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('FILTER_INVALID');
  });

  it('formats MySQL literals deterministically including escapes, blobs, booleans, and JSON', () => {
    expect(formatMysqlLiteral(null)).toBe('NULL');
    expect(formatMysqlLiteral(true)).toBe('1');
    expect(formatMysqlLiteral(false)).toBe('0');
    expect(formatMysqlLiteral(-0)).toBe('0');
    expect(formatMysqlLiteral(42n)).toBe('42');
    expect(formatMysqlLiteral("it's a \\test\nline\0end")).toBe("'it\\'s a \\\\test\\nline\\0end'");
    expect(formatMysqlLiteral(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))).toBe("X'DEADBEEF'");
    expect(formatMysqlLiteral({ json: { role: "o'brien" } })).toBe(
      `CAST('{"role":"o\\'brien"}' AS JSON)`,
    );
  });
});
