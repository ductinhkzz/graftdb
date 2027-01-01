import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { parseGraftConfig } from '@ghost-alpha/graftdb-contracts';
import { executePull, verifyArtifact } from '@ghost-alpha/graftdb-core';
import {
  JsonlArtifactVerifier,
  SeedScriptSink,
  SqlDumpSink,
  SqlDumpVerifier,
  SqliteDbVerifier,
  SqliteSourceAdapter,
  nodeHmacSha256,
  parsePrismaSchema,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-seed-verify-'));
  tempDirs.push(dir);
  return dir;
}

function makeSourceDb(dir: string): string {
  const dbPath = join(dir, 'source.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL
      );
      INSERT INTO users VALUES (1, 'canary.alice@example.test', 'Alice Canary');
    `);
  } finally {
    db.close();
  }
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SeedScriptSink and artifact verifiers', () => {
  it('generates prisma and drizzle streaming seed bundles that pass JsonlArtifactVerifier', async () => {
    const dir = makeTempDir();
    const sourcePath = makeSourceDb(dir);
    const prismaDir = join(dir, 'prisma-seed');
    const drizzleDir = join(dir, 'drizzle-seed');
    const secret = Buffer.from('seed-secret-v1', 'utf8');

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'full', table: 'users' }],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const source = new SqliteSourceAdapter(sourcePath);
    try {
      const pRes = await executePull(
        {
          source,
          sink: new SeedScriptSink({ outputDir: prismaDir, framework: 'prisma' }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'ts-seed', secretBytes: secret },
        new AbortController().signal,
      );
      expect(pRes.ok).toBe(true);
      expect(existsSync(join(prismaDir, 'seed.ts'))).toBe(true);
      expect(readFileSync(join(prismaDir, 'seed.ts'), 'utf8')).toContain('seedWithPrisma');

      const dRes = await executePull(
        {
          source,
          sink: new SeedScriptSink({ outputDir: drizzleDir, framework: 'drizzle' }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'ts-seed', secretBytes: secret },
        new AbortController().signal,
      );
      expect(dRes.ok).toBe(true);
      expect(readFileSync(join(drizzleDir, 'seed.ts'), 'utf8')).toContain('seedWithDrizzle');

      const verifyRes = await verifyArtifact(
        { verifier: new JsonlArtifactVerifier(prismaDir) },
        { targetKind: 'jsonl', canaries: ['canary.alice@example.test'] },
        new AbortController().signal,
      );
      expect(verifyRes.ok).toBe(true);
      if (verifyRes.ok) {
        expect(verifyRes.value.passed).toBe(true);
      }

      // Tampering with data file breaks manifest SHA-256 verification.
      const dataFile = join(prismaDir, 'data', 'main.users.jsonl');
      writeFileSync(dataFile, `${readFileSync(dataFile, 'utf8')}\n`, 'utf8');
      const tamperedRes = await verifyArtifact(
        { verifier: new JsonlArtifactVerifier(prismaDir) },
        { targetKind: 'jsonl' },
        new AbortController().signal,
      );
      expect(tamperedRes.ok).toBe(true);
      if (tamperedRes.ok) {
        expect(tamperedRes.value.passed).toBe(false);
      }
    } finally {
      await source.close();
    }
  });

  it('verifies SQLite DB and SQL dump replay including canary detection', async () => {
    const dir = makeTempDir();
    const sourcePath = makeSourceDb(dir);
    const sqlPath = join(dir, 'dump.sql');

    const srcVerify = await verifyArtifact(
      { verifier: new SqliteDbVerifier(sourcePath) },
      { targetKind: 'sqlite', canaries: ['canary.alice@example.test'] },
      new AbortController().signal,
    );
    expect(srcVerify.ok).toBe(true);
    if (srcVerify.ok) {
      // Source contains the canary, so verification must flag it!
      expect(srcVerify.value.passed).toBe(false);
      expect(srcVerify.value.checks.find((c) => c.kind === 'pii-canary')?.passed).toBe(false);
    }

    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'full', table: 'users' }],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const source = new SqliteSourceAdapter(sourcePath);
    try {
      const ddl = await source.readSourceDdl();
      if (!ddl.ok) throw new Error(ddl.error.message);
      const pullRes = await executePull(
        {
          source,
          sink: new SqlDumpSink({ outputPath: sqlPath, ddlStatements: ddl.value }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'sql', secretBytes: Buffer.from('k', 'utf8') },
        new AbortController().signal,
      );
      expect(pullRes.ok).toBe(true);
    } finally {
      await source.close();
    }

    const sqlVerify = await verifyArtifact(
      { verifier: new SqlDumpVerifier(sqlPath) },
      { targetKind: 'sql', canaries: ['canary.alice@example.test'] },
      new AbortController().signal,
    );
    expect(sqlVerify.ok).toBe(true);
    if (sqlVerify.ok) {
      expect(sqlVerify.value.passed).toBe(true);
      expect(sqlVerify.value.digest).toMatch(/^[0-9a-f]{64}$/);
    }

    // Wildcard chars `_` / `%` in canary must match literally, not as SQL LIKE wildcards.
    const wildcardCanary = await verifyArtifact(
      { verifier: new SqliteDbVerifier(sourcePath) },
      { targetKind: 'sqlite', canaries: ['canary_alice@example.test', 'canary%alice'] },
      new AbortController().signal,
    );
    expect(wildcardCanary.ok).toBe(true);
    if (wildcardCanary.ok) {
      expect(wildcardCanary.value.passed).toBe(true);
    }

    // Manifest path traversal must be rejected without touching files outside artifact dir.
    const evilDir = join(dir, 'evil-manifest');
    await (await import('node:fs/promises')).mkdir(evilDir);
    writeFileSync(
      join(evilDir, 'manifest.json'),
      JSON.stringify({ version: 1, sha256: { '../../outside.txt': 'deadbeef' } }),
      'utf8',
    );
    const traversalVerify = await verifyArtifact(
      { verifier: new JsonlArtifactVerifier(evilDir) },
      { targetKind: 'jsonl', canaries: ['x'] },
      new AbortController().signal,
    );
    expect(traversalVerify.ok).toBe(true);
    if (traversalVerify.ok) {
      expect(traversalVerify.value.passed).toBe(false);
      expect(
        traversalVerify.value.checks[0]?.violations?.some((v) => v.includes('outside artifact')),
      ).toBe(true);
    }
  });

  it('parses schema.prisma (@map, @@map, @@schema, @@id, DateTime) and emits zero-glue seedPrismaClient', async () => {
    const schemaText = `
      model UserAccount {
        id         Int      @id
        emailAddr  String   @unique @map("email_addr")
        createdAt  DateTime @map("created_at")
        @@map("user_accounts")
        @@schema("public")
      }
      model TenantItem {
        tenantId Int    @map("tenant_id")
        sku      String
        @@id([tenantId, sku])
        @@map("tenant_items")
      }
    `;
    const mappings = parsePrismaSchema(schemaText);
    expect(mappings).toHaveLength(2);
    expect(mappings[0]?.delegateName).toBe('userAccount');
    expect(mappings[0]?.columnToField['email_addr']).toBe('emailAddr');
    expect(mappings[0]?.dateTimeFields).toContain('createdAt');
    expect(mappings[1]?.compoundIdName).toBe('tenantId_sku');

    const dir = makeTempDir();
    const dbPath = join(dir, 'prisma-map.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE user_accounts (
          id INTEGER PRIMARY KEY,
          email_addr TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        );
        INSERT INTO user_accounts VALUES (1, 'prisma.canary@example.test', '2026-06-01T10:00:00Z');
      `);
    } finally {
      db.close();
    }

    const outDir = join(dir, 'prisma-auto-seed');
    const source = new SqliteSourceAdapter(dbPath);
    try {
      const cfg = parseGraftConfig({
        version: 1,
        dialect: 'sqlite',
        sourceEnv: 'GRAFTDB_SOURCE_URL',
        secretEnv: 'GRAFTDB_SECRET',
        targets: [{ mode: 'full', table: 'user_accounts' }],
      });
      if (!cfg.ok) throw new Error('Invalid config');
      const res = await executePull(
        {
          source,
          sink: new SeedScriptSink({
            outputDir: outDir,
            framework: 'prisma',
            prismaMappings: mappings,
          }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'ts-seed', secretBytes: Buffer.from('prisma-sec', 'utf8') },
        new AbortController().signal,
      );
      expect(res.ok).toBe(true);
    } finally {
      await source.close();
    }

    const seedCode = readFileSync(join(outDir, 'seed.ts'), 'utf8');
    expect(seedCode).toContain('export async function seedPrismaClient');
    expect(seedCode).toContain('"delegateName": "userAccount"');
    expect(seedCode).toContain('resolveContainedDataFile');
    expect(seedCode).toContain('buildPrismaWhere');
  });
});
