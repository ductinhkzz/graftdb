import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  parseGraftConfig,
  parseWhereExpression,
  type DialectKind,
  type GraftConfig,
  type TableId,
  type TargetRule,
} from '@ghost-alpha/graftdb-contracts';
import {
  executePull,
  inspectSchema,
  verifyArtifact,
  type SourceDialectAdapter,
} from '@ghost-alpha/graftdb-core';
import {
  DirectSqliteSink,
  FileBackedDeferredUpdateStore,
  SqliteDbVerifier,
  SqliteSourceAdapter,
  createSqliteTableNameResolver,
  nodeHmacSha256,
  synthesizeSqliteDdl,
} from '@ghost-alpha/graftdb-adapters';

const MAX_QUERY_LIMIT = 200;
const DEFAULT_QUERY_LIMIT = 50;
const MAX_CELL_CHARS = 2_000;

interface JsonRpcRequest {
  readonly jsonrpc: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface GraftMcpServerOptions {
  readonly source: SourceDialectAdapter;
  readonly dialect: DialectKind;
  readonly sourcePath?: string;
  readonly includeSchemas?: readonly string[];
  readonly baseConfig: GraftConfig;
  readonly secretBytes: Uint8Array;
  readonly sandboxPath?: string;
  readonly version: string;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly logError?: (message: string) => void;
}

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'graftdb_schema_graph',
    description:
      'Inspect the source database schema graph (tables, columns, PKs, FKs, cyclic SCCs, deferred edges, and detected PII columns). Returns metadata only — zero row data.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'graftdb_refresh_sandbox',
    description:
      'Pull a small, referentially intact, deterministically anonymized subset into a local SQLite sandbox and run mandatory FK/unique/canary verification before exposing it to queries.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          description: 'Optional override targets to seed from (table, limit, where expression).',
          items: {
            type: 'object',
            properties: {
              table: { type: 'string' },
              limit: { type: 'integer', minimum: 1, maximum: 5000 },
              where: { type: 'string' },
            },
            required: ['table'],
            additionalProperties: false,
          },
        },
        canaries: {
          type: 'array',
          description: 'Optional plaintext PII canary strings that must not appear in the sandbox.',
          items: { type: 'string' },
        },
        autoAnonymize: {
          type: 'boolean',
          description:
            'Automatically anonymize heuristically detected PII columns (default: true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'graftdb_query_sandbox',
    description:
      'Execute a strictly read-only SELECT/WITH/EXPLAIN query against the verified PII-free local SQLite sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: {
          type: 'string',
          description: 'Single read-only SQL query (SELECT, WITH, or EXPLAIN).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_QUERY_LIMIT,
          description: `Max rows returned (default: ${DEFAULT_QUERY_LIMIT}, max: ${MAX_QUERY_LIMIT}).`,
        },
      },
      required: ['sql'],
      additionalProperties: false,
    },
  },
];

function stripSqlCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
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
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function validateReadOnlySandboxSql(rawSql: string): string | null {
  const cleaned = stripSqlCommentsAndLiterals(rawSql).trim();
  if (cleaned.length === 0) return 'Query cannot be empty.';
  const withoutTrailingSemi = cleaned.endsWith(';') ? cleaned.slice(0, -1).trim() : cleaned;
  if (withoutTrailingSemi.includes(';')) {
    return 'Multiple SQL statements are forbidden in graftdb_query_sandbox.';
  }
  if (!/^(SELECT|WITH|EXPLAIN)\b/i.test(withoutTrailingSemi)) {
    return 'Only read-only SELECT, WITH, or EXPLAIN queries are permitted.';
  }
  const forbidden =
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|LOAD_EXTENSION)\b/i;
  if (forbidden.test(withoutTrailingSemi)) {
    return 'Disallowed write or administrative SQL keyword detected.';
  }
  return null;
}

function sanitizeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).subarray(0, 16).toString('hex')}${value.length > 16 ? '...' : ''}`;
  }
  if (typeof value === 'string' && value.length > MAX_CELL_CHARS) {
    return `${value.slice(0, MAX_CELL_CHARS)}...[truncated]`;
  }
  return value;
}

function formatToolText(payload: unknown): {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly isError?: boolean;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function formatToolError(message: string): {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly isError: true;
} {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function writeResponse(output: Writable, payload: unknown): void {
  output.write(`${JSON.stringify(payload)}\n`);
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

/**
 * Starts a zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 server over stdio
 * (or custom streams in tests) backed by a verified PII-free local SQLite sandbox.
 */
export async function runMcpServer(
  options: GraftMcpServerOptions,
  signal: AbortSignal,
): Promise<number> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const logError = options.logError ?? ((msg) => process.stderr.write(`${msg}\n`));

  const sandboxDir =
    options.sandboxPath !== undefined
      ? dirname(options.sandboxPath)
      : join(tmpdir(), `graftdb-mcp-${randomBytes(8).toString('hex')}`);
  const ownsSandboxDir = options.sandboxPath === undefined;
  mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  const activeSandboxPath = options.sandboxPath ?? join(sandboxDir, 'sandbox.sqlite');
  let sandboxReady = false;

  const handleSchemaGraph = async () => {
    const introspectOpts =
      options.includeSchemas !== undefined ? { includeSchemas: options.includeSchemas } : {};
    const rawRes = await options.source.introspector.introspect(introspectOpts, signal);
    if (!rawRes.ok) return formatToolError(`Schema introspection failed: ${rawRes.error.message}`);
    const cachedIntrospector = {
      capabilities: options.source.introspector.capabilities,
      introspect: () => Promise.resolve(rawRes),
      sampleColumnValues: options.source.introspector.sampleColumnValues.bind(
        options.source.introspector,
      ),
      close: () => Promise.resolve(),
    };
    const res = await inspectSchema(
      { introspector: cachedIntrospector },
      {
        onUnbreakableCycle: options.baseConfig.onUnbreakableCycle,
        samplePii: false,
        ...introspectOpts,
      },
      signal,
    );
    if (!res.ok) return formatToolError(`Schema inspection failed: ${res.error.message}`);
    const report = res.value;
    return formatToolText({
      dialect: rawRes.value.dialect,
      tables: rawRes.value.tables.map((t) => ({
        id: t.id,
        primaryKey: t.primaryKey,
        columns: t.columns.map((c) => ({
          name: c.name,
          type: c.rawType,
          normalizedType: c.normalizedType,
          nullable: c.nullable,
        })),
        foreignKeys: t.foreignKeys.map((fk) => ({
          id: fk.id,
          fromColumns: fk.fromColumns,
          toTable: fk.toTable,
          toColumns: fk.toColumns,
        })),
      })),
      cyclicSccs: report.plan.sccs.filter((s) => s.isCyclic),
      deferredEdges: report.plan.deferredEdges,
      piiFindings: report.piiFindings,
    });
  };

  const handleRefreshSandbox = async (argsRaw: Record<string, unknown> | null) => {
    const autoAnonymize =
      typeof argsRaw?.['autoAnonymize'] === 'boolean' ? argsRaw['autoAnonymize'] : true;
    const canaries = Array.isArray(argsRaw?.['canaries'])
      ? argsRaw['canaries'].filter((c): c is string => typeof c === 'string' && c.length > 0)
      : [];

    let targets: TargetRule[] = options.baseConfig.targets;
    if (Array.isArray(argsRaw?.['targets']) && argsRaw['targets'].length > 0) {
      const parsedTargets: TargetRule[] = [];
      for (const item of argsRaw['targets']) {
        const rec = asRecord(item);
        const table = rec?.['table'];
        if (typeof table !== 'string' || table.trim().length === 0) {
          return formatToolError('Each target entry requires a non-empty string "table".');
        }
        const limit =
          typeof rec?.['limit'] === 'number' && Number.isFinite(rec['limit'])
            ? Math.min(Math.max(Math.trunc(rec['limit']), 1), 5_000)
            : 100;
        const whereRaw = rec?.['where'];
        if (typeof whereRaw === 'string' && whereRaw.trim().length > 0) {
          const whereRes = parseWhereExpression(whereRaw);
          if (!whereRes.ok) {
            return formatToolError(
              `Invalid where expression "${whereRaw}": ${whereRes.error.message}`,
            );
          }
          parsedTargets.push({ mode: 'sample', table, limit, where: whereRes.value });
        } else {
          parsedTargets.push({ mode: 'sample', table, limit });
        }
      }
      targets = parsedTargets;
    }

    const configRes = parseGraftConfig({
      ...options.baseConfig,
      targets,
    });
    if (!configRes.ok) {
      return formatToolError(`Invalid sandbox config: ${configRes.error.message}`);
    }

    const stagingPath = join(sandboxDir, `sandbox.tmp-${randomBytes(6).toString('hex')}.sqlite`);
    const spillStore = new FileBackedDeferredUpdateStore(10_000);
    try {
      let ddlStatements: readonly string[];
      let tableNameResolver: ((tableId: TableId) => string) | undefined;
      if (options.source instanceof SqliteSourceAdapter) {
        const ddlRes = await options.source.readSourceDdl();
        if (!ddlRes.ok)
          return formatToolError(`Failed to read SQLite DDL: ${ddlRes.error.message}`);
        ddlStatements = ddlRes.value;
      } else {
        const schemaRes = await options.source.introspector.introspect(
          options.includeSchemas !== undefined ? { includeSchemas: options.includeSchemas } : {},
          signal,
        );
        if (!schemaRes.ok) {
          return formatToolError(`Schema introspection failed: ${schemaRes.error.message}`);
        }
        tableNameResolver = createSqliteTableNameResolver(schemaRes.value);
        ddlStatements = synthesizeSqliteDdl(schemaRes.value, { tableNameResolver });
      }

      const sink = new DirectSqliteSink({
        ...(options.dialect === 'sqlite' && options.sourcePath !== undefined
          ? { sourcePath: options.sourcePath }
          : {}),
        targetPath: stagingPath,
        ddlStatements,
        ...(tableNameResolver !== undefined ? { tableNameResolver } : {}),
      });

      const pullRes = await executePull(
        { source: options.source, sink, hmacSha256: nodeHmacSha256, spillStore },
        {
          config: configRes.value,
          format: 'direct-sqlite',
          secretBytes: options.secretBytes,
          ...(options.includeSchemas !== undefined
            ? { includeSchemas: options.includeSchemas }
            : {}),
          autoAnonymizeDetected: autoAnonymize,
        },
        signal,
      );
      if (!pullRes.ok) {
        rmSync(stagingPath, { force: true });
        return formatToolError(`Sandbox pull failed: ${pullRes.error.message}`);
      }

      const verifyRes = await verifyArtifact(
        { verifier: new SqliteDbVerifier(stagingPath) },
        { targetKind: 'sqlite', ...(canaries.length > 0 ? { canaries } : {}) },
        signal,
      );
      if (!verifyRes.ok || !verifyRes.value.passed) {
        rmSync(stagingPath, { force: true });
        const detail = verifyRes.ok
          ? JSON.stringify(verifyRes.value.checks)
          : verifyRes.error.message;
        return formatToolError(
          `Sandbox verification failed — refusing to expose unverified data: ${detail}`,
        );
      }

      renameSync(stagingPath, activeSandboxPath);
      sandboxReady = true;

      return formatToolText({
        status: 'ready',
        verified: true,
        dialect: options.dialect,
        totalRows: pullRes.value.totalRows,
        tableRowCounts: pullRes.value.tableRowCounts,
        anonymizedColumnCount: pullRes.value.anonymizedColumnCount,
        deferredUpdateCount: pullRes.value.deferredUpdateCount,
        warnings: pullRes.value.warnings,
        verification: verifyRes.value.checks,
      });
    } catch (error) {
      rmSync(stagingPath, { force: true });
      return formatToolError(
        `Sandbox refresh error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const handleQuerySandbox = async (argsRaw: Record<string, unknown> | null) => {
    if (!sandboxReady && !existsSync(activeSandboxPath)) {
      return formatToolError(
        'Sandbox database is not ready. Call graftdb_refresh_sandbox first to build and verify a PII-free subset.',
      );
    }
    const sql = argsRaw?.['sql'];
    if (typeof sql !== 'string') {
      return formatToolError('Parameter "sql" must be a string.');
    }
    const invalidReason = validateReadOnlySandboxSql(sql);
    if (invalidReason !== null) {
      return formatToolError(invalidReason);
    }
    const limit =
      typeof argsRaw?.['limit'] === 'number' && Number.isFinite(argsRaw['limit'])
        ? Math.min(Math.max(Math.trunc(argsRaw['limit']), 1), MAX_QUERY_LIMIT)
        : DEFAULT_QUERY_LIMIT;

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(activeSandboxPath, { readOnly: true });
    try {
      if (typeof db.enableDefensive === 'function') {
        db.enableDefensive(true);
      }
      if (typeof db.setAuthorizer === 'function') {
        // Allow only SQLITE_READ(20), SQLITE_SELECT(21), SQLITE_FUNCTION(31).
        db.setAuthorizer((actionCode) =>
          actionCode === 20 || actionCode === 21 || actionCode === 31 ? 0 : 1,
        );
      }
      const trimmed = sql.trim().replace(/;$/, '');
      const stmt = db.prepare(trimmed);
      const rows: Record<string, unknown>[] = [];
      let truncated = false;
      for (const rawRow of stmt.iterate()) {
        if (rows.length >= limit) {
          truncated = true;
          break;
        }
        if (typeof rawRow === 'object' && rawRow !== null) {
          const clean: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rawRow)) {
            clean[k] = sanitizeCell(v);
          }
          rows.push(clean);
        }
      }
      return formatToolText({ rowCount: rows.length, truncated, rows });
    } catch (error) {
      return formatToolError(
        `Sandbox query failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      db.close();
    }
  };

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id;
    const isNotification = id === undefined;

    if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
      return;
    }
    if (req.method === 'initialize') {
      if (!isNotification) {
        writeResponse(output, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'graftdb', version: options.version },
          },
        });
      }
      return;
    }
    if (req.method === 'ping') {
      if (!isNotification) {
        writeResponse(output, { jsonrpc: '2.0', id, result: {} });
      }
      return;
    }
    if (req.method === 'tools/list') {
      if (!isNotification) {
        writeResponse(output, {
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS },
        });
      }
      return;
    }
    if (req.method === 'tools/call') {
      const params = asRecord(req.params);
      const name = params?.['name'];
      const toolArgs = asRecord(params?.['arguments']);
      let result: ReturnType<typeof formatToolText>;
      if (name === 'graftdb_schema_graph') {
        result = await handleSchemaGraph();
      } else if (name === 'graftdb_refresh_sandbox') {
        result = await handleRefreshSandbox(toolArgs);
      } else if (name === 'graftdb_query_sandbox') {
        result = await handleQuerySandbox(toolArgs);
      } else {
        if (!isNotification) {
          writeResponse(output, {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown tool: ${String(name)}` },
          });
        }
        return;
      }
      if (!isNotification) {
        writeResponse(output, { jsonrpc: '2.0', id, result });
      }
      return;
    }

    if (!isNotification) {
      writeResponse(output, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    }
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  const abortHandler = (): void => {
    rl.close();
  };
  signal.addEventListener('abort', abortHandler, { once: true });

  try {
    let chain = Promise.resolve();
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      chain = chain.then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeResponse(output, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON' },
          });
          return;
        }
        const rec = asRecord(parsed);
        if (rec === null || rec['jsonrpc'] !== '2.0' || typeof rec['method'] !== 'string') {
          writeResponse(output, {
            jsonrpc: '2.0',
            id: rec?.['id'] ?? null,
            error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
          });
          return;
        }
        await handleRequest({
          jsonrpc: '2.0',
          ...(rec['id'] !== undefined ? { id: rec['id'] as string | number | null } : {}),
          method: rec['method'],
          params: rec['params'],
        });
      });
    });

    await new Promise<void>((resolvePromise) => {
      rl.once('close', () => resolvePromise());
    });
    await chain;
    return 0;
  } catch (error) {
    logError(`MCP server error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    signal.removeEventListener('abort', abortHandler);
    rl.close();
    if (ownsSandboxDir) {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  }
}
