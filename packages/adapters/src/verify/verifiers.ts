import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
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
import { loadNodeSqlite } from '../dialects/sqlite/load-sqlite.js';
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

function buildCanaryVariants(canary: string): readonly string[] {
  const lower = canary.toLowerCase();
  const variants = new Set<string>([lower]);
  if (lower.includes("'")) {
    variants.add(lower.replaceAll("'", "''"));
    variants.add(lower.replaceAll("'", "\\'"));
  }
  const jsonEscaped = JSON.stringify(lower).slice(1, -1);
  if (jsonEscaped !== lower) {
    variants.add(jsonEscaped);
  }
  return [...variants];
}

async function scanFileForCanaries(
  filePath: string,
  canaries: readonly string[],
  label: string,
  signal: AbortSignalLike,
): Promise<string[]> {
  const expanded = canaries.map((canary) => ({
    canary,
    variants: buildCanaryVariants(canary),
  }));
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
      const lowerLine = line.toLowerCase();
      for (const entry of expanded) {
        if (entry.variants.some((variant) => lowerLine.includes(variant))) {
          hits.push(`${label}:${lineNo} matched canary "${entry.canary}"`);
        }
      }
    });
    return hits;
  } finally {
    rl.close();
    stream.destroy();
  }
}

const ALLOWED_SQLITE_PRAGMAS = new Set([
  'foreign_keys',
  'foreign_key_check',
  'table_info',
  'index_list',
  'index_info',
  'foreign_key_list',
]);

/**
 * Strips SQL comments and single-quoted string literals so static directive checks
 * never trigger false positives on row data while still blocking ATTACH/DETACH/LOAD_EXTENSION.
 */
