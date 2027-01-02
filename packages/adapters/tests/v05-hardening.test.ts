import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asColumnName,
  asEdgeId,
  makeTableId,
  parseGraftConfig,
  type RawSchemaMetadata,
} from '@ghost-alpha/graftdb-contracts';
import { executePull } from '@ghost-alpha/graftdb-core';
import {
  SeedScriptSink,
  SqlDumpSink,
  SqliteSourceAdapter,
  loadPrismaSchemaMappings,
  loadStaticSchemaFile,
  nodeHmacSha256,
  synthesizeMysqlDdl,
  synthesizePostgresDdl,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'graftdb-v05-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('PG & MySQL DDL synthesizers', () => {
  const cyclicPgSchema: RawSchemaMetadata = {
    dialect: 'postgres',
    capabilities: {
      kind: 'postgres',
      supportsDeferrableConstraints: true,
      supportsWindowFunctions: true,
      supportsSerialSequences: true,
      maxBindParameters: 60_000,
    },
    tables: [
      {
        id: makeTableId('public', 'orgs'),
        schema: 'public',
        name: 'orgs',
        primaryKey: [asColumnName('id')],
        uniqueConstraints: [{ name: 'uq_orgs_slug', columns: [asColumnName('slug')] }],
        columns: [
          {
            name: asColumnName('id'),
            rawType: 'bigint',
            normalizedType: 'integer',
            nullable: false,
            isPrimaryKey: true,
            primaryKeyOrdinal: 1,
            isUnique: true,
            isGenerated: false,
            isGeneratedAlwaysIdentity: true,
            maxLength: null,
            defaultExpr: null,
          },
          {
            name: asColumnName('slug'),
            rawType: 'text',
            normalizedType: 'string',
            nullable: false,
            isPrimaryKey: false,
            primaryKeyOrdinal: 0,
            isUnique: true,
            isGenerated: false,
            maxLength: null,
            defaultExpr: null,
          },
          {
            name: asColumnName('owner_id'),
            rawType: 'bigint',
            normalizedType: 'integer',
            nullable: true,
            isPrimaryKey: false,
            primaryKeyOrdinal: 0,
            isUnique: false,
            isGenerated: false,
            maxLength: null,
            defaultExpr: null,
          },
        ],
        foreignKeys: [
          {
            id: asEdgeId('fk:public.orgs:orgs_owner_fk'),
            fromTable: makeTableId('public', 'orgs'),
            toTable: makeTableId('auth', 'users'),
            fromColumns: [asColumnName('owner_id')],
            toColumns: [asColumnName('id')],
            anyColumnNullable: true,
            allColumnsNullable: true,
            matchType: 'SIMPLE',
            deferrable: true,
            isVirtual: false,
          },
        ],
      },
      {
        id: makeTableId('auth', 'users'),
        schema: 'auth',
        name: 'users',
        primaryKey: [asColumnName('id')],
        uniqueConstraints: [],
        columns: [
          {
            name: asColumnName('id'),
            rawType: 'bigint',
            normalizedType: 'integer',
            nullable: false,
            isPrimaryKey: true,
            primaryKeyOrdinal: 1,
            isUnique: true,
            isGenerated: false,
            maxLength: null,
            defaultExpr: null,
          },
          {
            name: asColumnName('role'),
            rawType: 'auth.user_role',
            normalizedType: 'string',
            nullable: false,
            isPrimaryKey: false,
            primaryKeyOrdinal: 0,
            isUnique: false,
            isGenerated: false,
            maxLength: null,
            defaultExpr: null,
          },
        ],
        foreignKeys: [],
      },
    ],
  };

  it('synthesizes PostgreSQL schemas, enums, identity columns, and post-table cyclic FKs', () => {
    const ddl = synthesizePostgresDdl(cyclicPgSchema, [
      { schema: 'auth', name: 'user_role', labels: ['admin', "member's"] },
    ]);
    const joined = ddl.join('\n');
    expect(joined).toContain('CREATE SCHEMA IF NOT EXISTS "auth";');
    expect(joined).toContain("CREATE TYPE \"auth\".\"user_role\" AS ENUM ('admin', 'member''s')");
    expect(joined).toContain('GENERATED ALWAYS AS IDENTITY');
    expect(joined.indexOf('CREATE TABLE IF NOT EXISTS "public"."orgs"')).toBeLessThan(
      joined.indexOf('ALTER TABLE "public"."orgs" ADD CONSTRAINT "orgs_owner_fk"'),
    );
    expect(joined).toContain('DEFERRABLE INITIALLY IMMEDIATE');
  });

  it('synthesizes MySQL DDL with post-table foreign keys', () => {
    const mysqlSchema: RawSchemaMetadata = {
      ...cyclicPgSchema,
      dialect: 'mysql',
      tables: cyclicPgSchema.tables.map((t) => {
        const fks = t.foreignKeys.map((fk) =>
          Object.assign({}, fk, {
            id: asEdgeId('fk:app.orgs:orgs_owner_fk'),
            fromTable: makeTableId('app', 'orgs'),
            toTable: makeTableId('app', 'users'),
          }),
        );
        return Object.assign({}, t, {
          id: makeTableId('app', t.name),
          schema: 'app',
          foreignKeys: fks,
        });
      }),
    };
    const ddl = synthesizeMysqlDdl(mysqlSchema);
    const joined = ddl.join('\n');
    expect(joined).toContain('CREATE TABLE IF NOT EXISTS `orgs`');
    expect(joined).toContain('ALTER TABLE `orgs` ADD CONSTRAINT `orgs_owner_fk`');
  });
});

