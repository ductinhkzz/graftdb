import { describe, expect, it } from 'vitest';
import { asColumnName, makeTableId } from '@ghost-alpha/graftdb-contracts';
import {
  compilePgFilter,
  formatPgLiteral,
  redactPgUrl,
  validatePostgresTargetSafety,
} from '../src/index.js';

describe('PostgreSQL helpers & Filter AST compiler', () => {
  it('compiles recursive FilterExpr AST with sequential $1..$N parameters and rejects unknown cols', () => {
    const tableId = makeTableId('public', 'orders');
    const allowed = new Set([
      asColumnName('status'),
      asColumnName('total'),
      asColumnName('deleted_at'),
    ]);

    const compiled = compilePgFilter(
      {
        kind: 'and',
        predicates: [
          { kind: 'cmp', column: 'status', op: 'eq', value: 'paid' },
          { kind: 'in', column: 'total', values: [10, 20] },
          { kind: 'nullCheck', column: 'deleted_at', isNull: true },
        ],
      },
      tableId,
      allowed,
    );

    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.value.sql).toBe(
        '("status" = $1) AND ("total" IN ($2, $3)) AND ("deleted_at" IS NULL)',
      );
      expect(compiled.value.params).toEqual(['paid', 10, 20]);
      expect(compiled.value.nextParamIndex).toBe(4);
    }

    const bad = compilePgFilter(
      { kind: 'cmp', column: 'evil_col', op: 'eq', value: '1' },
      tableId,
      allowed,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('FILTER_INVALID');

    const extended = compilePgFilter(
      {
        kind: 'and',
        predicates: [
          { kind: 'like', column: 'status', pattern: 'fail%', caseInsensitive: true },
          { kind: 'in', column: 'status', values: ['draft'], negated: true },
          { kind: 'between', column: 'total', low: 10, high: 99 },
          { kind: 'not', predicate: { kind: 'nullCheck', column: 'deleted_at', isNull: true } },
        ],
      },
      tableId,
      allowed,
    );
    expect(extended.ok).toBe(true);
    if (extended.ok) {
      expect(extended.value.sql).toBe(
        '("status" ILIKE $1) AND ("status" NOT IN ($2)) AND ("total" BETWEEN $3 AND $4) AND (NOT ("deleted_at" IS NULL))',
      );
      expect(extended.value.params).toEqual(['fail%', 'draft', 10, 99]);
    }
  });

  it('redacts passwords and sensitive query params in PostgreSQL connection strings', () => {
    expect(redactPgUrl('postgres://admin:supersecret@db.internal:5432/prod')).toBe(
      'postgres://admin:***@db.internal:5432/prod',
    );
    expect(
      redactPgUrl(
        'postgres://admin@db.internal:5432/prod?sslpassword=abc&sslkey=/tmp/key&token=xyz&sslmode=require',
      ),
    ).toBe(
      'postgres://admin@db.internal:5432/prod?sslpassword=***&sslkey=***&token=***&sslmode=require',
    );
    expect(redactPgUrl('not-a-url')).toBe('[redacted-postgres-url]');
  });

  it('enforces local-only target safety guard and blocks loopback alias self-overwrite', () => {
    const src = 'postgres://user:pass@127.0.0.1:5432/app_source';
    const localTarget = 'postgres://user:pass@localhost:5432/app_dev';
    const remoteTarget = 'postgres://user:pass@prod.example.test:5432/app';

    expect(validatePostgresTargetSafety(src, localTarget, false).ok).toBe(true);
    expect(validatePostgresTargetSafety(src, src, false).ok).toBe(false);
    expect(
      validatePostgresTargetSafety(src, 'postgres://user:pass@LOCALHOST:5432/app_source', false).ok,
    ).toBe(false);
    expect(
      validatePostgresTargetSafety(src, 'postgres://user:pass@[::1]:5432/app_source', false).ok,
    ).toBe(false);

    const sameHostDiffCase = validatePostgresTargetSafety(
      'postgres://user:pass@localhost:5432/app_source',
      'postgres://user:pass@LOCALHOST:5432/app_source',
      false,
    );
    expect(sameHostDiffCase.ok).toBe(false);

    const blockedRemote = validatePostgresTargetSafety(src, remoteTarget, false);
    expect(blockedRemote.ok).toBe(false);
    if (!blockedRemote.ok) expect(blockedRemote.error.code).toBe('TARGET_UNSAFE');

    expect(validatePostgresTargetSafety(src, remoteTarget, true).ok).toBe(true);
  });

  it('formats PostgreSQL literals safely including escapes, jsonb, and bytea', () => {
    expect(formatPgLiteral(null)).toBe('NULL');
    expect(formatPgLiteral(true)).toBe('TRUE');
    expect(formatPgLiteral("O'Brien")).toBe("'O''Brien'");
    expect(formatPgLiteral('line1\nline2')).toBe("E'line1\\nline2'");
    expect(formatPgLiteral(new Uint8Array([0xde, 0xad]))).toBe("decode('dead', 'hex')");
    expect(formatPgLiteral({ json: { role: 'admin' } })).toBe('\'{"role":"admin"}\'::jsonb');
    expect(() => formatPgLiteral('bad\0value')).toThrow(/NUL/);
  });
});
