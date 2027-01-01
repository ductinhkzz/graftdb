import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

function makeDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-verify-cli-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'sample.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
      INSERT INTO users VALUES (1, 'leak.canary@example.test');
    `);
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

function captureIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('graftdb verify CLI', () => {
  it('pulls SQLite dump and verifies PASS with zero canary leaks and matching SHA-256', async () => {
    const { dir, dbPath } = makeDb();
    const sqlPath = join(dir, 'seed.sql');
    const pullIo = captureIo();
    const pullCode = await runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--out',
        sqlPath,
        '--format',
        'sql',
        '--target',
        'users:1',
        '--include-ddl',
        '--json',
      ],
      new AbortController().signal,
      pullIo.io,
      { GRAFTDB_SECRET: 'verify-cli-secret' },
    );
    expect(pullCode).toBe(0);
    const pullPayload: unknown = JSON.parse(pullIo.getStdout());
    const sha256 =
      typeof pullPayload === 'object' && pullPayload !== null
        ? String(new Map(Object.entries(pullPayload)).get('sha256') ?? '')
        : '';

    const verifyIo = captureIo();
    const verifyCode = await runCli(
      [
        'verify',
        '--kind',
        'sql',
        '--target',
        sqlPath,
        '--canary',
        'leak.canary@example.test',
        '--expected-sha256',
        sha256,
      ],
      new AbortController().signal,
      verifyIo.io,
    );
    expect(verifyCode).toBe(0);
    expect(verifyIo.getStdout()).toContain('PASS');
    expect(verifyIo.getStdout()).toContain('determinism');
  });

  it('exits 1 when a PII canary is detected in a database', async () => {
    const { dbPath } = makeDb();
    const io = captureIo();
    const code = await runCli(
      [
        'verify',
        '--kind',
        'sqlite',
        '--target',
        dbPath,
        '--canary',
        'leak.canary@example.test',
        '--json',
      ],
      new AbortController().signal,
      io.io,
    );
    expect(code).toBe(1);
    const parsed: unknown = JSON.parse(io.getStdout());
    expect(parsed).toMatchObject({ passed: false, targetKind: 'sqlite' });
  });

  it('supports --canary-file and renders [SKIP] honestly for PostgreSQL SQL dumps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graftdb-verify-p0-cli-'));
    tempDirs.push(dir);
    const pgDump = join(dir, 'pg.sql');
    writeFileSync(
      pgDump,
      "-- GraftDB deterministic SQL export (PostgreSQL)\nINSERT INTO users VALUES ('safe@example.test');\n",
      'utf8',
    );
    const canaryFile = join(dir, 'canaries.txt');
    writeFileSync(canaryFile, 'safe@example.test\n', 'utf8');

    const io = captureIo();
    const code = await runCli(
      ['verify', '--kind', 'sql', '--target', pgDump, '--canary-file', canaryFile],
      new AbortController().signal,
      io.io,
    );
    expect(code).toBe(1);
    expect(io.getStdout()).toContain('[SKIP] referential-integrity');
    expect(io.getStdout()).toContain('[FAIL] pii-canary');
  });
});
