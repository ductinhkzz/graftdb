import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { asColumnName, asTableId, parseGraftConfig } from '@ghost-alpha/graftdb-contracts';
import { executePull } from '@ghost-alpha/graftdb-core';
import {
  DirectSqliteSink,
  FileBackedDeferredUpdateStore,
  JsonlSink,
  SqlDumpSink,
  SqliteSourceAdapter,
  formatSqliteLiteral,
  nodeHmacSha256,
  validateSqliteTargetSafety,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-pull-test-'));
  tempDirs.push(dir);
  return dir;
}

function createCyclicSaasDb(dir: string): string {
  const dbPath = join(dir, 'source.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = OFF;

      CREATE TABLE organizations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id INTEGER NULL REFERENCES users(id)
      );

      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES organizations(id),
        email VARCHAR(80) NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        display_tag TEXT GENERATED ALWAYS AS (full_name || ' <' || email || '>') VIRTUAL
      );

      CREATE TABLE categories (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id INTEGER NULL REFERENCES categories(id)
      );

      CREATE TABLE products (
        tenant_id INTEGER NOT NULL,
        sku TEXT NOT NULL,
        name TEXT NOT NULL,
        PRIMARY KEY (tenant_id, sku)
      );

      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        tenant_id INTEGER NOT NULL,
        product_sku TEXT NOT NULL,
        buyer_email TEXT NOT NULL REFERENCES users(email),
        FOREIGN KEY (tenant_id, product_sku) REFERENCES products(tenant_id, sku)
      );

      INSERT INTO organizations (id, name, owner_id) VALUES (1, 'Acme', 1), (2, 'Beta', 2);
      INSERT INTO users (id, org_id, email, full_name) VALUES
        (1, 1, 'alice.canary@example.test', 'Alice Canary'),
        (2, 2, 'bob.canary@example.test', 'Bob Canary');
      INSERT INTO categories (id, name, parent_id) VALUES (1, 'Root', NULL), (2, 'Child', 1);
      INSERT INTO products (tenant_id, sku, name) VALUES (1, 'SKU-A', 'Pro'), (2, 'SKU-B', 'Team');
      INSERT INTO orders (id, user_id, status, created_at) VALUES
        (10, 1, 'paid', '2026-12-01'),
        (20, 2, 'pending', '2026-12-02');
      INSERT INTO order_items (id, order_id, tenant_id, product_sku, buyer_email) VALUES
        (100, 10, 1, 'SKU-A', 'alice.canary@example.test'),
        (200, 20, 2, 'SKU-B', 'bob.canary@example.test');
    `);
  } finally {
    db.close();
  }
  return dbPath;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite full round-trip pull pipeline', () => {
  it('exports deterministic SQL dump passing PRAGMA foreign_key_check with zero canary PII', async () => {
    const dir = makeTempDir();
    const sourcePath = createCyclicSaasDb(dir);
    const sqlOutA = join(dir, 'dump-a.sql');
    const sqlOutB = join(dir, 'dump-b.sql');
    const secret = Buffer.from('deterministic-secret-2026', 'utf8');

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [
        {
          mode: 'sample',
          table: 'orders',
          limit: 10,
          where: { kind: 'cmp', column: 'status', op: 'eq', value: 'paid' },
        },
        { mode: 'full', table: 'categories' },
      ],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    const runExport = async (outputPath: string) => {
      const source = new SqliteSourceAdapter(sourcePath);
      try {
        const ddlRes = await source.readSourceDdl();
        expect(ddlRes.ok).toBe(true);
        if (!ddlRes.ok) throw new Error(ddlRes.error.message);
        const sink = new SqlDumpSink({ outputPath, ddlStatements: ddlRes.value });
        const result = await executePull(
          { source, sink, hmacSha256: nodeHmacSha256 },
          { config: cfg.value, format: 'sql', secretBytes: secret },
          new AbortController().signal,
        );
        expect(result.ok).toBe(true);
        return result;
      } finally {
        await source.close();
      }
    };

    const resA = await runExport(sqlOutA);
    const resB = await runExport(sqlOutB);
    expect(resA.ok && resB.ok).toBe(true);

    // Byte-for-byte determinism across independent runs.
    expect(sha256File(sqlOutA)).toBe(sha256File(sqlOutB));

    const dumpText = readFileSync(sqlOutA, 'utf8');
    expect(dumpText).not.toContain('alice.canary@example.test');
    expect(dumpText).not.toContain('Alice Canary');
    expect(dumpText).not.toContain('bob.canary@example.test');

    // Replay into a brand-new SQLite database with strict foreign key enforcement.
    const replayDbPath = join(dir, 'replay.sqlite');
    const replayDb = new DatabaseSync(replayDbPath);
    try {
      replayDb.exec(dumpText);
      const fkViolations = replayDb.prepare('PRAGMA foreign_key_check').all();
      expect(fkViolations).toEqual([]);

      // Confirm cyclic FKs were restored by Phase 2 UPDATEs.
      const orgRow = replayDb.prepare('SELECT id, owner_id FROM organizations WHERE id = 1').get();
      expect(orgRow).toEqual({ id: 1, owner_id: 1 });
      const childCat = replayDb.prepare('SELECT id, parent_id FROM categories WHERE id = 2').get();
      expect(childCat).toEqual({ id: 2, parent_id: 1 });

      // Confirm DSU-linked email matches identically across users & order_items.
      const joined = replayDb
        .prepare(
          'SELECT u.email AS user_email, oi.buyer_email AS item_email FROM users u JOIN order_items oi ON oi.buyer_email = u.email',
        )
        .all();
      expect(joined).toHaveLength(1);
    } finally {
      replayDb.close();
    }
  });

  it('exports deterministic JSONL directory and valid Direct SQLite target while blocking self-overwrite', async () => {
    const dir = makeTempDir();
    const sourcePath = createCyclicSaasDb(dir);
    const jsonlDir = join(dir, 'out-jsonl');
    const targetDbPath = join(dir, 'target.sqlite');
    const secret = Buffer.from('deterministic-secret-2026', 'utf8');

    const unsafe = validateSqliteTargetSafety(sourcePath, sourcePath);
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) expect(unsafe.error.code).toBe('TARGET_UNSAFE');

    const symlinkTarget = join(dir, 'source-alias.sqlite');
    symlinkSync(sourcePath, symlinkTarget);
    const unsafeSymlink = validateSqliteTargetSafety(sourcePath, symlinkTarget);
    expect(unsafeSymlink.ok).toBe(false);
    if (!unsafeSymlink.ok) expect(unsafeSymlink.error.code).toBe('TARGET_UNSAFE');

    // Embedded NUL byte uses CAST(X'...' AS TEXT) so SQLite C-string exec never truncates.
    expect(formatSqliteLiteral('ab\0cd')).toBe("CAST(X'6162006364' AS TEXT)");

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [
        { mode: 'full', table: 'orders' },
        { mode: 'full', table: 'categories' },
      ],
    });
    if (!cfg.ok) return;

    const source = new SqliteSourceAdapter(sourcePath);
    try {
      const jsonlRes = await executePull(
        { source, sink: new JsonlSink(jsonlDir), hmacSha256: nodeHmacSha256 },
        { config: cfg.value, format: 'jsonl', secretBytes: secret },
        new AbortController().signal,
      );
      expect(jsonlRes.ok).toBe(true);
      expect(existsSync(join(jsonlDir, 'manifest.json'))).toBe(true);
      const manifestText = readFileSync(join(jsonlDir, 'manifest.json'), 'utf8');
      expect(manifestText).not.toContain('deterministic-secret-2026');
      expect(manifestText).toContain('"sha256"');

      const ddlRes = await source.readSourceDdl();
      if (!ddlRes.ok) throw new Error(ddlRes.error.message);
      const directRes = await executePull(
        {
          source,
          sink: new DirectSqliteSink({
            sourcePath,
            targetPath: targetDbPath,
            ddlStatements: ddlRes.value,
          }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'direct-sqlite', secretBytes: secret },
        new AbortController().signal,
      );
      expect(directRes.ok).toBe(true);

      const targetDb = new DatabaseSync(targetDbPath, { readOnly: true });
      try {
        expect(targetDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        targetDb.close();
      }
    } finally {
      await source.close();
    }
  });

  it('spills deferred update records to temp file beyond maxInMemory and preserves bigint/bytes', async () => {
    const store = new FileBackedDeferredUpdateStore(2);
    const bytes = new Uint8Array([1, 2, 3, 255]);
    try {
      await store.append({
        table: asTableId('main.a'),
        pkColumns: [asColumnName('id')],
        pkValues: [9007199254740993n],
        fkUpdates: { blob_fk: bytes },
      });
      await store.append({
        table: asTableId('main.a'),
        pkColumns: [asColumnName('id')],
        pkValues: [2],
        fkUpdates: { parent_id: 1 },
      });
      await store.append({
        table: asTableId('main.a'),
        pkColumns: [asColumnName('id')],
        pkValues: [3],
        fkUpdates: { parent_id: 2 },
      });

      expect(store.didSpill).toBe(true);
      expect(store.count).toBe(3);

      const readBack = [];
      for await (const rec of store.iterate()) {
        readBack.push(rec);
      }
      expect(readBack).toHaveLength(3);
      expect(readBack[0]?.pkValues[0]).toBe(9007199254740993n);
      expect(readBack[0]?.fkUpdates['blob_fk']).toEqual(bytes);
    } finally {
      await store.cleanup();
      expect(store.didSpill).toBe(false);
    }
  });
});