function findUnsafeSqliteDumpDirective(sql: string): string | null {
  let cleaned = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      cleaned += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      cleaned += ' ';
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      cleaned += "''";
      continue;
    }
    cleaned += ch;
    i += 1;
  }

  if (/\bATTACH\b/i.test(cleaned)) return 'ATTACH DATABASE is forbidden in SQL dump replay';
  if (/\bDETACH\b/i.test(cleaned)) return 'DETACH DATABASE is forbidden in SQL dump replay';
  if (/\bLOAD_EXTENSION\s*\(/i.test(cleaned)) {
    return 'load_extension() is forbidden in SQL dump replay';
  }
  return null;
}

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function readRowCountField(row: unknown, key: string): number {
  if (typeof row !== 'object' || row === null) return 0;
  return Number(new Map(Object.entries(row)).get(key) ?? 0);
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

/** Resolves a manifest-supplied relative path and rejects traversal or symlink escapes outside `baseDir`. */
function resolveContainedPath(baseDir: string, relPath: string): string | null {
  const root = resolve(baseDir);
  const full = resolve(root, relPath);
  if (!full.startsWith(root + sep)) {
    return null;
  }
  if (!existsSync(full)) {
    return full;
  }
  try {
    const realRoot = realpathSync(root);
    const realFull = realpathSync(full);
    if (!realFull.startsWith(realRoot + sep)) {
      return null;
    }
    return realFull;
  } catch {
    return null;
  }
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

  private async open(): Promise<DatabaseSync> {
    if (this.db === null) {
      const { DatabaseSync: DatabaseSyncCtor } = await loadNodeSqlite();
      this.db = new DatabaseSyncCtor(this.dbPath, { readOnly: true });
    }
    return this.db;
  }

  async checkReferentialIntegrity(
    signal: AbortSignalLike,
  ): Promise<Result<VerifyCheckResult, GraftError>> {
    if (signal.aborted) return err({ code: 'CANCELLED', message: 'Verification cancelled' });
    try {
      const db = await this.open();
      const violations = db.prepare('PRAGMA foreign_key_check').all();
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
      const db = await this.open();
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
      const db = await this.open();
      const violations: string[] = [];
      for (const table of schemaRes.value.tables) {
        const scannableCols = table.columns.filter((c) => c.normalizedType !== 'binary');
        if (scannableCols.length === 0 || canaries.length === 0) continue;
        const pairs = scannableCols.flatMap((col) =>
          canaries.map((canary) => ({ col: col.name, canary })),
        );
        for (const batch of chunkItems(pairs, 400)) {
          const params: string[] = [];
          const selectExprs = batch.map((pair, idx) => {
            params.push(pair.canary.toLowerCase());
            return `SUM(CASE WHEN instr(lower(CAST(${quoteSqliteIdentifier(pair.col)} AS TEXT)), ?) > 0 THEN 1 ELSE 0 END) AS c_${idx}`;
          });
          const sql = `SELECT ${selectExprs.join(', ')} FROM ${quoteSqliteIdentifier(table.name)}`;
          const row = db.prepare(sql).get(...params);
          for (let idx = 0; idx < batch.length; idx += 1) {
            const pair = batch[idx];
            if (pair === undefined) continue;
            const cnt = readRowCountField(row, `c_${idx}`);
            if (cnt > 0) {
              violations.push(
                `${table.id}.${pair.col}: ${cnt} row(s) contain canary "${pair.canary}"`,
              );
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
      const violations: string[] = [];

      await runSequential(schemaRes.value.tables, async (table) => {
        if (signal.aborted) throw new Error('Cancelled');
        const scannableCols = table.columns.filter((c) => c.normalizedType !== 'binary');
        if (scannableCols.length === 0 || canaries.length === 0) return;
        const pairs = scannableCols.flatMap((col) =>
          canaries.map((canary) => ({ col: col.name, canary })),
        );
        await runSequential(chunkItems(pairs, 400), async (batch) => {
          const params: string[] = [];
          const selectExprs = batch.map((pair, idx) => {
            params.push(pair.canary.toLowerCase());
            return `SUM(CASE WHEN strpos(lower(${quotePgIdentifier(pair.col)}::text), $${idx + 1}) > 0 THEN 1 ELSE 0 END)::int AS c_${idx}`;
          });
          const res = await pool.query(
            `SELECT ${selectExprs.join(', ')} FROM ${quotePgTable(table.id)}`,
            params,
          );
          const row = res.rows[0];
          for (let idx = 0; idx < batch.length; idx += 1) {
            const pair = batch[idx];
            if (pair === undefined) continue;
            const cnt = readRowCountField(row, `c_${idx}`);
            if (cnt > 0) {
              violations.push(
                `${table.id}.${pair.col}: ${cnt} row(s) contain canary "${pair.canary}"`,
              );
            }
          }
        });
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
      const violations: string[] = [];

      await this.withReadOnlyConnection(async (conn) => {
        await runSequential(schemaRes.value.tables, async (table) => {
          if (signal.aborted) throw new Error('Cancelled');
          const scannableCols = table.columns.filter((c) => c.normalizedType !== 'binary');
          if (scannableCols.length === 0 || canaries.length === 0) return;
          const pairs = scannableCols.flatMap((col) =>
            canaries.map((canary) => ({ col: col.name, canary })),
          );
          await runSequential(chunkItems(pairs, 400), async (batch) => {
            const params: string[] = [];
            const selectExprs = batch.map((pair, idx) => {
              params.push(pair.canary.toLowerCase());
              return `SUM(CASE WHEN LOCATE(?, LOWER(CAST(${quoteMysqlIdentifier(pair.col)} AS CHAR))) > 0 THEN 1 ELSE 0 END) AS c_${idx}`;
            });
            const [rows] = await conn.query(
              `SELECT ${selectExprs.join(', ')} FROM ${quoteMysqlTable(table.id)}`,
              params,
            );
            const first = Array.isArray(rows) ? rows[0] : undefined;
            for (let idx = 0; idx < batch.length; idx += 1) {
              const pair = batch[idx];
              if (pair === undefined) continue;
              const cnt = readRowCountField(first, `c_${idx}`);
              if (cnt > 0) {
                violations.push(
                  `${table.id}.${pair.col}: ${cnt} row(s) contain canary "${pair.canary}"`,
                );
              }
            }
          });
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
        ? `Verified manifest.json SHA-256 integrity across ${entries.length} file(s) (FK replay requires a live DB or SQLite artifact)`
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
          skipped: true,
          details: `Skipped in-memory SQLite replay (${fileInfo.size} bytes exceeds ${MAX_IN_MEMORY_REPLAY_BYTES}-byte cap); verify against a target SQLite DB directly.`,
        });
      }
      const content = await readFile(this.sqlFilePath, 'utf8');
      const unsafeReason = findUnsafeSqliteDumpDirective(content);
      if (unsafeReason !== null) {
        return ok({
          kind: 'referential-integrity',
          passed: false,
          details: `SQLite dump replay blocked for safety: ${unsafeReason}`,
          violations: [unsafeReason],
        });
      }
      const { DatabaseSync: DatabaseSyncCtor } = await loadNodeSqlite();
      const memDb = new DatabaseSyncCtor(':memory:');
      try {
        if (typeof memDb.enableDefensive === 'function') {
          memDb.enableDefensive(true);
        }
        if (typeof memDb.setAuthorizer === 'function') {
          // SQLite authorizer action codes: 19=PRAGMA, 24=ATTACH, 25=DETACH; result 0=OK, 1=DENY.
          memDb.setAuthorizer((actionCode, arg1) => {
            if (actionCode === 24 || actionCode === 25) return 1;
            if (
              actionCode === 19 &&
              arg1 !== null &&
              !ALLOWED_SQLITE_PRAGMAS.has(arg1.toLowerCase())
            ) {
              return 1;
            }
            return 0;
          });
        }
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
      skipped: true,
      details:
        'Skipped RI replay (requires SQLite dump with DDL or live target DB; PostgreSQL/MySQL SQL dumps cannot be replayed in-memory)',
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
