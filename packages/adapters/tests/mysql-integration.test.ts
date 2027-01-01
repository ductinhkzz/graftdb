import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asColumnName,
  makeTableId,
  parseGraftConfig,
  type DeferredUpdateRecord,
} from '@ghost-alpha/graftdb-contracts';
import { executePull, inspectSchema, verifyArtifact } from '@ghost-alpha/graftdb-core';
import {
  DirectMysqlSink,
  DirectSqliteSink,
  JsonlArtifactVerifier,
  MysqlDbVerifier,
  MysqlSourceAdapter,
  SeedScriptSink,
  SqlDumpSink,
  SqliteDbVerifier,
  createSqliteTableNameResolver,
  nodeHmacSha256,
  synthesizeSqliteDdl,
} from '../src/index.js';

const MYSQL_URL = process.env['GRAFTDB_TEST_MYSQL_URL'];

const SUITE_DDL_STATEMENTS = [
  'SET FOREIGN_KEY_CHECKS = 0',
  'DROP TABLE IF EXISTS order_items',
  'DROP TABLE IF EXISTS orders',
  'DROP TABLE IF EXISTS products',
  'DROP TABLE IF EXISTS categories',
  'DROP TABLE IF EXISTS users',
  'DROP TABLE IF EXISTS organizations',
  `CREATE TABLE organizations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    owner_id INT NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    email VARCHAR(120) NOT NULL,
    full_name VARCHAR(120) NOT NULL,
    metadata JSON NOT NULL,
    avatar_bytes VARBINARY(32) NULL,
    display_tag VARCHAR(260) GENERATED ALWAYS AS (CONCAT(full_name, ' <', email, '>')) STORED,
    UNIQUE KEY uq_users_email (email),
    CONSTRAINT fk_users_org FOREIGN KEY (org_id) REFERENCES organizations(id)
  ) ENGINE=InnoDB`,
  `ALTER TABLE organizations
    ADD CONSTRAINT fk_org_owner FOREIGN KEY (owner_id) REFERENCES users(id)`,
  `CREATE TABLE categories (
    id INT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    parent_id INT NULL,
    CONSTRAINT fk_categories_parent FOREIGN KEY (parent_id) REFERENCES categories(id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE products (
    tenant_id INT NOT NULL,
    sku VARCHAR(64) NOT NULL,
    name VARCHAR(120) NOT NULL,
    PRIMARY KEY (tenant_id, sku)
  ) ENGINE=InnoDB`,
  `CREATE TABLE orders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    status VARCHAR(32) NOT NULL,
    created_at DATETIME NOT NULL,
    CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE order_items (
    id INT PRIMARY KEY,
    order_id INT NOT NULL,
    tenant_id INT NOT NULL,
    product_sku VARCHAR(64) NOT NULL,
    buyer_email VARCHAR(120) NOT NULL,
    CONSTRAINT fk_oi_order FOREIGN KEY (order_id) REFERENCES orders(id),
    CONSTRAINT fk_oi_buyer FOREIGN KEY (buyer_email) REFERENCES users(email),
    CONSTRAINT fk_oi_product FOREIGN KEY (tenant_id, product_sku) REFERENCES products(tenant_id, sku)
  ) ENGINE=InnoDB`,
  'SET FOREIGN_KEY_CHECKS = 1',
];

