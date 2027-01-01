import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeIo() {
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

describe('graftdb diff CLI (CI PII drift gate)', () => {
  it('fails (exit 1) when a new PII column is uncovered and passes (exit 0) once covered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graftdb-diff-cli-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'app.sqlite');
    const cfgPath = join(dir, 'graftdb.yaml');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL,
        phone TEXT
      );
    `);
    db.close();

    writeFileSync(
      cfgPath,
      [
        'version: 1',
        'dialect: sqlite',
        'sourceEnv: GRAFTDB_SOURCE_URL',
        'secretEnv: GRAFTDB_SECRET',
        'targets:',
        '  - mode: full',
        '    table: users',
        'pii:',
        '  - table: users',
        '    column: email',
        '    transformer: email',
        '',
      ].join('\n'),
      'utf8',
    );

    const failIo = makeIo();
    const failCode = await runCli(
      ['diff', '--config', cfgPath, '--db', dbPath, '--json'],
      new AbortController().signal,
      failIo.io,
      {},
    );
    expect(failCode).toBe(1);
    const failJson = JSON.parse(failIo.getStdout()) as {
      passed: boolean;
      uncoveredPii: { column: string }[];
    };
    expect(failJson.passed).toBe(false);
    expect(failJson.uncoveredPii.map((f) => f.column)).toContain('phone');

    writeFileSync(
      cfgPath,
      [
        'version: 1',
        'dialect: sqlite',
        'sourceEnv: GRAFTDB_SOURCE_URL',
        'secretEnv: GRAFTDB_SECRET',
        'targets:',
        '  - mode: full',
        '    table: users',
        'pii:',
        '  - table: users',
        '    column: email',
        '    transformer: email',
        '  - table: users',
        '    column: phone',
        '    transformer: phone',
        '',
      ].join('\n'),
      'utf8',
    );

    const passIo = makeIo();
    const passCode = await runCli(
      ['diff', '--config', cfgPath, '--db', dbPath],
      new AbortController().signal,
      passIo.io,
      {},
    );
    expect(passCode).toBe(0);
    expect(passIo.getStdout()).toContain('[PASS]');
  });
});
