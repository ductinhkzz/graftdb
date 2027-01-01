import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asColumnName,
  asTableId,
  makeTableId,
  type RawSchemaMetadata,
} from '@ghost-alpha/graftdb-contracts';
import {
  JsonlArtifactVerifier,
  SqlDumpSink,
  SqlDumpVerifier,
  createSqliteTableNameResolver,
  formatPgLiteral,
  synthesizeSqliteDdl,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeSynthCol(name: string, normalizedType: 'integer' | 'string' | 'boolean', pk = false) {
  return {
    name: asColumnName(name),
    rawType: normalizedType,
    normalizedType,
    nullable: !pk,
    isPrimaryKey: pk,
    primaryKeyOrdinal: pk ? 1 : 0,
    isUnique: pk,
    isGenerated: false,
    maxLength: null,
    defaultExpr: null,
  };
}

describe('P0 adapter hardening', () => {
  it('formats PostgreSQL native arrays distinctly from jsonb and emits OVERRIDING SYSTEM VALUE / disableFkChecks', async () => {
    expect(formatPgLiteral({ pgArray: ['alpha', 'b"c', null, 42] })).toBe(
      `E'{alpha,"b\\\\"c",NULL,42}'`,
    );

    const dir = makeTempDir('graftdb-pg-sink-');
    const outPath = join(dir, 'pg.sql');
    const tableId = asTableId('public.items');
    const sink = new SqlDumpSink({
      outputPath: outPath,
      dialect: 'postgres',
      overridingSystemValueTables: new Set([tableId]),
    });
    const signal = new AbortController().signal;
    await sink.begin([tableId], signal, { disableFkChecks: true });
    await sink.writeTableBatch(
      tableId,
      [asColumnName('id'), asColumnName('tags')],
      [{ id: 1, tags: { pgArray: ['a', 'b'] } }],
      signal,
    );
    await sink.finalize(
      {
        totalRows: 1,
        tableRowCounts: { [tableId]: 1 },
        deferredUpdateCount: 0,
        insertionOrder: [tableId],
      },
      signal,
    );

    const sql = readFileSync(outPath, 'utf8');
    expect(sql).toContain("SET LOCAL session_replication_role = 'replica';");
    expect(sql).toContain("OVERRIDING SYSTEM VALUE VALUES (1, '{a,b}');");
  });

  it('SqlDumpVerifier blocks ATTACH DATABASE, marks PG dumps skipped, and detects case-insensitive/escaped canaries', async () => {
    const dir = makeTempDir('graftdb-verify-p0-');
    const signal = new AbortController().signal;

    const maliciousSql = join(dir, 'evil.sql');
    writeFileSync(
      maliciousSql,
      `-- GraftDB deterministic SQL export (SQLite)\nCREATE TABLE t (id INT);\nATTACH DATABASE '${join(dir, 'pwned.sqlite')}' AS p;\n`,
      'utf8',
    );
    const evilRes = await new SqlDumpVerifier(maliciousSql).checkReferentialIntegrity(signal);
    expect(evilRes.ok).toBe(true);
    if (evilRes.ok) {
      expect(evilRes.value.passed).toBe(false);
      expect(evilRes.value.details).toContain('blocked for safety');
    }

    const pgSql = join(dir, 'pg.sql');
    writeFileSync(
      pgSql,
      "-- GraftDB deterministic SQL export (PostgreSQL)\nINSERT INTO users VALUES ('O''Brien.Canary@Example.TEST');\n",
      'utf8',
    );
    const pgVerifier = new SqlDumpVerifier(pgSql);
    const pgRi = await pgVerifier.checkReferentialIntegrity(signal);
    expect(pgRi.ok).toBe(true);
    if (pgRi.ok) {
      expect(pgRi.value.skipped).toBe(true);
    }

    const canaryRes = await pgVerifier.scanForCanaries(["o'brien.canary@example.test"], signal);
    expect(canaryRes.ok).toBe(true);
    if (canaryRes.ok) {
      expect(canaryRes.value.passed).toBe(false);
    }
  });

  it('JsonlArtifactVerifier blocks symlinks escaping the artifact directory', async () => {
    const outsideDir = makeTempDir('graftdb-outside-');
    const outsideFile = join(outsideDir, 'secret.jsonl');
    writeFileSync(outsideFile, '{"email":"top.secret@example.test"}\n', 'utf8');

    const artifactDir = makeTempDir('graftdb-artifact-');
    symlinkSync(outsideFile, join(artifactDir, 'escape.jsonl'));
    writeFileSync(
      join(artifactDir, 'manifest.json'),
      JSON.stringify({ sha256: { 'escape.jsonl': 'deadbeef' } }),
      'utf8',
    );

    const res = await new JsonlArtifactVerifier(artifactDir).checkReferentialIntegrity(
      new AbortController().signal,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.passed).toBe(false);
      expect(res.value.violations?.[0]).toContain('outside artifact directory');
    }
  });

  it('synthesizeSqliteDdl handles single-schema and multi-schema PostgreSQL metadata cleanly', () => {
    const singleSchema: RawSchemaMetadata = {
      dialect: 'postgres',
      capabilities: {
        kind: 'postgres',
        supportsDeferrableConstraints: true,
        supportsWindowFunctions: true,
        supportsSerialSequences: true,
        maxBindParameters: 65_535,
      },
      tables: [
        {
          id: makeTableId('public', 'users'),
          schema: 'public',
          name: 'users',
          columns: [makeSynthCol('id', 'integer', true), makeSynthCol('active', 'boolean')],
          primaryKey: [asColumnName('id')],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
    };
    const singleDdl = synthesizeSqliteDdl(singleSchema);
    expect(singleDdl[0]).toContain('CREATE TABLE IF NOT EXISTS "users"');
    expect(singleDdl[0]).toContain('"active" INTEGER');

    const multiSchema: RawSchemaMetadata = {
      ...singleSchema,
      tables: [
        ...singleSchema.tables,
        {
          id: makeTableId('billing', 'invoices'),
          schema: 'billing',
          name: 'invoices',
          columns: [makeSynthCol('id', 'integer', true), makeSynthCol('user_id', 'integer')],
          primaryKey: [asColumnName('id')],
          uniqueConstraints: [],
          foreignKeys: [],
        },
      ],
    };
    const resolver = createSqliteTableNameResolver(multiSchema);
    expect(resolver(makeTableId('billing', 'invoices'))).toBe('billing__invoices');
    const multiDdl = synthesizeSqliteDdl(multiSchema, { tableNameResolver: resolver });
    expect(multiDdl.some((s) => s.includes('"billing__invoices"'))).toBe(true);
  });
});
