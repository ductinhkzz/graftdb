import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  asEdgeId,
  makeTableId,
  type ColumnMeta,
  type DialectCapabilities,
  type ForeignKeyEdge,
  type MatchType,
  type NormalizedColumnType,
  type RawSchemaMetadata,
  type TableMeta,
} from '@ghost-alpha/graftdb-contracts';
import { planSchema } from '../src/index.js';

const SQLITE_CAPS: DialectCapabilities = {
  kind: 'sqlite',
  supportsDeferrableConstraints: false,
  supportsWindowFunctions: true,
  supportsSerialSequences: true,
  maxBindParameters: 999,
};

const PG_CAPS: DialectCapabilities = {
  kind: 'postgres',
  supportsDeferrableConstraints: true,
  supportsWindowFunctions: true,
  supportsSerialSequences: true,
  maxBindParameters: 65_535,
};

function col(
  name: string,
  opts: {
    type?: NormalizedColumnType;
    nullable?: boolean;
    pk?: number;
    unique?: boolean;
  } = {},
): ColumnMeta {
  const pkOrdinal = opts.pk ?? 0;
  return {
    name: asColumnName(name),
    rawType: opts.type ?? 'integer',
    normalizedType: opts.type ?? 'integer',
    nullable: opts.nullable ?? pkOrdinal === 0,
    isPrimaryKey: pkOrdinal > 0,
    primaryKeyOrdinal: pkOrdinal,
    isUnique: opts.unique ?? pkOrdinal > 0,
    isGenerated: false,
    maxLength: null,
    defaultExpr: null,
  };
}

function fk(
  id: string,
  from: string,
  fromCols: string[],
  to: string,
  toCols: string[],
  opts: {
    anyNullable?: boolean;
    allNullable?: boolean;
    matchType?: MatchType;
    deferrable?: boolean;
  } = {},
): ForeignKeyEdge {
  return {
    id: asEdgeId(id),
    fromTable: makeTableId('main', from),
    toTable: makeTableId('main', to),
    fromColumns: fromCols.map(asColumnName),
    toColumns: toCols.map(asColumnName),
    anyColumnNullable: opts.anyNullable ?? false,
    allColumnsNullable: opts.allNullable ?? false,
    matchType: opts.matchType ?? 'SIMPLE',
    deferrable: opts.deferrable ?? false,
    isVirtual: false,
  };
}

function table(name: string, columns: ColumnMeta[], foreignKeys: ForeignKeyEdge[] = []): TableMeta {
  return {
    id: makeTableId('main', name),
    schema: 'main',
    name,
    columns,
    primaryKey: columns
      .filter((c) => c.isPrimaryKey)
      .toSorted((a, b) => a.primaryKeyOrdinal - b.primaryKeyOrdinal)
      .map((c) => c.name),
    uniqueConstraints: [],
    foreignKeys,
  };
}

function makeSchema(
  tables: TableMeta[],
  capabilities: DialectCapabilities = SQLITE_CAPS,
): RawSchemaMetadata {
  return {
    dialect: capabilities.kind,
    capabilities,
    tables,
  };
}

