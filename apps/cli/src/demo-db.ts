import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GraftConfig } from '@ghost-alpha/graftdb-contracts';

export interface DemoDatabaseHandle {
  readonly dir: string;
  readonly dbPath: string;
  readonly config: GraftConfig;
  readonly cleanup: () => void;
}

/**
 * Materializes a synthetic SaaS SQLite database featuring cyclic FKs (`organizations <-> users`),
 * realistic PII columns, and `email_verified_at` timestamp columns inside an isolated `0o700` temp dir.
 */
export async function createDemoDatabase(): Promise<DemoDatabaseHandle> {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-demo-'));
  const dbPath = join(dir, 'demo-saas.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE plans (
        id INTEGER PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        monthly_cents INTEGER NOT NULL
      );
      CREATE TABLE organizations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        plan_id INTEGER NOT NULL REFERENCES plans(id),
        owner_id INTEGER REFERENCES users(id)
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id),
        email TEXT NOT NULL UNIQUE,
        email_verified_at TEXT,
        full_name TEXT NOT NULL,
        phone TEXT,
        ip_address TEXT,
        role TEXT NOT NULL
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        organization_id INTEGER NOT NULL REFERENCES organizations(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        sku TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        unit_cents INTEGER NOT NULL
      );

      PRAGMA foreign_keys = OFF;
      INSERT INTO plans (id, code, name, monthly_cents) VALUES
        (1, 'starter', 'Starter', 2900),
        (2, 'pro', 'Pro', 9900),
        (3, 'enterprise', 'Enterprise', 29900);
      INSERT INTO organizations (id, name, plan_id, owner_id) VALUES
        (1, 'Northwind Cloud', 2, 1),
        (2, 'Contoso Labs', 3, 3),
        (3, 'Fabrikam Retail', 1, 5);
      INSERT INTO users (id, organization_id, email, email_verified_at, full_name, phone, ip_address, role) VALUES
        (1, 1, 'alice.demo@northwind.example', '2026-01-10T09:00:00Z', 'Alice Carter', '+1-555-010-1001', '203.0.113.10', 'owner'),
        (2, 1, 'bob.demo@northwind.example', '2026-02-14T11:30:00Z', 'Bob Rivera', '+1-555-010-1002', '203.0.113.11', 'member'),
        (3, 2, 'carol.demo@contoso.example', '2026-03-01T08:15:00Z', 'Carol Nguyen', '+1-555-010-1003', '198.51.100.21', 'owner'),
        (4, 2, 'dave.demo@contoso.example', NULL, 'Dave Brooks', '+1-555-010-1004', '198.51.100.22', 'member'),
        (5, 3, 'eva.demo@fabrikam.example', '2026-04-22T14:45:00Z', 'Eva Patel', '+1-555-010-1005', '192.0.2.33', 'owner'),
        (6, 3, 'frank.demo@fabrikam.example', '2026-05-05T16:20:00Z', 'Frank Kim', '+1-555-010-1006', '192.0.2.34', 'member');
      INSERT INTO orders (id, organization_id, user_id, status, total_cents, created_at) VALUES
        (101, 1, 1, 'paid', 9900, '2026-06-01T10:00:00Z'),
        (102, 1, 2, 'failed', 19800, '2026-06-02T12:00:00Z'),
        (103, 2, 3, 'paid', 29900, '2026-06-03T14:00:00Z'),
        (104, 2, 4, 'failed', 29900, '2026-06-04T15:30:00Z'),
        (105, 3, 5, 'paid', 2900, '2026-06-05T09:15:00Z'),
        (106, 3, 6, 'refunded', 5800, '2026-06-06T18:00:00Z');
      INSERT INTO order_items (id, order_id, sku, quantity, unit_cents) VALUES
        (1001, 101, 'SEAT-PRO', 1, 9900),
        (1002, 102, 'SEAT-PRO', 2, 9900),
        (1003, 103, 'PLAN-ENT', 1, 29900),
        (1004, 104, 'PLAN-ENT', 1, 29900),
        (1005, 105, 'SEAT-STR', 1, 2900),
        (1006, 106, 'SEAT-STR', 2, 2900);
      PRAGMA foreign_keys = ON;
    `);
  } finally {
    db.close();
  }

  const config: GraftConfig = {
    version: 1,
    dialect: 'sqlite',
    sourceEnv: 'GRAFTDB_SOURCE_URL',
    secretEnv: 'GRAFTDB_SECRET',
    onUnbreakableCycle: 'error',
    targets: [
      {
        mode: 'sample',
        table: 'main.orders',
        limit: 2,
        orderBy: [{ column: 'id', direction: 'desc' }],
        where: { kind: 'cmp', op: 'eq', column: 'status', value: 'failed' },
      },
    ],
  };

  return {
    dir,
    dbPath,
    config,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
