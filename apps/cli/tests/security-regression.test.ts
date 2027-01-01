import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asColumnName,
  asTableId,
  parseGraftConfig,
  type GraftConfig,
} from '@ghost-alpha/graftdb-contracts';
import {
  JsonlArtifactVerifier,
  compilePgFilter,
  formatPgLiteral,
  formatSqliteLiteral,
  loadGraftConfigFile,
  redactPgUrl,
  saveGraftConfigFile,
  validatePostgresTargetSafety,
  validateSqliteTargetSafety,
} from '@ghost-alpha/graftdb-adapters';
import { runCli } from '../src/cli.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'graftdb-sec-reg-'));
  tempDirs.push(dir);
  return dir;
}

async function sha256Of(filePath: string): Promise<string> {
  const data = await readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

function createIoCapture(): {
  readonly io: { readonly stdout: (t: string) => void; readonly stderr: (t: string) => void };
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (t) => {
        out += t;
      },
      stderr: (t) => {
        err += t;
      },
    },
    getStdout: () => out,
    getStderr: () => err,
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Security regression suite', () => {
  it('rejects inline database URIs and raw secret values in config parsing, loading, and saving', async () => {
    const forbiddenValues = [
      'postgres://admin:secret@db.internal:5432/prod',
      'postgresql://user:pass@localhost/app',
      'mysql://root:pw@localhost/shop',
      'file:./local.sqlite',
      'http://example.com/creds',
      'lowercase_secret_value',
      'sk-live-12345',
    ];

    for (const bad of forbiddenValues) {
      const parsed = parseGraftConfig({
        version: 1,
        dialect: 'postgres',
        sourceEnv: bad,
        secretEnv: 'GRAFTDB_SECRET',
        targets: [{ mode: 'full', table: 'public.users' }],
      });
      expect(parsed.ok, `Expected sourceEnv "${bad}" to be rejected`).toBe(false);

      const badTarget = parseGraftConfig({
        version: 1,
        dialect: 'postgres',
        sourceEnv: 'GRAFTDB_SOURCE_URL',
        targetEnv: bad,
        secretEnv: 'GRAFTDB_SECRET',
        targets: [{ mode: 'full', table: 'public.users' }],
      });
      expect(badTarget.ok, `Expected targetEnv "${bad}" to be rejected`).toBe(false);

      const badSecret = parseGraftConfig({
        version: 1,
        dialect: 'postgres',
        sourceEnv: 'GRAFTDB_SOURCE_URL',
        secretEnv: bad,
        targets: [{ mode: 'full', table: 'public.users' }],
      });
      expect(badSecret.ok, `Expected secretEnv "${bad}" to be rejected`).toBe(false);
    }

    const dir = await makeTempDir();
    const yamlPath = join(dir, 'graftdb.yaml');
    await writeFile(
      yamlPath,
      [
        'version: 1',
        'dialect: postgres',
        'sourceEnv: postgres://leaked:pw@localhost/db',
        'secretEnv: GRAFTDB_SECRET',
        'targets:',
        '  - mode: full',
        '    table: public.users',
        '',
      ].join('\n'),
      'utf8',
    );
    const loaded = await loadGraftConfigFile(yamlPath);
    expect(loaded.ok).toBe(false);

    const invalidSaveConfig: GraftConfig = {
      version: 1,
      dialect: 'postgres',
      sourceEnv: 'postgres://leaked:pw@localhost/db',
      secretEnv: 'GRAFTDB_SECRET',
      onUnbreakableCycle: 'error',
      targets: [{ mode: 'full', table: 'public.users' }],
    };
    const saved = await saveGraftConfigFile(join(dir, 'should-not-exist.yaml'), invalidSaveConfig);
    expect(saved.ok).toBe(false);

    // Repository example config must always validate cleanly against GraftConfigSchema.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const exampleLoaded = await loadGraftConfigFile(join(repoRoot, 'graftdb.example.yaml'));
    expect(exampleLoaded.ok).toBe(true);
  });

  it('redacts userinfo passwords and sensitive query parameters from PostgreSQL URLs', () => {
    const raw =
      'postgresql://alice:s3cr3tPass@db.internal:5432/app?sslmode=require&password=qpass&sslpassword=kpass&sslkey=/tmp/key.pem&token=tok123&secret=topsec';
    const redacted = redactPgUrl(raw);
    expect(redacted).not.toContain('s3cr3tPass');
    expect(redacted).not.toContain('qpass');
    expect(redacted).not.toContain('kpass');
    expect(redacted).not.toContain('/tmp/key.pem');
    expect(redacted).not.toContain('tok123');
    expect(redacted).not.toContain('topsec');
    expect(redacted).toContain('sslmode=require');
  });

  it('prevents SQL injection via Filter AST, literal formatting, and adversarial SQLite identifiers', async () => {
    const allowed = new Set([asColumnName('id'), asColumnName('email')]);
    const tableId = asTableId('public.users');

    const badCol = compilePgFilter(
      { kind: 'cmp', op: 'eq', column: 'id; DROP TABLE users;--', value: 1 },
      tableId,
      allowed,
      1,
    );
    expect(badCol.ok).toBe(false);

    const injectionPayload = "' OR 1=1 --";
    const safeFilter = compilePgFilter(
      { kind: 'cmp', op: 'eq', column: 'email', value: injectionPayload },
      tableId,
      allowed,
      1,
    );
    expect(safeFilter.ok).toBe(true);
    if (safeFilter.ok) {
      expect(safeFilter.value.sql).toBe('"email" = $1');
      expect(safeFilter.value.sql).not.toContain(injectionPayload);
      expect(safeFilter.value.params).toEqual([injectionPayload]);
    }

    expect(formatSqliteLiteral("O'Reilly")).toBe("'O''Reilly'");
    expect(formatSqliteLiteral('ab\0cd')).toBe("CAST(X'6162006364' AS TEXT)");
    expect(() => formatPgLiteral('ab\0cd')).toThrow(/NUL/i);
    expect(formatPgLiteral("a\\b\nc'd")).toBe("E'a\\\\b\\nc''d'");

    // Adversarial quoted table/column names in SQLite
    const dir = await makeTempDir();
    const dbPath = join(dir, 'adversarial.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE "weird""tbl" (
          "id" INTEGER PRIMARY KEY,
          "email ""x""" TEXT NOT NULL
        );
        INSERT INTO "weird""tbl" ("id", "email ""x""") VALUES (1, 'safe@adversarial.example');
      `);
    } finally {
      db.close();
    }

    const outSql = join(dir, 'adv.sql');
    const cap = createIoCapture();
    const exitCode = await runCli(
      ['pull', '--db', dbPath, '--out', outSql, '--format', 'sql', '--target', 'main.weird"tbl'],
      new AbortController().signal,
      cap.io,
      { GRAFTDB_SECRET: 'sec-regression-key-1234' },
    );
    // Target shorthand regex rejects injected quotes safely with exit code 2.
    expect(exitCode).toBe(2);

    // Inspect still reads and quotes adversarial schema identifiers safely.
    const inspectCap = createIoCapture();
    const inspectCode = await runCli(
      ['inspect', '--db', dbPath, '--json'],
      new AbortController().signal,
      inspectCap.io,
    );
    expect(inspectCode).toBe(0);
    expect(inspectCap.getStdout()).toContain('weird');
  });

  it('enforces SQLite symlink inode overwrite guard and PostgreSQL loopback target safety', async () => {
    const dir = await makeTempDir();
    const srcDb = join(dir, 'source.sqlite');
    await writeFile(srcDb, 'sqlite-placeholder', 'utf8');
    const aliasLink = join(dir, 'alias.sqlite');
    await symlink(srcDb, aliasLink);

    expect(validateSqliteTargetSafety(srcDb, srcDb).ok).toBe(false);
    expect(validateSqliteTargetSafety(srcDb, aliasLink).ok).toBe(false);
    expect(validateSqliteTargetSafety(srcDb, join(dir, 'subset.sqlite')).ok).toBe(true);

    // Loopback normalization blocks overwriting same DB via localhost vs 127.0.0.1 vs ::1
    expect(
      validatePostgresTargetSafety(
        'postgres://u:p@localhost:5432/app',
        'postgres://u:p@127.0.0.1:5432/app',
        false,
      ).ok,
    ).toBe(false);
    expect(
      validatePostgresTargetSafety(
        'postgres://u:p@127.0.0.1:5432/app',
        'postgres://u:p@[::1]:5432/app',
        false,
      ).ok,
    ).toBe(false);

    // Remote host blocked unless explicitly allowed
    expect(
      validatePostgresTargetSafety(
        'postgres://u:p@localhost:5432/app',
        'postgres://u:p@prod.example.com:5432/app',
        false,
      ).ok,
    ).toBe(false);
    expect(
      validatePostgresTargetSafety(
        'postgres://u:p@localhost:5432/app',
        'postgres://u:p@prod.example.com:5432/app',
        true,
      ).ok,
    ).toBe(true);
  });

  it('keeps source SQLite immutable, blocks manifest traversal, and catches injected PII canaries', async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, 'source.sqlite');
    const canary = 'canary.person@sensitive.example';
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          full_name TEXT NOT NULL
        );
        INSERT INTO users (id, email, full_name) VALUES (1, '${canary}', 'Canary Person');
      `);
    } finally {
      db.close();
    }

    const beforeHash = await sha256Of(dbPath);

    const inspectCap = createIoCapture();
    expect(
      await runCli(
        ['inspect', '--db', dbPath, '--sample'],
        new AbortController().signal,
        inspectCap.io,
      ),
    ).toBe(0);

    const outSql = join(dir, 'clean.sql');
    const pullCap = createIoCapture();
    expect(
      await runCli(
        ['pull', '--db', dbPath, '--out', outSql, '--format', 'sql', '--target', 'users:10'],
        new AbortController().signal,
        pullCap.io,
        { GRAFTDB_SECRET: 'sec-test-secret-key-999' },
      ),
    ).toBe(0);

    // Source database must remain byte-for-byte untouched.
    expect(await sha256Of(dbPath)).toBe(beforeHash);

    // Clean dump passes canary check.
    const cleanVerifyCap = createIoCapture();
    expect(
      await runCli(
        ['verify', '--kind', 'sql', '--target', outSql, '--canary', canary],
        new AbortController().signal,
        cleanVerifyCap.io,
      ),
    ).toBe(0);

    // Poisoned dump fails canary check.
    const poisonedSql = join(dir, 'poisoned.sql');
    const cleanText = await readFile(outSql, 'utf8');
    await writeFile(poisonedSql, `${cleanText}\n-- leaked ${canary}\n`, 'utf8');
    const poisonVerifyCap = createIoCapture();
    expect(
      await runCli(
        ['verify', '--kind', 'sql', '--target', poisonedSql, '--canary', canary],
        new AbortController().signal,
        poisonVerifyCap.io,
      ),
    ).toBe(1);

    // JsonlArtifactVerifier fails closed on manifest.json path traversal.
    const escapeDir = join(dir, 'jsonl-escape');
    const outsideFile = join(dir, 'outside.jsonl');
    await writeFile(outsideFile, `{"email":"${canary}"}\n`, 'utf8');
    await mkdir(escapeDir, { recursive: true });
    await writeFile(
      join(escapeDir, 'manifest.json'),
      JSON.stringify({
        totalRows: 1,
        tableRowCounts: { 'main.users': 1 },
        deferredUpdateCount: 0,
        insertionOrder: ['main.users'],
        sha256: { '../outside.jsonl': '0'.repeat(64) },
      }),
      'utf8',
    );
    const verifier = new JsonlArtifactVerifier(escapeDir);
    const scanRes = await verifier.scanForCanaries([canary], new AbortController().signal);
    expect(scanRes.ok).toBe(true);
    if (scanRes.ok) {
      expect(scanRes.value.passed).toBe(false);
      expect(scanRes.value.violations?.join(' ')).toContain(
        'Rejected path outside artifact directory: ../outside.jsonl',
      );
    }
    const riRes = await verifier.checkReferentialIntegrity(new AbortController().signal);
    expect(riRes.ok).toBe(true);
    if (riRes.ok) {
      expect(riRes.value.passed).toBe(false);
      expect(riRes.value.violations?.join(' ')).toContain(
        'Rejected path outside artifact directory: ../outside.jsonl',
      );
    }
    await verifier.close();
  });
});