describe('planSchema', () => {
  it('orders DAG parents before children deterministically regardless of input order', () => {
    const tUsers = table('users', [col('id', { pk: 1 })]);
    const tOrders = table(
      'orders',
      [col('id', { pk: 1 }), col('user_id', { nullable: false })],
      [fk('fk_orders_user', 'orders', ['user_id'], 'users', ['id'])],
    );
    const tItems = table(
      'order_items',
      [col('id', { pk: 1 }), col('order_id', { nullable: false })],
      [fk('fk_items_order', 'order_items', ['order_id'], 'orders', ['id'])],
    );

    const planA = planSchema(makeSchema([tItems, tOrders, tUsers]));
    const planB = planSchema(makeSchema([tUsers, tItems, tOrders]));

    expect(planA.ok).toBe(true);
    expect(planB.ok).toBe(true);
    if (planA.ok && planB.ok) {
      expect(planA.value.insertionOrder).toEqual(['main.users', 'main.orders', 'main.order_items']);
      expect(planB.value.insertionOrder).toEqual(planA.value.insertionOrder);
      expect(planA.value.deferredEdges).toEqual([]);
    }
  });

  it('breaks self-referential nullable FK via two-phase NULL-then-UPDATE', () => {
    const categories = table(
      'categories',
      [col('id', { pk: 1 }), col('parent_id', { nullable: true })],
      [
        fk('fk_cat_parent', 'categories', ['parent_id'], 'categories', ['id'], {
          anyNullable: true,
          allNullable: true,
        }),
      ],
    );

    const result = planSchema(makeSchema([categories]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.sccs[0]?.isCyclic).toBe(true);
      expect(result.value.sccs[0]?.hasSelfLoop).toBe(true);
      expect(result.value.resolvedSccs[0]?.strategy).toBe('two-phase-null-update');
      expect(result.value.deferredEdges).toHaveLength(1);
      expect(result.value.deferredEdges[0]?.nullableColumnsToDefer).toEqual(['parent_id']);
    }
  });

  it('breaks mutual cyclic SCC (users <-> organizations) via minimal nullable edge', () => {
    const orgs = table(
      'organizations',
      [col('id', { pk: 1 }), col('owner_id', { nullable: true })],
      [
        fk('fk_org_owner', 'organizations', ['owner_id'], 'users', ['id'], {
          anyNullable: true,
          allNullable: true,
        }),
      ],
    );
    const users = table(
      'users',
      [col('id', { pk: 1 }), col('org_id', { nullable: false })],
      [fk('fk_user_org', 'users', ['org_id'], 'organizations', ['id'])],
    );

    const result = planSchema(makeSchema([users, orgs]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.resolvedSccs[0]?.strategy).toBe('two-phase-null-update');
      expect(result.value.insertionOrder).toEqual(['main.organizations', 'main.users']);
      expect(result.value.deferredEdges).toHaveLength(1);
      expect(result.value.deferredEdges[0]?.edgeId).toBe('fk_org_owner');
    }
  });

  it('fails fast on unbreakable non-nullable cycle and honors deferrable or disable-fk-checks', () => {
    const a = table(
      'a',
      [col('id', { pk: 1 }), col('b_id', { nullable: false })],
      [fk('fk_a_b', 'a', ['b_id'], 'b', ['id'], { deferrable: true })],
    );
    const b = table(
      'b',
      [col('id', { pk: 1 }), col('a_id', { nullable: false })],
      [fk('fk_b_a', 'b', ['a_id'], 'a', ['id'], { deferrable: true })],
    );

    const strictSqlite = planSchema(makeSchema([a, b], SQLITE_CAPS));
    expect(strictSqlite.ok).toBe(false);
    if (!strictSqlite.ok) {
      expect(strictSqlite.error.code).toBe('CYCLE_UNBREAKABLE');
    }

    const pgDeferrable = planSchema(makeSchema([a, b], PG_CAPS));
    expect(pgDeferrable.ok).toBe(true);
    if (pgDeferrable.ok) {
      expect(pgDeferrable.value.resolvedSccs[0]?.strategy).toBe('defer-constraints');
      expect(pgDeferrable.value.warnings.length).toBeGreaterThan(0);
    }

    const optIn = planSchema(makeSchema([a, b], SQLITE_CAPS), {
      onUnbreakableCycle: 'disable-fk-checks',
    });
    expect(optIn.ok).toBe(true);
    if (optIn.ok) {
      expect(optIn.value.resolvedSccs[0]?.strategy).toBe('disable-fk-checks');
      expect(optIn.value.warnings.length).toBeGreaterThan(0);
    }
  });

  it('respects MATCH FULL vs MATCH SIMPLE composite FK nullability when breaking cycles', () => {
    const a = table(
      'a',
      [
        col('id', { pk: 1 }),
        col('tenant_id', { nullable: false }),
        col('b_id', { nullable: true }),
      ],
      [
        fk('fk_a_b_full', 'a', ['tenant_id', 'b_id'], 'b', ['tenant_id', 'id'], {
          anyNullable: true,
          allNullable: false,
          matchType: 'FULL',
        }),
      ],
    );
    const b = table(
      'b',
      [
        col('id', { pk: 1 }),
        col('tenant_id', { nullable: false }),
        col('a_id', { nullable: false }),
      ],
      [fk('fk_b_a', 'b', ['a_id'], 'a', ['id'])],
    );

    const matchFull = planSchema(makeSchema([a, b]));
    expect(matchFull.ok).toBe(false);

    const aSimple = table(
      'a',
      [
        col('id', { pk: 1 }),
        col('tenant_id', { nullable: false }),
        col('b_id', { nullable: true }),
      ],
      [
        fk('fk_a_b_simple', 'a', ['tenant_id', 'b_id'], 'b', ['tenant_id', 'id'], {
          anyNullable: true,
          allNullable: false,
          matchType: 'SIMPLE',
        }),
      ],
    );
    const matchSimple = planSchema(makeSchema([aSimple, b]));
    expect(matchSimple.ok).toBe(true);
    if (matchSimple.ok) {
      expect(matchSimple.value.deferredEdges[0]?.nullableColumnsToDefer).toEqual(['b_id']);
    }
  });

  it('handles a 2,500-table linear chain iteratively without stack overflow', () => {
    const tables: TableMeta[] = [];
    const total = 2_500;
    for (let i = 0; i < total; i++) {
      const name = `t_${String(i).padStart(4, '0')}`;
      const cols = [col('id', { pk: 1 })];
      const fks: ForeignKeyEdge[] = [];
      if (i > 0) {
        const parentName = `t_${String(i - 1).padStart(4, '0')}`;
        cols.push(col('parent_id', { nullable: false }));
        fks.push(fk(`fk_${i}`, name, ['parent_id'], parentName, ['id']));
      }
      tables.push(table(name, cols, fks));
    }

    const start = performance.now();
    const result = planSchema(makeSchema(tables.toReversed()));
    const elapsedMs = performance.now() - start;

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.insertionOrder).toHaveLength(total);
      expect(result.value.insertionOrder[0]).toBe('main.t_0000');
      expect(result.value.insertionOrder[total - 1]).toBe('main.t_2499');
    }
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it('groups transitively linked FK and virtual FK columns into one DSU equivalence class', () => {
    const users = table('users', [
      col('id', { pk: 1 }),
      col('email', { type: 'string', unique: true, nullable: false }),
    ]);
    const invoices = table(
      'invoices',
      [col('id', { pk: 1 }), col('user_email', { type: 'string', nullable: false })],
      [fk('fk_inv_email', 'invoices', ['user_email'], 'users', ['email'])],
    );
    const receipts = table('receipts', [
      col('id', { pk: 1 }),
      col('payer_email', { type: 'string', nullable: true }),
    ]);

    const result = planSchema(makeSchema([users, invoices, receipts]), {
      virtualForeignKeys: [
        {
          fromTable: 'receipts',
          fromColumns: ['payer_email'],
          toTable: 'invoices',
          toColumns: ['user_email'],
          nullable: true,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.equivalenceClasses).toHaveLength(1);
      const eq = result.value.equivalenceClasses[0];
      expect(eq?.canonicalDomainKey).toBe('main.users.email');
      expect(eq?.members).toEqual([
        'main.invoices.user_email',
        'main.receipts.payer_email',
        'main.users.email',
      ]);
      expect(result.value.edgeCount).toBe(2);
    }
  });

  it('defers non-deferrable nullable edges alongside deferrable cycles in mixed SCCs', () => {
    const a = table(
      'a',
      [col('id', { pk: 1 }), col('b_id', { nullable: false }), col('self_id', { nullable: true })],
      [
        fk('fk_a_b_def', 'a', ['b_id'], 'b', ['id'], { deferrable: true }),
        fk('fk_a_self_nondef', 'a', ['self_id'], 'a', ['id'], {
          anyNullable: true,
          allNullable: true,
          deferrable: false,
        }),
      ],
    );
    const b = table(
      'b',
      [col('id', { pk: 1 }), col('a_id', { nullable: false })],
      [fk('fk_b_a_def', 'b', ['a_id'], 'a', ['id'], { deferrable: true })],
    );

    const result = planSchema(makeSchema([a, b], PG_CAPS));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.resolvedSccs[0]?.strategy).toBe('defer-constraints');
      expect(result.value.deferredEdges).toHaveLength(1);
      expect(result.value.deferredEdges[0]?.edgeId).toBe('fk_a_self_nondef');
    }
  });

  it('emits warnings for dangling virtual foreign keys instead of silently dropping them', () => {
    const users = table('users', [col('id', { pk: 1 })]);
    const result = planSchema(makeSchema([users]), {
      virtualForeignKeys: [
        {
          fromTable: 'missing_table',
          fromColumns: ['user_id'],
          toTable: 'users',
          toColumns: ['id'],
          nullable: true,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.edgeCount).toBe(0);
      expect(result.value.warnings.some((w) => w.includes('missing_table'))).toBe(true);
    }
  });
});
