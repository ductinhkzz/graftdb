import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const exampleDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(exampleDir, '../..');
const cliPath = join(repoRoot, 'apps/cli/dist/cli.js');
const configPath = join(exampleDir, 'graftdb.yaml');

function runCli(args, env = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(`graftdb ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function seedSaasDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE organizations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        primary_owner_id INTEGER REFERENCES users(id)
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES organizations(id),
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES organizations(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL,
        total_cents INTEGER NOT NULL
      );
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        sku TEXT NOT NULL,
        qty INTEGER NOT NULL
      );
    `);

    const insOrg = db.prepare('INSERT INTO organizations VALUES (?, ?, ?)');
    const insUser = db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)');
    const insOrder = db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?)');
    const insItem = db.prepare('INSERT INTO order_items VALUES (?, ?, ?, ?)');

    db.exec('BEGIN');
    for (let o = 1; o <= 20; o += 1) {
      const ownerId = (o - 1) * 5 + 1;
      insOrg.run(o, `Tenant ${o}`, ownerId);
      for (let u = 0; u < 5; u += 1) {
        const userId = ownerId + u;
        insUser.run(userId, o, `vip.user${userId}@tenant${o}.example`, `Real Customer ${userId}`);
      }
    }
    let orderId = 1;
    let itemId = 1;
    for (let o = 1; o <= 20; o += 1) {
      for (let k = 0; k < 25; k += 1) {
        const userId = (o - 1) * 5 + (k % 5) + 1;
        // Only tenant 7 has failed billing orders causing the production bug.
        const status = o === 7 && k < 3 ? 'failed' : 'paid';
        insOrder.run(orderId, o, userId, status, 9900 + k * 500);
        for (let m = 0; m < 2; m += 1) {
          insItem.run(itemId, orderId, `PLAN-${(m % 2) + 1}`, 1);
          itemId += 1;
        }
        orderId += 1;
      }
    }
    db.exec('COMMIT; PRAGMA foreign_keys = ON;');
  } finally {
    db.close();
  }
}

const tempDir = await mkdtemp(join(tmpdir(), 'graftdb-demo-repro-'));
try {
  const dbPath = join(tempDir, 'prod-sim.sqlite');
  const dumpPath = join(tempDir, 'bug-repro.sql');
  const canary = 'vip.user31@tenant7.example';
  seedSaasDb(dbPath);
  const srcBytes = (await stat(dbPath)).size;

  const pullOut = runCli(
    [
      'pull',
      '--db',
      dbPath,
      '--config',
      configPath,
      '--out',
      dumpPath,
      '--format',
      'sql',
      '--include-ddl',
    ],
    { GRAFTDB_SECRET: 'demo-bug-repro-secret-2026' },
  );
  const verifyOut = runCli(['verify', '--kind', 'sql', '--target', dumpPath, '--canary', canary]);
  const dumpBytes = (await stat(dumpPath)).size;
  const dumpSql = await readFile(dumpPath, 'utf8');
  const anonUserLine = dumpSql
    .split('\n')
    .find((line) =>
      line.startsWith('INSERT INTO "users" ("id", "org_id", "email", "full_name") VALUES (31,'),
    );

  process.stdout.write(
    [
      '=== Recipe 1: Reproduce a Single Production Customer Bug Without PII ===',
      `Source DB:    20 tenants / 1,620 total rows (${(srcBytes / 1024).toFixed(1)} KB)`,
      `Subset Dump:  ${(dumpBytes / 1024).toFixed(1)} KB (only tenant #7 failed orders + full FK closure)`,
      '',
      pullOut.trim(),
      '',
      verifyOut.trim(),
      '',
      'Anonymized customer row #31 (was vip.user31@tenant7.example / Real Customer 31):',
      `  ${anonUserLine ?? '(row not found)'}`,
      '',
    ].join('\n'),
  );
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