const SUITE_SEED_STATEMENTS = [
  'START TRANSACTION',
  `INSERT INTO organizations (id, name, owner_id) VALUES (1, 'Acme MySQL', NULL), (2, 'Beta MySQL', NULL)`,
  `INSERT INTO users (id, org_id, email, full_name, metadata, avatar_bytes) VALUES
    (1, 1, 'mysql.alice.canary@example.test', 'Alice MySQL Canary', '{"tier":"pro"}', X'DEADBEEF'),
    (2, 2, 'mysql.bob.canary@example.test', 'Bob MySQL Canary', '{"tier":"free"}', X'CAFEBABE')`,
  'UPDATE organizations SET owner_id = 1 WHERE id = 1',
  'UPDATE organizations SET owner_id = 2 WHERE id = 2',
  `INSERT INTO categories (id, name, parent_id) VALUES (1, 'Root', NULL), (2, 'Child', 1)`,
  `INSERT INTO products (tenant_id, sku, name) VALUES (1, 'SKU-1', 'Starter')`,
  `INSERT INTO orders (id, user_id, status, created_at) VALUES (100, 1, 'paid', '2026-12-01 00:00:00')`,
  `INSERT INTO order_items (id, order_id, tenant_id, product_sku, buyer_email) VALUES (1000, 100, 1, 'SKU-1', 'mysql.alice.canary@example.test')`,
  'COMMIT',
];

