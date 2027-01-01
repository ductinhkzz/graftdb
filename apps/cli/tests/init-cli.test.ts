import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

function createFixtureDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-init-test-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL
      );
      CREATE TABLE audit_logs (
        message TEXT NOT NULL
      );
      INSERT INTO users (id, email, full_name) VALUES
        (1, 'init.alice.canary@example.test', 'Alice Canary');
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

describe('graftdb init CLI', () => {
  it('generates secret-free graftdb.yaml and roundtrips through pull and verify', async () => {
    const { dir, dbPath } = createFixtureDb();
    const configPath = join(dir, 'graftdb.yaml');
    const outSql = join(dir, 'subset.sql');

    const initIo = captureIo();
    const initCode = await runCli(
      [
        'init',
        '--db',
        dbPath,
        '--out',
        configPath,
        '--source-env',
        'MY_APP_DB_URL',
        '--secret-env',
        'MY_SEED_KEY',
        '--target-limit',
        '50',
        '--json',
      ],
      new AbortController().signal,
      initIo.io,
    );
    expect(initCode, initIo.getStderr()).toBe(0);

    const summary: unknown = JSON.parse(initIo.getStdout());
    expect(summary).toMatchObject({
      dialect: 'sqlite',
      sourceEnv: 'MY_APP_DB_URL',
      secretEnv: 'MY_SEED_KEY',
      targetCount: 1,
    });

    const yamlText = readFileSync(configPath, 'utf8');
    expect(yamlText).toContain('MY_APP_DB_URL');
    expect(yamlText).toContain('MY_SEED_KEY');
    expect(yamlText).not.toContain(dbPath);
    expect(yamlText).not.toContain('init.alice.canary@example.test');

    const pullIo = captureIo();
    const pullCode = await runCli(
      ['pull', '--config', configPath, '--out', outSql, '--format', 'sql', '--include-ddl'],
      new AbortController().signal,
      pullIo.io,
      { MY_APP_DB_URL: dbPath, MY_SEED_KEY: 'local-init-roundtrip-secret' },
    );
    expect(pullCode, pullIo.getStderr()).toBe(0);

    const verifyIo = captureIo();
    const verifyCode = await runCli(
      [
        'verify',
        '--kind',
        'sql',
        '--target',
        outSql,
        '--canary',
        'init.alice.canary@example.test',
        '--json',
      ],
      new AbortController().signal,
      verifyIo.io,
    );
    expect(verifyCode, verifyIo.getStderr()).toBe(0);
    const verifyParsed: unknown = JSON.parse(verifyIo.getStdout());
    expect(verifyParsed).toMatchObject({ passed: true });
  });

  it('refuses to overwrite existing file without --force and overwrites with --force', async () => {
    const { dir, dbPath } = createFixtureDb();
    const configPath = join(dir, 'existing.yaml');
    writeFileSync(configPath, 'version: 1\n', 'utf8');

    const refuseIo = captureIo();
    const refuseCode = await runCli(
      ['init', '--db', dbPath, '--out', configPath],
      new AbortController().signal,
      refuseIo.io,
    );
    expect(refuseCode).toBe(2);
    expect(refuseIo.getStderr()).toContain('--force');

    const forceIo = captureIo();
    const forceCode = await runCli(
      ['init', '--db', dbPath, '--out', configPath, '--force'],
      new AbortController().signal,
      forceIo.io,
    );
    expect(forceCode, forceIo.getStderr()).toBe(0);
    expect(readFileSync(configPath, 'utf8')).toContain('GRAFTDB_SOURCE_URL');
  });

  it('rejects unknown --preset values with exit code 2', async () => {
    const { dir, dbPath } = createFixtureDb();
    const io = captureIo();
    const code = await runCli(
      ['init', '--db', dbPath, '--out', join(dir, 'preset.yaml'), '--preset', 'invalid_preset'],
      new AbortController().signal,
      io.io,
    );
    expect(code).toBe(2);
    expect(io.getStderr()).toContain('supabase');
  });
});
