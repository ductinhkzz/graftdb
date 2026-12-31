import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

function seedSource(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        total_cents INTEGER NOT NULL
      );
      INSERT INTO users VALUES
        (1, 'founder@acme-ci.example', 'Founder One'),
        (2, 'buyer@acme-ci.example', 'Buyer Two'),
        (3, 'ops@acme-ci.example', 'Ops Three');
    `);
    const insOrder = db.prepare('INSERT INTO orders VALUES (?, ?, ?)');
    for (let i = 1; i <= 25; i += 1) {
      insOrder.run(i, ((i - 1) % 3) + 1, 1500 + i * 250);
    }
  } finally {
    db.close();
  }
}

const tempDir = await mkdtemp(join(tmpdir(), 'graftdb-demo-ci-'));
try {
  const dbPath = join(tempDir, 'source.sqlite');
  const outA = join(tempDir, 'prisma-seed-a');
  const outB = join(tempDir, 'prisma-seed-b');
  const canary = 'founder@acme-ci.example';
  seedSource(dbPath);

  const env = { GRAFTDB_SECRET: 'ci-deterministic-seed-secret-2026' };
  const runA = JSON.parse(
    runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--config',
        configPath,
        '--out',
        outA,
        '--format',
        'ts-seed',
        '--framework',
        'prisma',
        '--json',
      ],
      env,
    ),
  );
  const runB = JSON.parse(
    runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--config',
        configPath,
        '--out',
        outB,
        '--format',
        'ts-seed',
        '--framework',
        'prisma',
        '--json',
      ],
      env,
    ),
  );

  const verifyOut = runCli([
    'verify',
    '--kind',
    'jsonl',
    '--target',
    outA,
    '--canary',
    canary,
    '--expected-sha256',
    runA.sha256,
  ]);
  const seedTs = await readFile(join(outA, 'seed.ts'), 'utf8');

  process.stdout.write(
    [
      '=== Recipe 2: Deterministic Prisma CI Seed + Automated Leak Gate ===',
      `Run A manifest SHA-256: ${runA.sha256}`,
      `Run B manifest SHA-256: ${runB.sha256}`,
      `Byte-for-byte match:    ${runA.sha256 === runB.sha256 ? 'YES (flaky CI eliminated)' : 'NO'}`,
      '',
      verifyOut.trim(),
      '',
      'Generated prisma/seed.ts (first 24 lines):',
      seedTs.split('\n').slice(0, 24).join('\n'),
      '',
    ].join('\n'),
  );
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
