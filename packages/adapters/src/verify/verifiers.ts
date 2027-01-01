import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createPool, type Pool as MysqlPool, type PoolConnection } from 'mysql2/promise';
import { Pool } from 'pg';
import {
  err,
  ok,
  type GraftError,
  type RawSchemaMetadata,
  type Result,
  type VerifyCheckResult,
} from '@ghost-alpha/graftdb-contracts';
import type { AbortSignalLike, ArtifactVerifierPort } from '@ghost-alpha/graftdb-core';
import {
  quoteMysqlIdentifier,
  quoteMysqlTable,
  redactMysqlUrl,
} from '../dialects/mysql/mysql-quote.js';
import { MysqlSchemaIntrospector } from '../dialects/mysql/mysql-introspector.js';
import { quotePgIdentifier, quotePgTable, redactPgUrl } from '../dialects/postgres/pg-quote.js';
import { PostgresSchemaIntrospector } from '../dialects/postgres/pg-introspector.js';
import {
  SqliteSchemaIntrospector,
  quoteSqliteIdentifier,
} from '../dialects/sqlite/sqlite-introspector.js';
import { drainAsyncIterable } from '../serialization/async-drain.js';

async function streamSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  try {
    await drainAsyncIterable(stream, async (chunk) => {
      if (Buffer.isBuffer(chunk) || typeof chunk === 'string') {
        hash.update(chunk);
      }
    });
    return hash.digest('hex');
  } finally {
    stream.destroy();
  }
}

async function scanFileForCanaries(
  filePath: string,
  canaries: readonly string[],
  label: string,
  signal: AbortSignalLike,
): Promise<string[]> {
  const hits: string[] = [];
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lineNo = 0;
  try {
    await drainAsyncIterable(rl, async (line) => {
      if (signal.aborted) {
        throw new Error('Canary scan cancelled');
      }
      lineNo += 1;
      for (const canary of canaries) {
        if (line.includes(canary)) {
          hits.push(`${label}:${lineNo} matched canary "${canary}"`);
        }
      }
    });
    return hits;
  } finally {
    rl.close();
    stream.destroy();
  }
}

function runSequential<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const step = (): Promise<void> => {
    const item = items[idx];
    if (item === undefined) return Promise.resolve();
    idx += 1;
    return fn(item).then(() => step());
  };
  return step();
}

const SQLITE_DUMP_HEADER = '-- GraftDB deterministic SQL export (SQLite)';
const MAX_IN_MEMORY_REPLAY_BYTES = 50 * 1024 * 1024;
const HEADER_PROBE_BYTES = 64 * 1024;

/** Resolves a manifest-supplied relative path and rejects traversal outside `baseDir`. */
function resolveContainedPath(baseDir: string, relPath: string): string | null {
  const root = resolve(baseDir);
  const full = resolve(root, relPath);
  if (!full.startsWith(root + sep)) {
    return null;
  }
  return full;
}