function replaceDatabaseName(rawUrl: string, dbName: string): string {
  const parsed = new URL(rawUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function execStatements(url: string, statements: readonly string[]): Promise<void> {
  const pool = createPool({ uri: url, connectionLimit: 1, multipleStatements: false });
  const conn = await pool.getConnection();
  try {
    await statements.reduce<Promise<void>>(
      (chain, stmt) =>
        chain.then(async () => {
          await conn.query(stmt);
        }),
      Promise.resolve(),
    );
  } finally {
    conn.release();
    await pool.end();
  }
}

describe.runIf(Boolean(MYSQL_URL))('MySQL 8.4 live integration suite', () => {
  const sourceUrl = MYSQL_URL ?? '';
  const targetSqlDb = 'graft_mysql_target_sql';
  const targetDirectDb = 'graft_mysql_target_direct';
  const targetSqlUrl = sourceUrl ? replaceDatabaseName(sourceUrl, targetSqlDb) : '';
  const targetDirectUrl = sourceUrl ? replaceDatabaseName(sourceUrl, targetDirectDb) : '';
  let tempDir = '';

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'graftdb-mysql-it-'));
    await execStatements(sourceUrl, [
      ...SUITE_DDL_STATEMENTS,
      ...SUITE_SEED_STATEMENTS,
      `DROP DATABASE IF EXISTS \`${targetSqlDb}\``,
      `DROP DATABASE IF EXISTS \`${targetDirectDb}\``,
      `CREATE DATABASE \`${targetSqlDb}\``,
      `CREATE DATABASE \`${targetDirectDb}\``,
    ]);
    await Promise.all([
      execStatements(targetSqlUrl, SUITE_DDL_STATEMENTS),
      execStatements(targetDirectUrl, SUITE_DDL_STATEMENTS),
    ]);
  });

  afterAll(async () => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    if (sourceUrl) {
      await execStatements(sourceUrl, [
        `DROP DATABASE IF EXISTS \`${targetSqlDb}\``,
        `DROP DATABASE IF EXISTS \`${targetDirectDb}\``,
      ]);
    }
  });

  it('introspects cycles, composite FKs, unique indexes, and generated columns', async () => {
    const adapter = new MysqlSourceAdapter(sourceUrl);
    try {
      const res = await inspectSchema(
        { introspector: adapter.introspector },
        { samplePii: true, sampleLimit: 10 },
        new AbortController().signal,
      );
      expect(res.ok, res.ok ? '' : JSON.stringify(res.error)).toBe(true);
      if (!res.ok) return;

      expect(res.value.summary.dialect).toBe('mysql');
      expect(res.value.summary.tableCount).toBe(6);
      // 2 cyclic SCCs: (organizations <-> users) and (categories self-ref)
      expect(res.value.summary.cyclicSccCount).toBe(2);

      const raw = await adapter.introspector.introspect({}, new AbortController().signal);
      expect(raw.ok).toBe(true);
      if (raw.ok) {
        const users = raw.value.tables.find((t) => t.name === 'users');
        expect(users?.columns.find((c) => c.name === 'display_tag')?.isGenerated).toBe(true);
        expect(users?.columns.find((c) => c.name === 'email')?.isUnique).toBe(true);
      }
    } finally {
      await adapter.close();
    }
  });

  it('produces deterministic MySQL SQL dump, replays into clean DB, and passes verifier', async () => {
    const dumpA = join(tempDir, 'mysql-a.sql');
    const dumpB = join(tempDir, 'mysql-b.sql');
    const secret = Buffer.from('mysql-deterministic-secret-v1', 'utf8');

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'mysql',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [
        { mode: 'full', table: 'orders' },
        { mode: 'full', table: 'categories' },
      ],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const runDump = async (outPath: string) => {
      const source = new MysqlSourceAdapter(sourceUrl);
      try {
        const res = await executePull(
          {
            source,
            sink: new SqlDumpSink({ outputPath: outPath, dialect: 'mysql' }),
            hmacSha256: nodeHmacSha256,
          },
          { config: cfg.value, format: 'sql', secretBytes: secret },
          new AbortController().signal,
        );
        expect(res.ok, res.ok ? '' : JSON.stringify(res.error)).toBe(true);
      } finally {
        await source.close();
      }
    };

    await runDump(dumpA);
    await runDump(dumpB);
    expect(sha256File(dumpA)).toBe(sha256File(dumpB));

    const dumpSql = readFileSync(dumpA, 'utf8');
    const replayPool = createPool({
      uri: targetSqlUrl,
      connectionLimit: 1,
      multipleStatements: true,
    });
    try {
      await replayPool.query(dumpSql);
    } finally {
      await replayPool.end();
    }

    const verifyRes = await verifyArtifact(
      { verifier: new MysqlDbVerifier(targetSqlUrl) },
      {
        targetKind: 'mysql',
        canaries: ['mysql.alice.canary@example.test', 'Alice MySQL Canary'],
      },
      new AbortController().signal,
    );
    expect(verifyRes.ok, verifyRes.ok ? '' : JSON.stringify(verifyRes.error)).toBe(true);
    if (verifyRes.ok) {
      expect(verifyRes.value.passed, JSON.stringify(verifyRes.value)).toBe(true);
    }
  });

  it('pulls via DirectMysqlSink and SeedScriptSink (drizzle) cleanly', async () => {
    const secret = Buffer.from('mysql-deterministic-secret-v1', 'utf8');
    const seedDir = join(tempDir, 'mysql-drizzle-seed');
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'mysql',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [
        { mode: 'full', table: 'orders' },
        { mode: 'full', table: 'categories' },
      ],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const source = new MysqlSourceAdapter(sourceUrl);
    try {
      const directRes = await executePull(
        {
          source,
          sink: new DirectMysqlSink({ sourceUrl, targetUrl: targetDirectUrl }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'direct-mysql', secretBytes: secret },
        new AbortController().signal,
      );
      expect(directRes.ok, directRes.ok ? '' : JSON.stringify(directRes.error)).toBe(true);

      const seedRes = await executePull(
        {
          source,
          sink: new SeedScriptSink({ outputDir: seedDir, framework: 'drizzle' }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'ts-seed', secretBytes: secret },
        new AbortController().signal,
      );
      expect(seedRes.ok).toBe(true);
    } finally {
      await source.close();
    }

    const verifyMysql = await verifyArtifact(
      { verifier: new MysqlDbVerifier(targetDirectUrl) },
      { targetKind: 'mysql', canaries: ['mysql.alice.canary@example.test'] },
      new AbortController().signal,
    );
    expect(verifyMysql.ok).toBe(true);
    if (verifyMysql.ok) expect(verifyMysql.value.passed).toBe(true);

    const verifySeed = await verifyArtifact(
      { verifier: new JsonlArtifactVerifier(seedDir) },
      { targetKind: 'jsonl', canaries: ['mysql.alice.canary@example.test'] },
      new AbortController().signal,
    );
    expect(verifySeed.ok).toBe(true);
    if (verifySeed.ok) expect(verifySeed.value.passed).toBe(true);
  });

  it('supports MySQL 8.4 -> local SQLite sandbox, JSON json_mask, --where string, and repeatable truncate', async () => {
    const srcPool = createPool({ uri: sourceUrl, connectionLimit: 1 });
    try {
      await srcPool.query(
        `UPDATE users SET metadata = '{"tier":"pro","customer":{"email":"mysql.nested@example.test","phone":"+15558880001"}}' WHERE id = 1`,
      );
    } finally {
      await srcPool.end();
    }

    const secret = Buffer.from('mysql84-p1-evidence-secret', 'utf8');
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'mysql',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'sample', table: 'orders', limit: 10, where: "status = 'paid'" }],
      pii: [
        {
          table: 'users',
          column: 'metadata',
          transformer: 'json_mask',
          jsonPaths: [
            { path: '$.customer.email', transformer: 'email' },
            { path: '$..phone', transformer: 'phone' },
          ],
        },
      ],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    const source = new MysqlSourceAdapter(sourceUrl);
    const sqliteOut = join(tempDir, 'mysql-to-sqlite-sandbox.sqlite');
    try {
      // Repeatable direct MySQL pull with truncate: true
      const runDirectMysql = () =>
        executePull(
          {
            source,
            sink: new DirectMysqlSink({
              sourceUrl,
              targetUrl: targetDirectUrl,
              truncate: true,
            }),
            hmacSha256: nodeHmacSha256,
          },
          { config: cfg.value, format: 'direct-mysql', secretBytes: secret },
          new AbortController().signal,
        );
      const firstRun = await runDirectMysql();
      expect(firstRun.ok, firstRun.ok ? '' : JSON.stringify(firstRun.error)).toBe(true);
      const secondRun = await runDirectMysql();
      expect(secondRun.ok, secondRun.ok ? '' : JSON.stringify(secondRun.error)).toBe(true);

      // Cross-dialect MySQL 8.4 -> Local SQLite sandbox
      const schemaRes = await source.introspector.introspect({}, new AbortController().signal);
      if (!schemaRes.ok) throw new Error(schemaRes.error.message);
      const resolver = createSqliteTableNameResolver(schemaRes.value);
      const ddl = synthesizeSqliteDdl(schemaRes.value, { tableNameResolver: resolver });
      const sqliteRes = await executePull(
        {
          source,
          sink: new DirectSqliteSink({
            sourcePath: sourceUrl,
            targetPath: sqliteOut,
            ddlStatements: ddl,
            tableNameResolver: resolver,
          }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'direct-sqlite', secretBytes: secret },
        new AbortController().signal,
      );
      expect(sqliteRes.ok, sqliteRes.ok ? '' : JSON.stringify(sqliteRes.error)).toBe(true);
    } finally {
      await source.close();
    }

    const verifyMysql = await verifyArtifact(
      { verifier: new MysqlDbVerifier(targetDirectUrl) },
      {
        targetKind: 'mysql',
        canaries: ['mysql.alice.canary@example.test', 'mysql.nested@example.test', '+15558880001'],
      },
      new AbortController().signal,
    );
    expect(verifyMysql.ok).toBe(true);
    if (verifyMysql.ok) expect(verifyMysql.value.passed).toBe(true);

    const verifySqlite = await verifyArtifact(
      { verifier: new SqliteDbVerifier(sqliteOut) },
      {
        targetKind: 'sqlite',
        canaries: ['mysql.alice.canary@example.test', 'mysql.nested@example.test', '+15558880001'],
      },
      new AbortController().signal,
    );
    expect(verifySqlite.ok).toBe(true);
    if (verifySqlite.ok) expect(verifySqlite.value.passed).toBe(true);
  });

  it('batches MySQL composite-PK deferred UPDATEs, byte-budget inserts, and composite keyset paging', async () => {
    const setup = createPool({
      uri: targetDirectUrl,
      connectionLimit: 1,
      multipleStatements: true,
    });
    try {
      await setup.query(`
        DROP TABLE IF EXISTS composite_nodes;
        CREATE TABLE composite_nodes (
          tenant_id INT NOT NULL,
          node_id INT NOT NULL,
          partner_node_id INT NULL,
          note TEXT NOT NULL,
          PRIMARY KEY (tenant_id, node_id)
        ) ENGINE=InnoDB;
      `);
    } finally {
      await setup.end();
    }

    const table = makeTableId(targetDirectDb, 'composite_nodes');
    const cols = [
      asColumnName('tenant_id'),
      asColumnName('node_id'),
      asColumnName('partner_node_id'),
      asColumnName('note'),
    ];
    const rows = [
      { tenant_id: 1, node_id: 1, partner_node_id: null, note: `n1-${'y'.repeat(400)}` },
      { tenant_id: 1, node_id: 2, partner_node_id: null, note: `n2-${'y'.repeat(400)}` },
      { tenant_id: 1, node_id: 3, partner_node_id: null, note: `n3-${'y'.repeat(400)}` },
      { tenant_id: 2, node_id: 1, partner_node_id: null, note: `n4-${'y'.repeat(400)}` },
      { tenant_id: 2, node_id: 2, partner_node_id: null, note: `n5-${'y'.repeat(400)}` },
    ];
    const deferred: DeferredUpdateRecord[] = [
      {
        table,
        pkColumns: [asColumnName('tenant_id'), asColumnName('node_id')],
        pkValues: [1, 1],
        fkUpdates: { partner_node_id: 2 },
      },
      {
        table,
        pkColumns: [asColumnName('tenant_id'), asColumnName('node_id')],
        pkValues: [1, 2],
        fkUpdates: { partner_node_id: 3 },
      },
      {
        table,
        pkColumns: [asColumnName('tenant_id'), asColumnName('node_id')],
        pkValues: [1, 3],
        fkUpdates: { partner_node_id: 1 },
      },
      {
        table,
        pkColumns: [asColumnName('tenant_id'), asColumnName('node_id')],
        pkValues: [2, 1],
        fkUpdates: { partner_node_id: 2 },
      },
      {
        table,
        pkColumns: [asColumnName('tenant_id'), asColumnName('node_id')],
        pkValues: [2, 2],
        fkUpdates: { partner_node_id: 1 },
      },
    ];

    const sink = new DirectMysqlSink({
      sourceUrl,
      targetUrl: targetDirectUrl,
      maxBatchBytes: 1200,
    });
    const signal = new AbortController().signal;
    await sink.begin([table], signal, { disableFkChecks: true });
    await sink.writeTableBatch(table, cols, rows, signal);
    await sink.writeDeferredUpdates(
      (async function* () {
        for (const rec of deferred) {
          yield rec;
        }
      })(),
      signal,
    );
    await sink.finalize(
      {
        format: 'direct-mysql',
        dialect: 'mysql',
        totalRows: rows.length,
        tableRowCounts: { [table]: rows.length },
        deferredUpdateCount: deferred.length,
        insertionOrder: [table],
      },
      signal,
    );

    const source = new MysqlSourceAdapter(targetDirectUrl);
    try {
      const sessionRes = await source.beginReadSnapshot(signal);
      expect(sessionRes.ok).toBe(true);
      if (!sessionRes.ok) return;
      try {
        const pages: string[][] = [];
        for await (const batch of sessionRes.value.querySeedKeys(
          {
            table,
            columns: [
              asColumnName('tenant_id'),
              asColumnName('node_id'),
              asColumnName('partner_node_id'),
            ],
            mode: 'full',
            batchSize: 2,
          },
          signal,
        )) {
          expect(batch.ok).toBe(true);
          if (!batch.ok) return;
          pages.push(
            batch.value.map(
              (r) => `${String(r.tenant_id)}:${String(r.node_id)}->${String(r.partner_node_id)}`,
            ),
          );
        }
        expect(pages).toEqual([['1:1->2', '1:2->3'], ['1:3->1', '2:1->2'], ['2:2->1']]);
      } finally {
        await sessionRes.value.close();
      }
    } finally {
      await source.close();
    }
  });
});
