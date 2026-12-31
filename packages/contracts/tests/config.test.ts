import { describe, expect, it } from 'vitest';
import { FilterExprSchema, parseGraftConfig } from '../src/index.js';

describe('GraftConfigSchema', () => {
  it('accepts a valid env-referenced config with structured Filter AST', () => {
    const result = parseGraftConfig({
      version: 1,
      dialect: 'postgres',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      targetEnv: 'GRAFTDB_TARGET_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [
        {
          mode: 'sample',
          table: 'public.orders',
          limit: 50,
          orderBy: [{ column: 'created_at', direction: 'desc' }],
          where: {
            kind: 'and',
            predicates: [
              { kind: 'cmp', column: 'status', op: 'eq', value: 'paid' },
              { kind: 'nullCheck', column: 'deleted_at', isNull: true },
            ],
          },
        },
        { mode: 'full', table: 'public.plans' },
      ],
      virtualForeignKeys: [
        {
          fromTable: 'audit_logs',
          fromColumns: ['actor_id'],
          toTable: 'users',
          toColumns: ['id'],
          nullable: true,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.onUnbreakableCycle).toBe('error');
      expect(result.value.targets).toHaveLength(2);
    }
  });

  it('rejects inline database connection URIs and raw secrets', () => {
    const result = parseGraftConfig({
      version: 1,
      dialect: 'postgres',
      sourceEnv: 'postgres://user:pass@localhost:5432/prod',
      secretEnv: 'my-super-secret-value',
      targets: [{ mode: 'full', table: 'users' }],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFIG_VALIDATION');
      const paths = result.error.issues.map((i) => i.path);
      expect(paths).toContain('sourceEnv');
      expect(paths).toContain('secretEnv');
    }
  });

  it('rejects file: URLs and mismatched virtual FK arity', () => {
    const result = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'file:./prod.sqlite',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'full', table: 'users' }],
      virtualForeignKeys: [
        {
          fromTable: 'a',
          fromColumns: ['x', 'y'],
          toTable: 'b',
          toColumns: ['id'],
        },
      ],
    });

    expect(result.ok).toBe(false);
  });

  it('validates recursive FilterExpr AST and rejects SQL injection identifiers', () => {
    const bad = FilterExprSchema.safeParse({
      kind: 'cmp',
      column: 'id; DROP TABLE users; --',
      op: 'eq',
      value: 1,
    });
    expect(bad.success).toBe(false);
  });
});