async function readFileHeader(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Verifies a local SQLite database for FK integrity, unique constraints, and PII canaries. */
export class SqliteDbVerifier implements ArtifactVerifierPort {
  private db: DatabaseSync | null = null;
  private cachedSchema: RawSchemaMetadata | null = null;
  private readonly introspector: SqliteSchemaIntrospector;

  constructor(private readonly dbPath: string) {
    this.introspector = new SqliteSchemaIntrospector(dbPath);
  }

  private async getSchema(signal: AbortSignalLike): Promise<Result<RawSchemaMetadata, GraftError>> {
    if (this.cachedSchema !== null) return ok(this.cachedSchema);
    const res = await this.introspector.introspect({}, signal);
    if (res.ok) this.cachedSchema = res.value;
    return res;
  }

  private open(): DatabaseSync {
    if (this.db === null) {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    }
    return this.db;
  }

  async checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    if (signal.aborted) return err({ code: 'CANCELLED', message: 'Verification cancelled' });
    try {
      const violations = this.open().prepare('PRAGMA foreign_key_check').all();
      const passed = violations.length === 0;
      return ok({
        kind: 'referential-integrity',
        passed,
        details: passed
          ? 'PRAGMA foreign_key_check passed with 0 violations'
          : `PRAGMA foreign_key_check found ${violations.length} violation(s)`,
        ...(passed ? {} : { violations: violations.slice(0, 20).map((v) => JSON.stringify(v)) }),
      });
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `SQLite RI check failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async checkUniqueConstraints(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const db = this.open();
      const violations: string[] = [];
      for (const table of schemaRes.value.tables) {
        for (const uq of table.uniqueConstraints) {
          if (uq.columns.length === 0) continue;
          const cols = uq.columns.map(quoteSqliteIdentifier).join(', ');
          const notNull = uq.columns
            .map((c) => `${quoteSqliteIdentifier(c)} IS NOT NULL`)
            .join(' AND ');
          const row = db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM (SELECT ${cols} FROM ${quoteSqliteIdentifier(table.name)} WHERE ${notNull} GROUP BY ${cols} HAVING COUNT(*) > 1)`,
            )
            .get();
          const cnt =
            typeof row === 'object' && row !== null
              ? Number(new Map(Object.entries(row)).get('cnt') ?? 0)
              : 0;
          if (cnt > 0) {
            violations.push(`${table.id}(${uq.columns.join(', ')}): ${cnt} duplicate key(s)`);
          }
        }
      }
      const passed = violations.length === 0;
      return ok({
        kind: 'unique-constraints',
        passed,
        details: passed
          ? 'All global unique constraints passed with 0 duplicates'
          : `${violations.length} unique constraint(s) have duplicate keys`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `SQLite unique check failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async scanForCanaries(
    canaries: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const db = this.open();
      const violations: string[] = [];
      for (const table of schemaRes.value.tables) {
        const textCols = table.columns.filter(
          (c) => c.normalizedType === 'string' || c.normalizedType === 'json',
        );
        for (const col of textCols) {
          for (const canary of canaries) {
            // Use literal instr() instead of LIKE so `%` and `_` in canaries never act as wildcards.
            const sql = `SELECT COUNT(*) AS cnt FROM ${quoteSqliteIdentifier(table.name)} WHERE instr(CAST(${quoteSqliteIdentifier(col.name)} AS TEXT), ?) > 0`;
            const row = db.prepare(sql).get(canary);
            const cnt =
              typeof row === 'object' && row !== null
                ? Number(new Map(Object.entries(row)).get('cnt') ?? 0)
                : 0;
            if (cnt > 0) {
              violations.push(`${table.id}.${col.name}: ${cnt} row(s) contain canary "${canary}"`);
            }
          }
        }
      }
      const passed = violations.length === 0;
      return ok({
        kind: 'pii-canary',
        passed,
        details: passed
          ? `0/${canaries.length} PII canaries found across SQLite tables`
          : `Detected ${violations.length} PII canary leak(s)`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      return err({
        code: 'INTROSPECTION',
        message: `SQLite canary scan failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async close(): Promise<void> {
    await this.introspector.close();
    if (this.db !== null) {
      this.db.close();
      this.db = null;
    }
  }
}

/** Verifies a PostgreSQL database (read-only) for FK anti-joins, unique duplicates, and PII canaries. */
export class PostgresDbVerifier implements ArtifactVerifierPort {
  private pool: Pool | null = null;
  private cachedSchema: RawSchemaMetadata | null = null;
  private readonly introspector: PostgresSchemaIntrospector;

  constructor(
    private readonly connectionUrl: string,
    private readonly includeSchemas: readonly string[] = ['public'],
  ) {
    this.introspector = new PostgresSchemaIntrospector(connectionUrl);
  }

  private async getSchema(signal: AbortSignalLike): Promise<Result<RawSchemaMetadata, GraftError>> {
    if (this.cachedSchema !== null) return ok(this.cachedSchema);
    const res = await this.introspector.introspect({ includeSchemas: this.includeSchemas }, signal);
    if (res.ok) this.cachedSchema = res.value;
    return res;
  }

  private getPool(): Pool {
    if (this.pool === null) {
      this.pool = new Pool({
        connectionString: this.connectionUrl,
        max: 2,
        options: '-c default_transaction_read_only=on -c statement_timeout=30000',
      });
    }
    return this.pool;
  }

  async checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const pool = this.getPool();
      const fks = schemaRes.value.tables.flatMap((t) => t.foreignKeys);
      const violations: string[] = [];

      await runSequential(fks, async (fk) => {
        if (signal.aborted) throw new Error('Cancelled');
        const fromTable = quotePgTable(fk.fromTable);
        const toTable = quotePgTable(fk.toTable);
        const nonNullCheck = fk.fromColumns
          .map((c) => `c.${quotePgIdentifier(c)} IS NOT NULL`)
          .join(fk.matchType === 'FULL' ? ' OR ' : ' AND ');
        const joinCond = fk.fromColumns
          .map(
            (fc, i) => `p.${quotePgIdentifier(fk.toColumns[i] ?? fc)} = c.${quotePgIdentifier(fc)}`,
          )
          .join(' AND ');
        const res = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM ${fromTable} c WHERE (${nonNullCheck}) AND NOT EXISTS (SELECT 1 FROM ${toTable} p WHERE ${joinCond})`,
        );
        const cnt = Number(new Map(Object.entries(res.rows[0] ?? {})).get('cnt') ?? 0);
        if (cnt > 0) {
          violations.push(`${fk.id}: ${cnt} orphaned row(s)`);
        }
      });

      const passed = violations.length === 0;
      return ok({
        kind: 'referential-integrity',
        passed,
        details: passed
          ? `All ${fks.length} foreign key constraint(s) passed with 0 orphans`
          : `${violations.length} foreign key constraint(s) have orphaned rows`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return err({
        code: 'INTROSPECTION',
        message: `PostgreSQL RI check failed: ${raw.replaceAll(this.connectionUrl, redactPgUrl(this.connectionUrl))}`,
      });
    }
  }

  async checkUniqueConstraints(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const pool = this.getPool();
      const tasks = schemaRes.value.tables.flatMap((t) =>
        t.uniqueConstraints.map((uq) => ({ table: t, uq })),
      );
      const violations: string[] = [];

      await runSequential(tasks, async ({ table, uq }) => {
        if (uq.columns.length === 0) return;
        const cols = uq.columns.map(quotePgIdentifier).join(', ');
        // Checks standard SQL unique semantics (NULLs considered distinct).
        const notNull = uq.columns.map((c) => `${quotePgIdentifier(c)} IS NOT NULL`).join(' AND ');
        const res = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM (SELECT ${cols} FROM ${quotePgTable(table.id)} WHERE ${notNull} GROUP BY ${cols} HAVING COUNT(*) > 1) dups`,
        );
        const cnt = Number(new Map(Object.entries(res.rows[0] ?? {})).get('cnt') ?? 0);
        if (cnt > 0) {
          violations.push(`${table.id}(${uq.columns.join(', ')}): ${cnt} duplicate key(s)`);
        }
      });

      const passed = violations.length === 0;
      return ok({
        kind: 'unique-constraints',
        passed,
        details: passed
          ? 'All global unique constraints passed with 0 duplicates'
          : `${violations.length} unique constraint(s) have duplicate keys`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return err({
        code: 'INTROSPECTION',
        message: `PostgreSQL unique check failed: ${raw.replaceAll(this.connectionUrl, redactPgUrl(this.connectionUrl))}`,
      });
    }
  }

  async scanForCanaries(
    canaries: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const pool = this.getPool();
      const checks = schemaRes.value.tables.flatMap((t) =>
        t.columns
          .filter((c) => c.normalizedType === 'string' || c.normalizedType === 'json')
          .flatMap((col) => canaries.map((canary) => ({ table: t.id, col: col.name, canary }))),
      );
      const violations: string[] = [];

      await runSequential(checks, async ({ table, col, canary }) => {
        if (signal.aborted) throw new Error('Cancelled');
        // Use literal strpos() instead of LIKE so `%` and `_` in canaries never act as wildcards.
        const res = await pool.query(
          `SELECT COUNT(*)::int AS cnt FROM ${quotePgTable(table)} WHERE strpos(${quotePgIdentifier(col)}::text, $1) > 0`,
          [canary],
        );
        const cnt = Number(new Map(Object.entries(res.rows[0] ?? {})).get('cnt') ?? 0);
        if (cnt > 0) {
          violations.push(`${table}.${col}: ${cnt} row(s) contain canary "${canary}"`);
        }
      });

      const passed = violations.length === 0;
      return ok({
        kind: 'pii-canary',
        passed,
        details: passed
          ? `0/${canaries.length} PII canaries found across PostgreSQL tables`
          : `Detected ${violations.length} PII canary leak(s)`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return err({
        code: 'INTROSPECTION',
        message: `PostgreSQL canary scan failed: ${raw.replaceAll(this.connectionUrl, redactPgUrl(this.connectionUrl))}`,
      });
    }
  }

  async close(): Promise<void> {
    await this.introspector.close();
    if (this.pool !== null) {
      const pool = this.pool;
      this.pool = null;
      await pool.end();
    }
  }
}

function readMysqlCount(rows: unknown): number {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const first: unknown = rows[0];
  if (typeof first !== 'object' || first === null) return 0;
  const val = new Map(Object.entries(first)).get('cnt');
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'string') {
    const parsed = Number.parseInt(val, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Verifies a MySQL 8+ database (read-only) for FK anti-joins, unique duplicates, and PII canaries. */
export class MysqlDbVerifier implements ArtifactVerifierPort {
  private pool: MysqlPool | null = null;
  private cachedSchema: RawSchemaMetadata | null = null;
  private readonly introspector: MysqlSchemaIntrospector;

  constructor(
    private readonly connectionUrl: string,
    private readonly includeSchemas?: readonly string[],
  ) {
    this.introspector = new MysqlSchemaIntrospector(connectionUrl);
  }

  private async getSchema(signal: AbortSignalLike): Promise<Result<RawSchemaMetadata, GraftError>> {
    if (this.cachedSchema !== null) return ok(this.cachedSchema);
    const introspectOpts =
      this.includeSchemas !== undefined && this.includeSchemas.length > 0
        ? { includeSchemas: this.includeSchemas }
        : {};
    const res = await this.introspector.introspect(introspectOpts, signal);
    if (res.ok) this.cachedSchema = res.value;
    return res;
  }

  private getPool(): MysqlPool {
    if (this.pool === null) {
      this.pool = createPool({
        uri: this.connectionUrl,
        connectionLimit: 2,
        multipleStatements: false,
      });
    }
    return this.pool;
  }

  private async withReadOnlyConnection<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.getPool().getConnection();
    try {
      await conn.query('SET SESSION TRANSACTION READ ONLY');
      return await fn(conn);
    } finally {
      conn.release();
    }
  }

  async checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const fks = schemaRes.value.tables.flatMap((t) => t.foreignKeys);
      const violations: string[] = [];

      await this.withReadOnlyConnection(async (conn) => {
        await runSequential(fks, async (fk) => {
          if (signal.aborted) throw new Error('Cancelled');
          const fromTable = quoteMysqlTable(fk.fromTable);
          const toTable = quoteMysqlTable(fk.toTable);
          const nonNullCheck = fk.fromColumns
            .map((c) => `c.${quoteMysqlIdentifier(c)} IS NOT NULL`)
            .join(fk.matchType === 'FULL' ? ' OR ' : ' AND ');
          const joinCond = fk.fromColumns
            .map(
              (fc, i) =>
                `p.${quoteMysqlIdentifier(fk.toColumns[i] ?? fc)} = c.${quoteMysqlIdentifier(fc)}`,
            )
            .join(' AND ');
          const [rows] = await conn.query(
            `SELECT COUNT(*) AS cnt FROM ${fromTable} c WHERE (${nonNullCheck}) AND NOT EXISTS (SELECT 1 FROM ${toTable} p WHERE ${joinCond})`,
          );
          const cnt = readMysqlCount(rows);
          if (cnt > 0) {
            violations.push(`${fk.id}: ${cnt} orphaned row(s)`);
          }
        });
      });

      const passed = violations.length === 0;
      return ok({
        kind: 'referential-integrity',
        passed,
        details: passed
          ? `All ${fks.length} foreign key constraint(s) passed with 0 orphans`
          : `${violations.length} foreign key constraint(s) have orphaned rows`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return err({
        code: 'INTROSPECTION',
        message: `MySQL RI check failed: ${raw.replaceAll(this.connectionUrl, redactMysqlUrl(this.connectionUrl))}`,
      });
    }
  }

  async checkUniqueConstraints(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const tasks = schemaRes.value.tables.flatMap((t) =>
        t.uniqueConstraints.map((uq) => ({ table: t, uq })),
      );
      const violations: string[] = [];

      await this.withReadOnlyConnection(async (conn) => {
        await runSequential(tasks, async ({ table, uq }) => {
          if (uq.columns.length === 0) return;
          const cols = uq.columns.map(quoteMysqlIdentifier).join(', ');
          const notNull = uq.columns
            .map((c) => `${quoteMysqlIdentifier(c)} IS NOT NULL`)
            .join(' AND ');
          const [rows] = await conn.query(
            `SELECT COUNT(*) AS cnt FROM (SELECT ${cols} FROM ${quoteMysqlTable(table.id)} WHERE ${notNull} GROUP BY ${cols} HAVING COUNT(*) > 1) dups`,
          );
          const cnt = readMysqlCount(rows);
          if (cnt > 0) {
            violations.push(`${table.id}(${uq.columns.join(', ')}): ${cnt} duplicate key(s)`);
          }
        });
      });

      const passed = violations.length === 0;
      return ok({
        kind: 'unique-constraints',
        passed,
        details: passed
          ? 'All global unique constraints passed with 0 duplicates'
          : `${violations.length} unique constraint(s) have duplicate keys`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return err({
        code: 'INTROSPECTION',
        message: `MySQL unique check failed: ${raw.replaceAll(this.connectionUrl, redactMysqlUrl(this.connectionUrl))}`,
      });
    }
  }

  async scanForCanaries(
    canaries: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const schemaRes = await this.getSchema(signal);
    if (!schemaRes.ok) return err(schemaRes.error);

    try {
      const checks = schemaRes.value.tables.flatMap((t) =>
        t.columns
          .filter((c) => c.normalizedType === 'string' || c.normalizedType === 'json')
          .flatMap((col) => canaries.map((canary) => ({ table: t.id, col: col.name, canary }))),
      );
      const violations: string[] = [];

      await this.withReadOnlyConnection(async (conn) => {
        await runSequential(checks, async ({ table, col, canary }) => {
          if (signal.aborted) throw new Error('Cancelled');
          // Use literal LOCATE() instead of LIKE so `%` and `_` in canaries never act as wildcards.
          const [rows] = await conn.query(
            `SELECT COUNT(*) AS cnt FROM ${quoteMysqlTable(table)} WHERE LOCATE(?, CAST(${quoteMysqlIdentifier(col)} AS CHAR)) > 0`,
            [canary],
          );
          const cnt = readMysqlCount(rows);
          if (cnt > 0) {
            violations.push(`${table}.${col}: ${cnt} row(s) contain canary "${canary}"`);
          }
        });
      });

      const passed = violations.length === 0;
      return ok({
        kind: 'pii-canary',
        passed,
        details: passed
          ? `0/${canaries.length} PII canaries found across MySQL tables`
          : `Detected ${violations.length} PII canary leak(s)`,
        ...(passed ? {} : { violations }),
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return err({
        code: 'INTROSPECTION',
        message: `MySQL canary scan failed: ${raw.replaceAll(this.connectionUrl, redactMysqlUrl(this.connectionUrl))}`,
      });
    }
  }

  async close(): Promise<void> {
    await this.introspector.close();
    if (this.pool !== null) {
      const pool = this.pool;
      this.pool = null;
      await pool.end();
    }
  }
}

/** Verifies a JSONL or ts-seed directory against manifest.json SHA-256 checksums and PII canaries. */
export class JsonlArtifactVerifier implements ArtifactVerifierPort {
  constructor(private readonly dirPath: string) {}

  private async loadChecksums(): Promise<Result<Readonly<Record<string, string>>, GraftError>> {
    const manifestPath = join(this.dirPath, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return err({
        code: 'CONFIG_IO',
        message: `Missing manifest.json in artifact directory "${this.dirPath}"`,
      });
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null) {
        return err({ code: 'CONFIG_IO', message: 'Invalid manifest.json structure' });
      }
      const rawSha = new Map(Object.entries(parsed)).get('sha256');
      if (typeof rawSha !== 'object' || rawSha === null) {
        return err({ code: 'CONFIG_IO', message: 'Missing sha256 map in manifest.json' });
      }
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawSha)) {
        if (typeof v === 'string') out[k] = v;
      }
      return ok(out);
    } catch (error) {
      return err({
        code: 'CONFIG_IO',
        message: `Failed to parse manifest.json: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    if (signal.aborted) return err({ code: 'CANCELLED', message: 'Verification cancelled' });
    const checksumsRes = await this.loadChecksums();
    if (!checksumsRes.ok) return err(checksumsRes.error);

    const entries = Object.entries(checksumsRes.value);
    const violations: string[] = [];

    await runSequential(entries, async ([relFile, expectedHash]) => {
      const fullPath = resolveContainedPath(this.dirPath, relFile);
      if (fullPath === null) {
        violations.push(`Rejected path outside artifact directory: ${relFile}`);
        return;
      }
      if (!existsSync(fullPath)) {
        violations.push(`Missing file: ${relFile}`);
        return;
      }
      const actualHash = await streamSha256(fullPath);
      if (actualHash !== expectedHash) {
        violations.push(
          `Checksum mismatch on ${relFile}: expected ${expectedHash}, got ${actualHash}`,
        );
      }
    });

    const passed = violations.length === 0;
    return ok({
      kind: 'referential-integrity',
      passed,
      details: passed
        ? `Verified manifest.json SHA-256 integrity across ${entries.length} file(s)`
        : `${violations.length} file integrity violation(s) detected`,
      ...(passed ? {} : { violations }),
    });
  }

  async scanForCanaries(
    canaries: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    const checksumsRes = await this.loadChecksums();
    if (!checksumsRes.ok) return err(checksumsRes.error);

    const violations: string[] = [];
    await runSequential(Object.keys(checksumsRes.value), async (relFile) => {
      const fullPath = resolveContainedPath(this.dirPath, relFile);
      if (fullPath === null) {
        violations.push(`Rejected path outside artifact directory: ${relFile}`);
        return;
      }
      if (!existsSync(fullPath)) return;
      const hits = await scanFileForCanaries(fullPath, canaries, relFile, signal);
      violations.push(...hits);
    });

    const passed = violations.length === 0;
    return ok({
      kind: 'pii-canary',
      passed,
      details: passed
        ? `0/${canaries.length} PII canaries found across JSONL artifact`
        : `Detected ${violations.length} PII canary leak(s)`,
      ...(passed ? {} : { violations: violations.slice(0, 20) }),
    });
  }

  async computeArtifactDigest(): Promise<Result<string, GraftError>> {
    try {
      return ok(await streamSha256(join(this.dirPath, 'manifest.json')));
    } catch (error) {
      return err({
        code: 'CONFIG_IO',
        message: `Failed to hash manifest.json: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async close(): Promise<void> {}
}

/** Verifies a SQL dump file via streaming canary scan, streaming SHA-256, and optional SQLite replay. */
export class SqlDumpVerifier implements ArtifactVerifierPort {
  constructor(private readonly sqlFilePath: string) {}

  async checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    if (signal.aborted) return err({ code: 'CANCELLED', message: 'Verification cancelled' });
    if (!existsSync(this.sqlFilePath)) {
      return err({ code: 'CONFIG_IO', message: `SQL dump not found: ${this.sqlFilePath}` });
    }

    // Probe only the header prefix before deciding whether to replay in-memory.
    const header = await readFileHeader(this.sqlFilePath, HEADER_PROBE_BYTES);
    const isSqliteWithDdl =
      header.startsWith(SQLITE_DUMP_HEADER) && header.includes('CREATE TABLE');
    if (isSqliteWithDdl) {
      const fileInfo = await stat(this.sqlFilePath);
      if (fileInfo.size > MAX_IN_MEMORY_REPLAY_BYTES) {
        return ok({
          kind: 'referential-integrity',
          passed: true,
          details: `Skipped in-memory SQLite replay (${fileInfo.size} bytes exceeds ${MAX_IN_MEMORY_REPLAY_BYTES}-byte cap); verify against a target SQLite DB directly.`,
        });
      }
      const content = await readFile(this.sqlFilePath, 'utf8');
      const memDb = new DatabaseSync(':memory:');
      try {
        memDb.exec(content);
        const violations = memDb.prepare('PRAGMA foreign_key_check').all();
        const passed = violations.length === 0;
        return ok({
          kind: 'referential-integrity',
          passed,
          details: passed
            ? 'Replayed SQLite dump in-memory: PRAGMA foreign_key_check passed with 0 violations'
            : `Replayed SQLite dump found ${violations.length} FK violation(s)`,
          ...(passed ? {} : { violations: violations.slice(0, 20).map((v) => JSON.stringify(v)) }),
        });
      } catch (error) {
        return ok({
          kind: 'referential-integrity',
          passed: false,
          details: `SQLite dump replay failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      } finally {
        memDb.close();
      }
    }

    return ok({
      kind: 'referential-integrity',
      passed: true,
      details:
        'SQL file readable (replay verification requires SQLite dump with DDL or live target DB)',
    });
  }

  async scanForCanaries(
    canaries: readonly string[],
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    try {
      const violations = await scanFileForCanaries(this.sqlFilePath, canaries, 'dump.sql', signal);
      const passed = violations.length === 0;
      return ok({
        kind: 'pii-canary',
        passed,
        details: passed
          ? `0/${canaries.length} PII canaries found in SQL dump`
          : `Detected ${violations.length} PII canary leak(s) in SQL dump`,
        ...(passed ? {} : { violations: violations.slice(0, 20) }),
      });
    } catch (error) {
      return err({
        code: 'CONFIG_IO',
        message: `Failed to scan SQL dump: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async computeArtifactDigest(): Promise<Result<string, GraftError>> {
    try {
      return ok(await streamSha256(this.sqlFilePath));
    } catch (error) {
      return err({
        code: 'CONFIG_IO',
        message: `Failed to hash SQL dump: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async close(): Promise<void> {}
}
