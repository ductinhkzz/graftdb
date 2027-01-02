import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runDiffCommand } from '../src/commands/diff.js';
import { runInitCommand } from '../src/commands/init.js';
import { runPullCommand } from '../src/commands/pull.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-v05-cli-'));
  tempDirs.push(dir);
  return dir;
}

function makeIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
    },
    get stdout() {
      return out;
    },
    get stderr() {
      return err;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.5.0 CLI workflows', () => {
  it('supports zero-secret init and diff with --schema-file (markdown & json)', async () => {
    const dir = makeTempDir();
    const schemaPath = join(dir, 'schema.prisma');
    const configPath = join(dir, 'graftdb.yaml');
    writeFileSync(
      schemaPath,
      `datasource db {
  provider = "postgresql"
}

model User {
  id    Int    @id
  email String @unique
  phone String
  @@map("users")
}
`,
      'utf8',
    );

    const initIo = makeIo();
    const initCode = await runInitCommand(
      ['--schema-file', schemaPath, '--out', configPath, '--no-env-file'],
      new AbortController().signal,
      initIo.io,
      {},
    );
    expect(initCode).toBe(0);
    expect(readFileSync(configPath, 'utf8')).toContain('users');

    // Add a new uncovered PII column to simulate a PR migration.
    writeFileSync(
      schemaPath,
      `datasource db {
  provider = "postgresql"
}

model User {
  id       Int    @id
  email    String @unique
  phone    String
  password String
  @@map("users")
}
`,
      'utf8',
    );

    const diffIo = makeIo();
    const diffCode = await runDiffCommand(
      [
        '--config',
        configPath,
        '--schema-file',
        schemaPath,
        '--format',
        'markdown',
        '--no-env-file',
      ],
      new AbortController().signal,
      diffIo.io,
      {},
    );
    expect(diffCode).toBe(1);
    expect(diffIo.stdout).toContain('### GraftDB PII Drift Check — FAIL');
    expect(diffIo.stdout).toContain('password');
  });

  it('supports --skip-pkless and --on-conflict do-nothing on graftdb pull', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'app.sqlite');
    const outSql = join(dir, 'subset.sql');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
        CREATE TABLE audit_log (msg TEXT NOT NULL);
        INSERT INTO users VALUES (1, 'bob@example.test');
        INSERT INTO audit_log VALUES ('hello');
      `);
    } finally {
      db.close();
    }

    const pullIo = makeIo();
    const pullCode = await runPullCommand(
      [
        '--db',
        dbPath,
        '--out',
        outSql,
        '--format',
        'sql',
        '--target',
        'users:10',
        '--target',
        'audit_log:10',
        '--skip-pkless',
        '--on-conflict',
        'do-nothing',
        '--ephemeral-secret',
        '--no-env-file',
      ],
      new AbortController().signal,
      pullIo.io,
      {},
    );
    expect(pullCode).toBe(0);
    const sql = readFileSync(outSql, 'utf8');
    expect(sql).toContain('ON CONFLICT DO NOTHING;');
    expect(sql).not.toContain('audit_log');
    expect(pullIo.stdout).toContain('Skipped target table');
  });
});
