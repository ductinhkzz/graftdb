import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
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

function seedProdDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        phone TEXT,
        ip_address TEXT
      );
      CREATE TABLE tickets (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        title TEXT NOT NULL,
        priority TEXT NOT NULL
      );
      INSERT INTO users VALUES
        (1, 'ceo.private@corp.example', 'Private CEO', '+1-415-555-0199', '192.0.2.99'),
        (2, 'cto.private@corp.example', 'Private CTO', '+1-415-555-0188', '192.0.2.88'),
        (3, 'dev.private@corp.example', 'Private Dev', '+1-415-555-0177', '192.0.2.77');
      INSERT INTO tickets VALUES
        (1, 1, 'Webhook retry loop on 429', 'high'),
        (2, 2, 'Slow pagination on audit logs', 'medium'),
        (3, 3, 'Export CSV escapes quotes', 'low');
    `);
  } finally {
    db.close();
  }
}

const tempDir = await mkdtemp(join(tmpdir(), 'graftdb-demo-ai-'));
try {
  const prodPath = join(tempDir, 'staging-sensitive.sqlite');
  const sandboxPath = join(tempDir, 'agent-safe-sandbox.sqlite');
  const canary = 'ceo.private@corp.example';
  seedProdDb(prodPath);

  runCli(
    ['pull', '--db', prodPath, '--config', configPath, '--out', sandboxPath, '--format', 'sqlite'],
    { GRAFTDB_SECRET: 'ai-agent-sandbox-secret-2026' },
  );
  const verifyOut = runCli([
    'verify',
    '--kind',
    'sqlite',
    '--target',
    sandboxPath,
    '--canary',
    canary,
  ]);

  const sandbox = new DatabaseSync(sandboxPath, { readOnly: true });
  const rows = sandbox.prepare('SELECT id, email, full_name, phone, ip_address FROM users').all();
  sandbox.close();

  process.stdout.write(
    [
      '=== Recipe 3: PII-Free Local SQLite Sandbox for AI Coding Agents ===',
      verifyOut.trim(),
      '',
      'Rows your AI agent sees (zero real emails, phones, names, or IPs):',
      ...rows.map((r) => `  #${r.id}: ${r.email} | ${r.full_name} | ${r.phone} | ${r.ip_address}`),
      '',
    ].join('\n'),
  );
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
