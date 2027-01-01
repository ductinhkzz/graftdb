import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  asColumnName,
  asEdgeId,
  makeTableId,
  ok,
  parseGraftConfig,
  type CellValue,
  type DialectCapabilities,
  type ExportManifest,
  type RawSchemaMetadata,
  type RowRecord,
  type TableId,
} from '@ghost-alpha/graftdb-contracts';
import {
  executePull,
  type ExportSink,
  type HmacSha256Fn,
  type ReadSnapshotSession,
  type SourceDialectAdapter,
} from '../src/index.js';

const hmac: HmacSha256Fn = (k, m) => createHmac('sha256', k).update(m).digest();

const CAPS: DialectCapabilities = {
  kind: 'sqlite',
  supportsDeferrableConstraints: false,
  supportsWindowFunctions: true,
  supportsSerialSequences: true,
  maxBindParameters: 999,
};

function createMemoryFixture() {
  const usersId = makeTableId('main', 'users');
  const ordersId = makeTableId('main', 'orders');
  const itemsId = makeTableId('main', 'order_items');

  const schema: RawSchemaMetadata = {
    dialect: 'sqlite',
    capabilities: CAPS,
    tables: [
      {
        id: usersId,
        schema: 'main',
        name: 'users',
        columns: [
          {
            name: asColumnName('id'),
            rawType: 'INTEGER',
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
            name: asColumnName('email'),
            rawType: 'TEXT',
            normalizedType: 'string',
            nullable: false,
            isPrimaryKey: false,
            primaryKeyOrdinal: 0,
            isUnique: true,
            isGenerated: false,
            maxLength: null,
            defaultExpr: null,
          },
        ],
        primaryKey: [asColumnName('id')],
        uniqueConstraints: [],
        foreignKeys: [],
      },
      {
        id: ordersId,
        schema: 'main',
        name: 'orders',
        columns: [
          {
            name: asColumnName('id'),
            rawType: 'INTEGER',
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
            name: asColumnName('user_id'),
            rawType: 'INTEGER',
            normalizedType: 'integer',
            nullable: false,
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
        foreignKeys: [
          {
            id: asEdgeId('fk_orders_user'),
            fromTable: ordersId,
            toTable: usersId,
            fromColumns: [asColumnName('user_id')],
            toColumns: [asColumnName('id')],
            anyColumnNullable: false,
            allColumnsNullable: false,
            matchType: 'SIMPLE',
            deferrable: false,
            isVirtual: false,
          },
        ],
      },
      {
        id: itemsId,
        schema: 'main',
        name: 'order_items',
        columns: [
          {
            name: asColumnName('id'),
            rawType: 'INTEGER',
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
            name: asColumnName('order_id'),
            rawType: 'INTEGER',
            normalizedType: 'integer',
            nullable: false,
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
        foreignKeys: [
          {
            id: asEdgeId('fk_items_order'),
            fromTable: itemsId,
            toTable: ordersId,
            fromColumns: [asColumnName('order_id')],
            toColumns: [asColumnName('id')],
            anyColumnNullable: false,
            allColumnsNullable: false,
            matchType: 'SIMPLE',
            deferrable: false,
            isVirtual: false,
          },
        ],
      },
    ],
  };

  const data = new Map<TableId, RowRecord[]>([
    [
      usersId,
      [
        { id: 1, email: 'alice@example.test' },
        { id: 2, email: 'bob@example.test' },
      ],
    ],
    [
      ordersId,
      [
        { id: 10, user_id: 1 },
        { id: 20, user_id: 2 },
      ],
    ],
    [
      itemsId,
      [
        { id: 100, order_id: 10 },
        { id: 101, order_id: 10 },
        { id: 102, order_id: 10 },
        { id: 200, order_id: 20 },
      ],
    ],
  ]);

  const session: ReadSnapshotSession = {
    capabilities: CAPS,
    async *querySeedKeys(req) {
      const rows = (data.get(req.table) ?? []).slice(0, req.limit ?? 100);
      yield ok(rows);
    },
    async lookupKeysByTuples(req) {
      const wanted = new Set(req.tuples.map((t) => String(t[0])));
      const matchCol = req.matchColumns[0] ?? asColumnName('id');
      return ok((data.get(req.table) ?? []).filter((r) => wanted.has(String(r[matchCol]))));
    },
    async fetchBoundedChildren(req) {
      const fkCol = req.fkColumns[0] ?? asColumnName('id');
      const out: RowRecord[] = [];
      for (const parent of req.parentTuples) {
        const matches = (data.get(req.table) ?? [])
          .filter((r) => r[fkCol] === parent[0])
          .slice(0, req.childLimit);
        out.push(...matches);
      }
      return ok(out);
    },
    async *streamRowsByPrimaryKeys(table, pkCols, pkChunks) {
      const rows = data.get(table) ?? [];
      const pkCol = pkCols[0] ?? asColumnName('id');
      for (const chunk of pkChunks) {
        const wanted = new Set<CellValue>(chunk.map((t) => t[0] ?? null));
        yield ok(rows.filter((r) => wanted.has(r[pkCol] ?? null)));
      }
    },
    async close() {},
  };

  const source: SourceDialectAdapter = {
    introspector: {
      capabilities: CAPS,
      async introspect() {
        return ok(schema);
      },
      async sampleColumnValues() {
        return ok(new Map());
      },
      async close() {},
    },
    async beginReadSnapshot() {
      return ok(session);
    },
    async close() {},
  };

  const exported = new Map<TableId, RowRecord[]>();
  let aborted = false;
  let manifest: ExportManifest | null = null;

  const sink: ExportSink = {
    async begin() {},
    async writeTableBatch(table, _cols, rows) {
      const list = exported.get(table) ?? [];
      list.push(...rows);
      exported.set(table, list);
    },
    async writeDeferredUpdates() {},
    async finalize(m) {
      manifest = m;
    },
    async abort() {
      aborted = true;
    },
  };

  return {
    source,
    sink,
    exported,
    getAborted: () => aborted,
    getManifest: () => manifest,
    usersId,
    ordersId,
    itemsId,
  };
}

describe('executePull (pure core subsetter)', () => {
  it('pulls mandatory upward parents and bounds downward children by childLimit', async () => {
    const fx = createMemoryFixture();
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      caps: { maxRowsPerTable: 50, maxTotalRows: 100, maxDepth: 2, defaultChildLimit: 2 },
      targets: [{ mode: 'sample', table: 'orders', limit: 1 }],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    const result = await executePull(
      { source: fx.source, sink: fx.sink, hmacSha256: hmac },
      { config: cfg.value, format: 'sql', secretBytes: Buffer.from('s', 'utf8') },
      new AbortController().signal,
    );

    expect(result.ok).toBe(true);
    expect(fx.exported.get(fx.usersId)).toHaveLength(1);
    expect(fx.exported.get(fx.ordersId)).toHaveLength(1);
    // Child cap = 2 truncates the 3 items on order 10 without breaking RI.
    expect(fx.exported.get(fx.itemsId)).toHaveLength(2);
    expect(fx.getManifest()?.totalRows).toBe(4);
    expect(fx.exported.get(fx.usersId)?.[0]?.['email']).not.toBe('alice@example.test');
  });

  it('fails fast with ROW_CAP_EXCEEDED when mandatory closure exceeds maxTotalRows', async () => {
    const fx = createMemoryFixture();
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      caps: { maxRowsPerTable: 50, maxTotalRows: 1, maxDepth: 0, defaultChildLimit: 0 },
      targets: [{ mode: 'sample', table: 'orders', limit: 1 }],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    const result = await executePull(
      { source: fx.source, sink: fx.sink, hmacSha256: hmac },
      { config: cfg.value, format: 'sql', secretBytes: Buffer.from('s', 'utf8') },
      new AbortController().signal,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ROW_CAP_EXCEEDED');
    }
  });

  it('honors AbortSignal cancellation cleanly', async () => {
    const fx = createMemoryFixture();
    const controller = new AbortController();
    controller.abort();

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'full', table: 'users' }],
    });
    if (!cfg.ok) return;

    const result = await executePull(
      { source: fx.source, sink: fx.sink, hmacSha256: hmac },
      { config: cfg.value, format: 'sql', secretBytes: Buffer.from('s', 'utf8') },
      controller.signal,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CANCELLED');
    }
  });

  it('rejects nullify override on a non-nullable foreign key edge', async () => {
    const fx = createMemoryFixture();
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      edges: [{ edgeId: 'fk_orders_user', action: 'nullify' }],
      targets: [{ mode: 'full', table: 'orders' }],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    const result = await executePull(
      { source: fx.source, sink: fx.sink, hmacSha256: hmac },
      { config: cfg.value, format: 'sql', secretBytes: Buffer.from('s', 'utf8') },
      new AbortController().signal,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CONFIG_VALIDATION');
    }
  });

  it('forwards includeSchemas, warns on unmatched edge overrides, and skips PK-less child tables on downward expansion', async () => {
    const fx = createMemoryFixture();
    let capturedSchemas: readonly string[] | undefined;
    const origIntrospect = fx.source.introspector.introspect.bind(fx.source.introspector);
    const wrappedSource = {
      ...fx.source,
      introspector: {
        ...fx.source.introspector,
        introspect: async (
          opts: { readonly includeSchemas?: readonly string[] },
          signal: { readonly aborted: boolean },
        ) => {
          capturedSchemas = opts.includeSchemas;
          const base = await origIntrospect(opts, signal);
          if (!base.ok) return base;
          const auditId = makeTableId('main', 'audit_logs');
          const usersId = makeTableId('main', 'users');
          return ok({
            ...base.value,
            tables: [
              ...base.value.tables,
              {
                id: auditId,
                schema: 'main',
                name: 'audit_logs',
                columns: [
                  {
                    name: asColumnName('user_id'),
                    rawType: 'integer',
                    normalizedType: 'integer' as const,
                    nullable: false,
                    isPrimaryKey: false,
                    primaryKeyOrdinal: 0,
                    isUnique: false,
                    isGenerated: false,
                    maxLength: null,
                    defaultExpr: null,
                  },
                ],
                primaryKey: [],
                uniqueConstraints: [],
                foreignKeys: [
                  {
                    id: asEdgeId('fk_audit_user'),
                    fromTable: auditId,
                    toTable: usersId,
                    fromColumns: [asColumnName('user_id')],
                    toColumns: [asColumnName('id')],
                    anyColumnNullable: false,
                    allColumnsNullable: false,
                    matchType: 'SIMPLE' as const,
                    deferrable: false,
                    isVirtual: false,
                  },
                ],
              },
            ],
          });
        },
      },
    };

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      schemas: ['billing'],
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      edges: [{ edgeId: 'nonexistent_edge', action: 'include' }],
      targets: [{ mode: 'full', table: 'users' }],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    const result = await executePull(
      { source: wrappedSource, sink: fx.sink, hmacSha256: hmac },
      { config: cfg.value, format: 'sql', secretBytes: Buffer.from('s', 'utf8') },
      new AbortController().signal,
    );

    expect(result.ok).toBe(true);
    expect(capturedSchemas).toEqual(['billing']);
    if (result.ok) {
      expect(result.value.warnings.some((w) => w.includes('nonexistent_edge'))).toBe(true);
      expect(result.value.warnings.some((w) => w.includes('audit_logs'))).toBe(true);
    }
  });
});
