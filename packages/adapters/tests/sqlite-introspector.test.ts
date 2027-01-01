import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectSchema } from '@ghost-alpha/graftdb-core';
import { SqliteSchemaIntrospector } from '../src/index.js';

const tempDirs: string[] = [];

function createFixtureDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-sqlite-test-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'saas-fixture.sqlite');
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
        email VARCHAR(120) NOT NULL UNIQUE,
        handle TEXT NOT NULL,
        phone TEXT NULL,
        deleted_at TEXT NULL,
        full_name TEXT NOT NULL,
        contact_value TEXT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0,
        display_tag TEXT GENERATED ALWAYS AS (full_name || ' <' || email || '>') VIRTUAL
      );

      CREATE UNIQUE INDEX idx_users_partial_phone ON users(phone) WHERE deleted_at IS NULL;
      CREATE UNIQUE INDEX idx_users_expr_handle ON users(org_id, lower(handle));

      CREATE TABLE memberships (
        id INTEGER PRIMARY KEY,
        member_user_id INTEGER NOT NULL REFERENCES users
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

      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        product_sku TEXT NOT NULL,
        buyer_email TEXT NOT NULL REFERENCES users(email),
        FOREIGN KEY (tenant_id, product_sku) REFERENCES products(tenant_id, sku)
      );

      INSERT INTO organizations (id, name, owner_id) VALUES (1, 'Acme Corp', 1);
      INSERT INTO users (id, org_id, email, handle, phone, deleted_at, full_name, contact_value, email_verified) VALUES
        (1, 1, 'alice@example.test', 'Alice', '+19995550101', NULL, 'Alice Synthetic', 'alice.alt@example.test', 1),
        (2, 1, 'bob@example.test', 'Bob', '+19995550102', NULL, 'Bob Synthetic', 'bob.alt@example.test', 0);
      INSERT INTO memberships (id, member_user_id) VALUES (1, 1);
      INSERT INTO categories (id, name, parent_id) VALUES (1, 'Root', NULL), (2, 'Sub', 1);
      INSERT INTO products (tenant_id, sku, name) VALUES (1, 'SKU-1', 'Starter Plan');
      INSERT INTO order_items (id, tenant_id, product_sku, buyer_email) VALUES
        (1, 1, 'SKU-1', 'alice@example.test');
    `);
  } finally {
    db.close();
  }
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SqliteSchemaIntrospector + inspectSchema', () => {
  it('introspects cyclic FKs, composite FKs, generated columns, DSU classes, and sampled PII', async () => {
    const dbPath = createFixtureDb();
    const introspector = new SqliteSchemaIntrospector(dbPath);
    const controller = new AbortController();

    try {
      const reportResult = await inspectSchema(
        { introspector },
        { samplePii: true, sampleLimit: 10 },
        controller.signal,
      );

      expect(reportResult.ok).toBe(true);
      if (!reportResult.ok) return;

      const { summary, plan, piiFindings } = reportResult.value;
      expect(summary.dialect).toBe('sqlite');
      expect(summary.tableCount).toBe(6);
      expect(summary.cyclicSccCount).toBe(2); // (organizations <-> users) + (categories self-ref)
      expect(summary.deferredEdgeCount).toBe(2);

      // Verify omitted target column (`REFERENCES users`) resolves to `main.users.id`, NOT `main.users.member_user_id`.
      const rawSchema = await introspector.introspect({}, controller.signal);
      expect(rawSchema.ok).toBe(true);
      if (rawSchema.ok) {
        const membershipsTable = rawSchema.value.tables.find((t) => t.name === 'memberships');
        expect(membershipsTable?.foreignKeys[0]?.toColumns).toEqual(['id']);

        const usersTable = rawSchema.value.tables.find((t) => t.name === 'users');
        const phoneCol = usersTable?.columns.find((c) => c.name === 'phone');
        expect(phoneCol?.isUnique).toBe(false);

        const uniqueIdxNames = (usersTable?.uniqueConstraints ?? []).map((u) => u.name);
        expect(uniqueIdxNames).not.toContain('idx_users_partial_phone');
        expect(uniqueIdxNames).not.toContain('idx_users_expr_handle');
      }

      // Verify insertion order respects parent->child for products -> order_items.
      const productsIdx = plan.insertionOrder.indexOf('main.products');
      const itemsIdx = plan.insertionOrder.indexOf('main.order_items');
      expect(productsIdx).toBeGreaterThanOrEqual(0);
      expect(itemsIdx).toBeGreaterThan(productsIdx);

      // Verify DSU groups users.email and order_items.buyer_email together.
      const emailClass = plan.equivalenceClasses.find(
        (eq) => eq.canonicalDomainKey === 'main.users.email',
      );
      expect(emailClass?.members).toEqual(['main.order_items.buyer_email', 'main.users.email']);

      // Verify PII detection: generic `contact_value` boosted via sample, generated `display_tag` skipped, products.name ignored.
      const byCol = new Map(piiFindings.map((f) => [`${f.table}.${f.column}`, f]));
      expect(byCol.get('main.users.email')?.category).toBe('email');
      expect(byCol.get('main.users.full_name')?.category).toBe('full_name');
      expect(byCol.get('main.users.contact_value')?.category).toBe('email');
      expect(byCol.get('main.users.contact_value')?.source).toBe('sample');
      expect(byCol.has('main.users.display_tag')).toBe(false);
      expect(byCol.has('main.products.name')).toBe(false);
    } finally {
      await introspector.close();
    }
  });
});
