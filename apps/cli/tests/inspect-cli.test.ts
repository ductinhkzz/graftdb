import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

function createTempSqliteDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-cli-test-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'sample.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE
      );
      INSERT INTO users (id, email) VALUES (1, 'test@example.test');
    `);
  } finally {
    db.close();
  }
  return dbPath;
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

describe('graftdb inspect CLI', () => {
  it('emits valid JSON inspect report and exits 0', async () => {
    const dbPath = createTempSqliteDb();
    const { io, getStdout, getStderr } = captureIo();
    const controller = new AbortController();

    const code = await runCli(['inspect', '--db', dbPath, '--json'], controller.signal, io);
    expect(code).toBe(0);
    expect(getStderr()).toBe('');

    const parsed: unknown = JSON.parse(getStdout());
    expect(parsed).toMatchObject({
      summary: {
        dialect: 'sqlite',
        tableCount: 1,
        piiFindingCount: 1,
      },
    });
  });

  it('emits readable text report and exits 0', async () => {
    const dbPath = createTempSqliteDb();
    const { io, getStdout } = captureIo();
    const code = await runCli(['inspect', '--db', dbPath], new AbortController().signal, io);
    expect(code).toBe(0);
    expect(getStdout()).toContain('GraftDB Schema Inspection (sqlite)');
    expect(getStdout()).toContain('main.users.email');
  });

  it('fails cleanly when --db file does not exist', async () => {
    const { io, getStderr } = captureIo();
    const code = await runCli(
      ['inspect', '--db', '/nonexistent/missing.sqlite'],
      new AbortController().signal,
      io,
    );
    expect(code).toBe(1);
    expect(getStderr()).toContain('not found');
  });
});
