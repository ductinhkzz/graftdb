import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PostgresSourceAdapter, SqliteSourceAdapter } from '@ghost-alpha/graftdb-adapters';
import { parseGraftConfig } from '@ghost-alpha/graftdb-contracts';
import { createDemoDatabase } from '../src/demo-db.js';
import { runMcpServer } from '../src/mcp/server.js';

interface RpcResponse {
  readonly jsonrpc: string;
  readonly id?: string | number | null;
  readonly result?: {
    readonly tools?: readonly { readonly name: string }[];
    readonly content?: readonly { readonly type: string; readonly text: string }[];
    readonly isError?: boolean;
    readonly serverInfo?: { readonly name: string };
  };
  readonly error?: { readonly code: number; readonly message: string };
}

function parseResponses(raw: string): RpcResponse[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RpcResponse);
}

describe('graftdb mcp server (stdio JSON-RPC 2.0)', () => {
  it('supports initialize, schema inspection, verified sandbox refresh, PII-free querying, and blocks writes', async () => {
    const demo = await createDemoDatabase();
    const source = new SqliteSourceAdapter(demo.dbPath);
    const input = new PassThrough();
    const output = new PassThrough();
    let stdout = '';
    output.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    const controller = new AbortController();
    const serverPromise = runMcpServer(
      {
        source,
        dialect: 'sqlite',
        sourcePath: demo.dbPath,
        baseConfig: demo.config,
        secretBytes: Buffer.from('mcp-test-secret-v1', 'utf8'),
        version: '0.2.0',
        input,
        output,
        logError: () => undefined,
      },
      controller.signal,
    );

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'graftdb_schema_graph', arguments: {} },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'graftdb_refresh_sandbox',
          arguments: {
            canaries: ['alice.demo@northwind.example', 'bob.demo@northwind.example'],
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'graftdb_query_sandbox',
          arguments: { sql: 'SELECT email, email_verified_at, full_name FROM users ORDER BY id' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'graftdb_query_sandbox',
          arguments: { sql: 'DROP TABLE users' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'graftdb_query_sandbox',
          arguments: { sql: "SELECT 1; ATTACH DATABASE '/tmp/pwn.db' AS p" },
        },
      },
    ];

    for (const req of requests) {
      input.write(`${JSON.stringify(req)}\n`);
    }
    input.end();

    try {
      const exitCode = await serverPromise;
      expect(exitCode).toBe(0);
    } finally {
      await source.close();
      demo.cleanup();
    }

    const responses = parseResponses(stdout);
    const byId = new Map(responses.map((r) => [r.id, r]));

    expect(byId.get(1)?.result?.serverInfo?.name).toBe('graftdb');
    expect(byId.get(2)?.result?.tools?.map((t) => t.name)).toEqual([
      'graftdb_schema_graph',
      'graftdb_refresh_sandbox',
      'graftdb_query_sandbox',
    ]);

    const schemaText = byId.get(3)?.result?.content?.[0]?.text ?? '';
    expect(schemaText).toContain('organizations');
    expect(schemaText).toContain('deferredEdges');

    const refreshText = byId.get(4)?.result?.content?.[0]?.text ?? '';
    expect(byId.get(4)?.result?.isError).toBeUndefined();
    expect(refreshText).toContain('"verified": true');

    const queryText = byId.get(5)?.result?.content?.[0]?.text ?? '';
    expect(byId.get(5)?.result?.isError).toBeUndefined();
    expect(queryText).not.toContain('alice.demo@northwind.example');
    expect(queryText).not.toContain('bob.demo@northwind.example');
    expect(queryText).toContain('2026-01-10T09:00:00Z');

    expect(byId.get(6)?.result?.isError).toBe(true);
    expect(byId.get(7)?.result?.isError).toBe(true);
  });

  it.runIf(Boolean(process.env['GRAFTDB_TEST_PG_URL']))(
    'pulls a verified PII-free SQLite sandbox from live PostgreSQL 17 and serves safe agent queries',
    async () => {
      const pgUrl = process.env['GRAFTDB_TEST_PG_URL'] ?? '';
      const parsed = new URL(pgUrl);
      parsed.pathname = '/graft_p1_features';
      const p1Url = parsed.toString();

      const cfg = parseGraftConfig({
        version: 1,
        dialect: 'postgres',
        schemas: ['public', 'billing'],
        sourceEnv: 'GRAFTDB_SOURCE_URL',
        secretEnv: 'GRAFTDB_SECRET',
        targets: [{ mode: 'sample', table: 'billing.invoices', limit: 10 }],
      });
      if (!cfg.ok) throw new Error('Invalid config');

      const source = new PostgresSourceAdapter(p1Url, ['public', 'billing']);
      const input = new PassThrough();
      const output = new PassThrough();
      let stdout = '';
      output.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });

      const serverPromise = runMcpServer(
        {
          source,
          dialect: 'postgres',
          includeSchemas: ['public', 'billing'],
          baseConfig: cfg.value,
          secretBytes: Buffer.from('mcp-pg17-secret-v1', 'utf8'),
          version: '0.2.0',
          input,
          output,
          logError: () => undefined,
        },
        new AbortController().signal,
      );

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'graftdb_refresh_sandbox',
            arguments: { canaries: ['pg.p1.alice@example.test'] },
          },
        })}\n`,
      );
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'graftdb_query_sandbox',
            arguments: {
              sql: 'SELECT email, status FROM public__accounts JOIN billing__invoices ON billing__invoices.account_id = public__accounts.id',
            },
          },
        })}\n`,
      );
      input.end();

      try {
        expect(await serverPromise).toBe(0);
      } finally {
        await source.close();
      }

      const byId = new Map(parseResponses(stdout).map((r) => [r.id, r]));
      expect(byId.get(1)?.result?.content?.[0]?.text ?? '').toContain('"verified": true');
      const queryText = byId.get(2)?.result?.content?.[0]?.text ?? '';
      expect(byId.get(2)?.result?.isError).toBeUndefined();
      expect(queryText).not.toContain('pg.p1.alice@example.test');
      expect(queryText).toContain('failed');
    },
  );
});