describe('SqlDumpSink onConflict & opt-in disableTriggers', () => {
  it('emits ON CONFLICT DO NOTHING for Postgres/SQLite and INSERT IGNORE for MySQL', async () => {
    const dir = makeTempDir();
    const pgOut = join(dir, 'pg.sql');
    const mysqlOut = join(dir, 'mysql.sql');
    const tableId = makeTableId('public', 'users');
    const cols = [asColumnName('id'), asColumnName('email')];

    const pgSink = new SqlDumpSink({
      outputPath: pgOut,
      dialect: 'postgres',
      onConflict: 'do-nothing',
      disableTriggers: true,
    });
    const sig = new AbortController().signal;
    await pgSink.begin([tableId], sig, { hasDeferrableCycles: false, disableFkChecks: false });
    await pgSink.writeTableBatch(tableId, cols, [{ id: 1, email: 'a@example.test' }], sig);
    await pgSink.finalize(
      {
        totalRows: 1,
        tableRowCounts: { [tableId]: 1 },
        deferredUpdateCount: 0,
        insertionOrder: [tableId],
      },
      sig,
    );
    const pgSql = readFileSync(pgOut, 'utf8');
    expect(pgSql).toContain("SET LOCAL session_replication_role = 'replica';");
    expect(pgSql).toContain('ON CONFLICT DO NOTHING;');

    const mysqlSink = new SqlDumpSink({
      outputPath: mysqlOut,
      dialect: 'mysql',
      onConflict: 'do-nothing',
    });
    await mysqlSink.begin([tableId], sig, { hasDeferrableCycles: false, disableFkChecks: false });
    await mysqlSink.writeTableBatch(tableId, cols, [{ id: 1, email: 'a@example.test' }], sig);
    await mysqlSink.finalize(
      {
        totalRows: 1,
        tableRowCounts: { [tableId]: 1 },
        deferredUpdateCount: 0,
        insertionOrder: [tableId],
      },
      sig,
    );
    const mysqlSql = readFileSync(mysqlOut, 'utf8');
    expect(mysqlSql).toContain('INSERT IGNORE INTO `users`');
  });
});

describe('Static schema loader & multi-file Prisma mappings', () => {
  it('loads multi-file prisma/schema directories and Drizzle migration folders deterministically', () => {
    const dir = makeTempDir();
    const prismaDir = join(dir, 'prisma', 'schema');
    mkdirSync(prismaDir, { recursive: true });
    writeFileSync(
      join(prismaDir, 'base.prisma'),
      'datasource db {\n  provider = "mysql"\n}\n',
      'utf8',
    );
    writeFileSync(
      join(prismaDir, 'users.prisma'),
      `model User {
  id Int @id
  email String @unique @map("email_address")
  createdAt DateTime @map("created_at")
  @@map("users")
}
`,
      'utf8',
    );

    const mappings = loadPrismaSchemaMappings(prismaDir);
    expect(mappings).toHaveLength(1);
    expect(mappings[0]?.columnToField.email_address).toBe('email');

    const staticPrisma = loadStaticSchemaFile(prismaDir);
    expect(staticPrisma.ok).toBe(true);
    if (staticPrisma.ok) {
      expect(staticPrisma.value.dialect).toBe('mysql');
      expect(staticPrisma.value.tables[0]?.name).toBe('users');
    }

    const migDir = join(dir, 'drizzle');
    mkdirSync(join(migDir, 'meta'), { recursive: true });
    writeFileSync(join(migDir, 'meta', '_journal.sql'), 'CREATE TABLE ignored (id int);', 'utf8');
    writeFileSync(
      join(migDir, '0000_init.sql'),
      'CREATE TABLE public.accounts (id uuid PRIMARY KEY, phone text NOT NULL);',
      'utf8',
    );
    const staticSql = loadStaticSchemaFile(migDir);
    expect(staticSql.ok).toBe(true);
    if (staticSql.ok) {
      expect(staticSql.value.tables).toHaveLength(1);
      expect(staticSql.value.tables[0]?.name).toBe('accounts');
    }
  });
});

describe('seedDrizzleClient generated code', () => {
  it('emits zero-glue seedDrizzleClient using Drizzle runtime symbols', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'src.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY,
          email TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO users VALUES (1, 'alice@example.test', '2026-06-01T12:00:00Z');
      `);
    } finally {
      db.close();
    }

    const outDir = join(dir, 'drizzle-seed');
    const cfg = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: 'GRAFTDB_SECRET',
      targets: [{ mode: 'full', table: 'users' }],
    });
    if (!cfg.ok) throw new Error('Invalid config');

    const source = new SqliteSourceAdapter(dbPath);
    try {
      const pullRes = await executePull(
        {
          source,
          sink: new SeedScriptSink({ outputDir: outDir, framework: 'drizzle' }),
          hmacSha256: nodeHmacSha256,
        },
        { config: cfg.value, format: 'ts-seed', secretBytes: Buffer.from('k', 'utf8') },
        new AbortController().signal,
      );
      expect(pullRes.ok).toBe(true);
      const code = readFileSync(join(outDir, 'seed.ts'), 'utf8');
      expect(code).toContain('export async function seedDrizzleClient');
      expect(code).toContain("Symbol.for('drizzle:Name')");
      expect(code).toContain("Symbol.for('drizzle:Columns')");
      expect(code).toContain('onConflictDoNothing');
    } finally {
      await source.close();
    }
  });
});
