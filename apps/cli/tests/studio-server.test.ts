import { request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GraftConfig,
  StudioJobEvent,
  StudioPreviewResponse,
  StudioSchemaResponse,
} from '@ghost-alpha/graftdb-contracts';
import { SqliteSourceAdapter, loadGraftConfigFile } from '@ghost-alpha/graftdb-adapters';
import { startStudioServer, type StudioServerHandle } from '../src/studio/server.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const BUILT_STUDIO_DIR = resolve(TEST_DIR, '../dist/studio-ui');

interface RawHttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

function sendRawRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Readonly<Record<string, string>>;
    body?: string;
  } = {},
): Promise<RawHttpResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    let responseStarted = false;
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        responseStarted = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', (err) => {
      const code = 'code' in err ? err.code : undefined;
      if (responseStarted && (code === 'EPIPE' || code === 'ECONNRESET')) {
        return;
      }
      rejectPromise(err);
    });
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function createFixtureDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE orgs (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        primary_owner_id INTEGER REFERENCES users(id)
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL REFERENCES orgs(id),
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        bio TEXT
      );
      PRAGMA foreign_keys = OFF;
      INSERT INTO orgs (id, name, primary_owner_id) VALUES (1, 'Acme Corp', 1);
      INSERT INTO users (id, org_id, email, full_name, bio) VALUES
        (1, 1, 'alice@realcorp.example', 'Alice Wonderland', 'Staff engineer'),
        (2, 1, 'bob@realcorp.example', 'Bob Builder', NULL);
      PRAGMA foreign_keys = ON;
    `);
  } finally {
    db.close();
  }
}

function parseSseEvents(raw: string): StudioJobEvent[] {
  const events: StudioJobEvent[] = [];
  for (const block of raw.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload.length > 0) {
          events.push(JSON.parse(payload) as StudioJobEvent);
        }
      }
    }
  }
  return events;
}

const tempDirs: string[] = [];
const handles: StudioServerHandle[] = [];
const sources: SqliteSourceAdapter[] = [];

async function setupStudio(options: {
  withConfig?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  staticDir?: string;
}): Promise<{
  readonly dir: string;
  readonly dbPath: string;
  readonly configPath?: string;
  readonly handle: StudioServerHandle;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'graftdb-studio-test-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'source.sqlite');
  createFixtureDb(dbPath);

  let configPath: string | undefined;
  let initialConfig: GraftConfig | undefined;
  if (options.withConfig) {
    configPath = join(dir, 'graftdb.yaml');
    await writeFile(
      configPath,
      [
        '# Persistent studio comment',
        'version: 1',
        'dialect: sqlite',
        'sourceEnv: GRAFTDB_SOURCE_URL',
        'secretEnv: GRAFTDB_SECRET',
        'onUnbreakableCycle: error',
        'targets:',
        '  - mode: full',
        '    table: main.orgs',
        '',
      ].join('\n'),
      'utf8',
    );
    const loaded = await loadGraftConfigFile(configPath);
    if (!loaded.ok) throw new Error(loaded.error.message);
    initialConfig = loaded.value;
  }

  const source = new SqliteSourceAdapter(dbPath);
  sources.push(source);

  const handle = await startStudioServer({
    source,
    dialect: 'sqlite',
    sourcePath: dbPath,
    ...(initialConfig !== undefined ? { initialConfig } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
    secretEnvName: 'GRAFTDB_SECRET',
    outputRootDir: dir,
    staticDir: options.staticDir ?? BUILT_STUDIO_DIR,
    env: options.env ?? {},
  });
  handles.push(handle);

  return { dir, dbPath, ...(configPath !== undefined ? { configPath } : {}), handle };
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  await Promise.all(sources.splice(0).map((s) => s.close()));
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('Studio loopback server security & APIs', () => {
  it('enforces Host allowlist, X-GraftDB-Token, Origin, Sec-Fetch-Site, body cap, and security headers', async () => {
    const { handle } = await setupStudio({ withConfig: true });

    // DNS rebinding Host rejected
    const badHost = await sendRawRequest(handle.port, '/api/schema', {
      headers: {
        Host: 'evil.example:80',
        'X-GraftDB-Token': handle.token,
      },
    });
    expect(badHost.status).toBe(403);
    expect(badHost.headers['content-security-policy']).toContain("default-src 'self'");
    expect(badHost.headers['x-content-type-options']).toBe('nosniff');
    expect(badHost.headers['referrer-policy']).toBe('no-referrer');
    expect(badHost.headers['cache-control']).toBe('no-store');

    // Missing token rejected
    const noToken = await fetch(`${handle.origin}/api/schema`);
    expect(noToken.status).toBe(401);

    // Wrong token rejected
    const wrongToken = await fetch(`${handle.origin}/api/schema`, {
      headers: { 'X-GraftDB-Token': '0'.repeat(64) },
    });
    expect(wrongToken.status).toBe(401);

    // Query-string token must NOT authenticate
    const queryToken = await fetch(`${handle.origin}/api/schema?token=${handle.token}`);
    expect(queryToken.status).toBe(401);

    // Cross-origin mutating request rejected
    const crossOrigin = await fetch(`${handle.origin}/api/preview`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        Origin: 'https://attacker.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ table: 'main.users' }),
    });
    expect(crossOrigin.status).toBe(403);

    // Sec-Fetch-Site: cross-site rejected
    const crossSite = await fetch(`${handle.origin}/api/preview`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ table: 'main.users' }),
    });
    expect(crossSite.status).toBe(403);

    // Oversize body rejected with 413 (declare Content-Length > 1 MiB without racing a 1.1 MiB flush)
    const tooLarge = await sendRawRequest(handle.port, '/api/preview', {
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${handle.port}`,
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
        'Content-Length': String(1_100_000),
      },
      body: '{}',
    });
    expect(tooLarge.status).toBe(413);

    // Path traversal on static assets rejected
    const traversal = await sendRawRequest(handle.port, '/../../etc/passwd', {
      headers: { Host: `127.0.0.1:${handle.port}` },
    });
    expect(traversal.status).toBe(403);
  });

  it('serves schema, deterministic side-by-side preview (with ephemeral key fallback), and comment-preserving YAML save', async () => {
    const { handle, configPath } = await setupStudio({ withConfig: true, env: {} });

    const schemaRes = await fetch(`${handle.origin}/api/schema`, {
      headers: { 'X-GraftDB-Token': handle.token },
    });
    expect(schemaRes.status).toBe(200);
    const schemaData = (await schemaRes.json()) as StudioSchemaResponse;
    expect(schemaData.dialect).toBe('sqlite');
    expect(schemaData.canSaveConfig).toBe(true);
    expect(schemaData.hasSecretEnv).toBe(false);
    expect(schemaData.schema.tables.map((t) => t.id).toSorted()).toEqual([
      'main.orgs',
      'main.users',
    ]);
    expect(schemaData.plan.sccs.some((s) => s.isCyclic)).toBe(true);
    expect(schemaData.piiFindings.some((f) => f.column === 'email')).toBe(true);

    // Preview returns raw vs. pseudonymized rows with ephemeralPreviewKey = true
    const previewRes = await fetch(`${handle.origin}/api/preview`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        table: 'main.users',
        limit: 5,
        autoAnonymize: true,
        piiRules: [],
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewData = (await previewRes.json()) as StudioPreviewResponse;
    expect(previewData.ephemeralPreviewKey).toBe(true);
    expect(previewData.rows).toHaveLength(2);
    expect(previewData.anonymizedColumns).toContain('email');
    expect(previewData.anonymizedColumns).toContain('full_name');

    const row0 = previewData.rows[0];
    const row1 = previewData.rows[1];
    expect(row0?.raw['email']).toBe('alice@realcorp.example');
    expect(row0?.anonymized['email']).not.toBe('alice@realcorp.example');
    expect(row0?.anonymized['bio']).toBe('Staff engineer');
    expect(row1?.anonymized['bio']).toBeNull();

    // Saving invalid inline URI config is rejected
    const badSave = await fetch(`${handle.origin}/api/config`, {
      method: 'PUT',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: {
          ...schemaData.config,
          sourceEnv: 'postgres://user:pass@localhost/db',
        },
      }),
    });
    expect(badSave.status).toBe(400);

    // Saving valid config preserves YAML comments
    const goodSave = await fetch(`${handle.origin}/api/config`, {
      method: 'PUT',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: {
          ...schemaData.config,
          onUnbreakableCycle: 'defer-constraints',
        },
      }),
    });
    expect(goodSave.status).toBe(200);
    if (configPath !== undefined) {
      const savedYaml = await readFile(configPath, 'utf8');
      expect(savedYaml).toContain('# Persistent studio comment');
      expect(savedYaml).toContain('onUnbreakableCycle: defer-constraints');
    }
  });

  it('streams SSE pull events, blocks output traversal, and handles cancel lookup cleanly', async () => {
    const { dir, handle } = await setupStudio({
      withConfig: true,
      env: { GRAFTDB_SECRET: 'studio-test-hmac-secret-1234' },
    });

    const schemaRes = await fetch(`${handle.origin}/api/schema`, {
      headers: { 'X-GraftDB-Token': handle.token },
    });
    const schemaData = (await schemaRes.json()) as StudioSchemaResponse;
    expect(schemaData.hasSecretEnv).toBe(true);

    // Reject path traversal in outputName
    const escapeRes = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: schemaData.config,
        format: 'sql',
        outputName: '../escape.sql',
      }),
    });
    expect(escapeRes.status).toBe(400);

    // Unknown job cancel returns 404
    const cancelRes = await fetch(`${handle.origin}/api/pull/deadbeef/cancel`, {
      method: 'POST',
      headers: { 'X-GraftDB-Token': handle.token },
    });
    expect(cancelRes.status).toBe(404);

    // Execute real SSE pull
    const pullRes = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: schemaData.config,
        format: 'sql',
        outputName: 'exports/seed.sql',
        includeDdl: true,
        autoAnonymize: true,
      }),
    });
    expect(pullRes.status).toBe(200);
    expect(pullRes.headers.get('content-type')).toContain('text/event-stream');

    const rawSse = await pullRes.text();
    const events = parseSseEvents(rawSse);
    expect(events.some((e) => e.type === 'started')).toBe(true);
    expect(events.some((e) => e.type === 'progress')).toBe(true);
    const completeEvent = events.find((e) => e.type === 'complete');
    expect(completeEvent).toBeDefined();
    if (completeEvent?.type === 'complete') {
      expect(completeEvent.summary.totalRows).toBe(3);
      expect(completeEvent.sha256).toMatch(/^[a-f0-9]{64}$/);
    }

    const dumpPath = join(dir, 'exports/seed.sql');
    expect(existsSync(dumpPath)).toBe(true);
    const sqlText = await readFile(dumpPath, 'utf8');
    expect(sqlText).not.toContain('alice@realcorp.example');
    expect(sqlText).not.toContain('bob@realcorp.example');
  });

  it('blocks symlink escapes on static assets and output paths, and rejects dialect mismatch', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'graftdb-outside-'));
    tempDirs.push(outsideDir);
    const secretFile = join(outsideDir, 'secret.txt');
    await writeFile(secretFile, 'top-secret', 'utf8');

    const staticDir = await mkdtemp(join(tmpdir(), 'graftdb-static-'));
    tempDirs.push(staticDir);
    await writeFile(join(staticDir, 'index.html'), '<html>ok</html>', 'utf8');
    await symlink(secretFile, join(staticDir, 'leak.txt'));

    const { dir, handle } = await setupStudio({
      withConfig: true,
      staticDir,
      env: { GRAFTDB_SECRET: 'studio-test-hmac-secret-1234' },
    });

    // Symlink inside staticDir pointing outside must be rejected with 403
    const staticLeak = await fetch(`${handle.origin}/leak.txt`);
    expect(staticLeak.status).toBe(403);

    // HEAD request returns headers with empty body
    const headRes = await fetch(`${handle.origin}/`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');

    // Symlink inside outputRootDir pointing outside must be rejected with 400
    await symlink(outsideDir, join(dir, 'escaped-out'));
    const schemaRes = await fetch(`${handle.origin}/api/schema`, {
      headers: { 'X-GraftDB-Token': handle.token },
    });
    const schemaData = (await schemaRes.json()) as StudioSchemaResponse;

    const outputEscape = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: schemaData.config,
        format: 'sql',
        outputName: 'escaped-out/seed.sql',
      }),
    });
    expect(outputEscape.status).toBe(400);

    // Dialect mismatch rejected with 400
    const mismatchRes = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: { ...schemaData.config, dialect: 'postgres' },
        format: 'sql',
        outputName: 'seed.sql',
      }),
    });
    expect(mismatchRes.status).toBe(400);
    const mismatchBody = (await mismatchRes.json()) as { error: { code: string } };
    expect(mismatchBody.error.code).toBe('DIALECT_MISMATCH');
  });

  it('supports cross-dialect direct-sqlite export when Studio source is not sqlite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'graftdb-pg-sqlite-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'source.sqlite');
    createFixtureDb(dbPath);
    const source = new SqliteSourceAdapter(dbPath);
    sources.push(source);

    const handle = await startStudioServer({
      source,
      dialect: 'postgres',
      secretEnvName: 'GRAFTDB_SECRET',
      outputRootDir: dir,
      staticDir: BUILT_STUDIO_DIR,
      env: { GRAFTDB_SECRET: 'studio-test-hmac-secret-1234' },
    });
    handles.push(handle);

    const res = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: {
        'X-GraftDB-Token': handle.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        config: {
          version: 1,
          dialect: 'postgres',
          sourceEnv: 'GRAFTDB_SOURCE_URL',
          secretEnv: 'GRAFTDB_SECRET',
          onUnbreakableCycle: 'error',
          targets: [{ mode: 'full', table: 'main.orgs' }],
        },
        format: 'direct-sqlite',
        outputName: 'out.sqlite',
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    expect(events.some((e) => e.type === 'complete')).toBe(true);
    expect(existsSync(join(dir, 'out.sqlite'))).toBe(true);
  });

  it('serves the built Vite SPA index.html with strict CSP headers', async () => {
    const { handle } = await setupStudio({ withConfig: false });
    const res = await fetch(`${handle.origin}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    const html = await res.text();
    expect(html).toContain('GraftDB Studio');
    expect(html).toContain('<div id="root"></div>');
  });

  it('supports HttpOnly session cookie reload, locks secretEnv, and blocks accidental file overwrites', async () => {
    const { dir, handle } = await setupStudio({
      withConfig: true,
      env: { GRAFTDB_SECRET: 'studio-test-hmac-secret-1234', OTHER_SECRET: 'other-secret-value' },
    });

    // Exchange header token for HttpOnly SameSite=Strict cookie
    const sessionRes = await fetch(`${handle.origin}/api/session`, {
      method: 'POST',
      headers: { 'X-GraftDB-Token': handle.token },
    });
    expect(sessionRes.status).toBe(200);
    const setCookie = sessionRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookiePair = setCookie.split(';')[0] ?? '';

    // Reloaded SPA can fetch /api/schema using cookie without #token= fragment
    const cookieSchema = await fetch(`${handle.origin}/api/schema`, {
      headers: { Cookie: cookiePair },
    });
    expect(cookieSchema.status).toBe(200);
    const schemaData = (await cookieSchema.json()) as StudioSchemaResponse;

    // Client cannot override server-configured secretEnv
    const badSecretEnv = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: { 'X-GraftDB-Token': handle.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { ...schemaData.config, secretEnv: 'OTHER_SECRET' },
        format: 'sql',
        outputName: 'new.sql',
      }),
    });
    expect(badSecretEnv.status).toBe(400);
    const badSecretBody = (await badSecretEnv.json()) as { error: { code: string } };
    expect(badSecretBody.error.code).toBe('SECRET_ENV_MISMATCH');

    // Existing file overwrite requires explicit overwrite: true
    await writeFile(join(dir, 'existing.sql'), '-- keep me', 'utf8');
    const conflictRes = await fetch(`${handle.origin}/api/pull`, {
      method: 'POST',
      headers: { 'X-GraftDB-Token': handle.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: schemaData.config,
        format: 'sql',
        outputName: 'existing.sql',
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: { code: string } };
    expect(conflictBody.error.code).toBe('OUTPUT_EXISTS');
  });
});
