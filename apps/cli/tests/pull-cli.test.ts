import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

function makeFixture(): { dir: string; dbPath: string; configPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-pull-cli-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'app.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
      INSERT INTO users VALUES (1, 'cli.canary@example.test');
    `);
  } finally {
    db.close();
  }
  const configPath = join(dir, 'graftdb.yaml');
  writeFileSync(
    configPath,
    [
      'version: 1',
      'dialect: sqlite',
      'sourceEnv: GRAFTDB_SOURCE_URL',
      'secretEnv: GRAFTDB_SECRET',
      'targets:',
      '  - mode: full',
      '    table: users',
      '',
    ].join('\n'),
    'utf8',
  );
  return { dir, dbPath, configPath };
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

describe('graftdb pull CLI', () => {
  it('refuses to run when secret env var is missing', async () => {
    const { dir, dbPath, configPath } = makeFixture();
    const { io, getStderr } = captureIo();
    const code = await runCli(
      ['pull', '--db', dbPath, '--out', join(dir, 'out.sql'), '--config', configPath],
      new AbortController().signal,
      io,
      {},
    );
    expect(code).toBe(2);
    expect(getStderr()).toContain('GRAFTDB_SECRET');
  });

  it('pulls SQL dump using --config and emits SHA-256 summary', async () => {
    const { dir, dbPath, configPath } = makeFixture();
    const outPath = join(dir, 'seed.sql');
    const { io, getStdout, getStderr } = captureIo();
    const code = await runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--out',
        outPath,
        '--format',
        'sql',
        '--config',
        configPath,
        '--include-ddl',
        '--json',
      ],
      new AbortController().signal,
      io,
      { GRAFTDB_SECRET: 'test-only-cli-secret' },
    );

    expect(code).toBe(0);
    expect(getStderr()).toBe('');
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, 'utf8')).not.toContain('cli.canary@example.test');
    const summary: unknown = JSON.parse(getStdout());
    expect(summary).toMatchObject({ format: 'sql', totalRows: 1, anonymizedColumnCount: 1 });
  });

  it('supports --target shorthand for quick zero-config pulls', async () => {
    const { dir, dbPath } = makeFixture();
    const outDir = join(dir, 'jsonl-out');
    const { io, getStdout } = captureIo();
    const code = await runCli(
      ['pull', '--db', dbPath, '--out', outDir, '--format', 'jsonl', '--target', 'users:1'],
      new AbortController().signal,
      io,
      { GRAFTDB_SECRET: 'test-only-cli-secret' },
    );
    expect(code).toBe(0);
    expect(getStdout()).toContain('GraftDB Pull Complete (sqlite -> jsonl)');
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true);
  });

  it('prints detailed CONFIG_VALIDATION field issues for invalid YAML', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graftdb-bad-yaml-'));
    tempDirs.push(dir);
    const badConfig = join(dir, 'graftdb.yaml');
    writeFileSync(
      badConfig,
      [
        'version: 1',
        'dialect: sqlite',
        'sourceEnv: postgres://bad/inline',
        'secretEnv: GRAFTDB_SECRET',
        'targets: []',
      ].join('\n'),
      'utf8',
    );
    const { io, getStderr } = captureIo();
    const code = await runCli(
      [
        'pull',
        '--db',
        join(dir, 'missing.sqlite'),
        '--out',
        join(dir, 'out.sql'),
        '--config',
        badConfig,
      ],
      new AbortController().signal,
      io,
      {},
    );
    expect(code).toBe(2);
    expect(getStderr()).toContain('sourceEnv');
    expect(getStderr()).toContain('targets');
  });

  it('supports --ephemeral-secret and --no-auto-pii without GRAFTDB_SECRET, plus graftdb demo', async () => {
    const { dir, dbPath } = makeFixture();
    const outPath = join(dir, 'ephemeral.sql');
    const ephIo = captureIo();
    const ephCode = await runCli(
      ['pull', '--db', dbPath, '--out', outPath, '--target', 'users:1', '--ephemeral-secret'],
      new AbortController().signal,
      ephIo.io,
      {},
    );
    expect(ephCode).toBe(0);
    expect(ephIo.getStderr()).toContain('ephemeral secret');

    const rawOut = join(dir, 'raw.sql');
    const noPiiIo = captureIo();
    const noPiiCode = await runCli(
      ['pull', '--db', dbPath, '--out', rawOut, '--target', 'users:1', '--no-auto-pii'],
      new AbortController().signal,
      noPiiIo.io,
      {},
    );
    expect(noPiiCode).toBe(0);

    const demoIo = captureIo();
    const demoCode = await runCli(['demo'], new AbortController().signal, demoIo.io, {});
    expect(demoCode).toBe(0);
    expect(demoIo.getStdout()).toContain('GraftDB Offline Demo');
    expect(demoIo.getStdout()).toContain('PASS');
  });

  it('supports --where safe expression filter and repeatable direct-sqlite --truncate', async () => {
    const { dir, dbPath } = makeFixture();
    const targetDb = join(dir, 'target.sqlite');
    const firstIo = captureIo();
    const firstCode = await runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--out',
        targetDb,
        '--format',
        'sqlite',
        '--target',
        'users',
        '--where',
        'id = 1',
      ],
      new AbortController().signal,
      firstIo.io,
      { GRAFTDB_SECRET: 'repeat-secret-key' },
    );
    expect(firstCode).toBe(0);

    // Re-running with --truncate succeeds cleanly without duplicate PK crash
    const secondIo = captureIo();
    const secondCode = await runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--out',
        targetDb,
        '--format',
        'sqlite',
        '--target',
        'users',
        '--where',
        'id = 1',
        '--truncate',
      ],
      new AbortController().signal,
      secondIo.io,
      { GRAFTDB_SECRET: 'repeat-secret-key' },
    );
    expect(secondCode).toBe(0);
  });

  it('streams progress stages to stderr when --progress is passed', async () => {
    const { dir, dbPath } = makeFixture();
    const outPath = join(dir, 'progress-out.sql');
    const ioCapture = captureIo();
    const code = await runCli(
      [
        'pull',
        '--db',
        dbPath,
        '--out',
        outPath,
        '--format',
        'sql',
        '--target',
        'users:2',
        '--progress',
      ],
      new AbortController().signal,
      ioCapture.io,
      { GRAFTDB_SECRET: 'progress-secret-key' },
    );
    expect(code).toBe(0);
    expect(ioCapture.getStderr()).toContain('[introspect]');
    expect(ioCapture.getStderr()).toContain('[plan]');
    expect(ioCapture.getStderr()).toContain('[complete]');
  });
});
