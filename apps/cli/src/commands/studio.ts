import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { GraftConfig } from '@ghost-alpha/graftdb-contracts';
import type { SourceDialectAdapter } from '@ghost-alpha/graftdb-core';
import {
  PostgresSourceAdapter,
  SqliteSourceAdapter,
  loadGraftConfigFile,
} from '@ghost-alpha/graftdb-adapters';
import type { IoStreams } from './inspect.js';
import { startStudioServer } from '../studio/server.js';

function tryOpenBrowser(url: string): void {
  let command: string;
  let args: string[];
  switch (process.platform) {
    case 'darwin':
      command = 'open';
      args = [url];
      break;
    case 'win32':
      command = 'cmd';
      args = ['/c', 'start', '', url];
      break;
    default:
      command = 'xdg-open';
      args = [url];
      break;
  }

  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Ignore browser launch failures; the URL is always printed to stdout.
  }
}

export async function runStudioCommand(
  args: readonly string[],
  signal: AbortSignal,
  io: IoStreams,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        db: { type: 'string' };
        'db-env': { type: 'string' };
        dialect: { type: 'string' };
        schema: { type: 'string'; multiple: true };
        config: { type: 'string' };
        port: { type: 'string' };
        'secret-env': { type: 'string'; default: 'GRAFTDB_SECRET' };
        'out-dir': { type: 'string' };
        'no-open': { type: 'boolean'; default: false };
      };
      strict: true;
    }>
  >;

  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        db: { type: 'string' },
        'db-env': { type: 'string' },
        dialect: { type: 'string' },
        schema: { type: 'string', multiple: true },
        config: { type: 'string' },
        port: { type: 'string' },
        'secret-env': { type: 'string', default: 'GRAFTDB_SECRET' },
        'out-dir': { type: 'string' },
        'no-open': { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  let initialConfig: GraftConfig | undefined;
  let configPath: string | undefined;
  if (parsed.values.config !== undefined) {
    configPath = resolve(parsed.values.config);
    const loaded = await loadGraftConfigFile(configPath);
    if (!loaded.ok) {
      io.stderr(`Error [${loaded.error.code}]: ${loaded.error.message}\n`);
      return 2;
    }
    initialConfig = loaded.value;
  }

  let dbInput = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const envVal = env[parsed.values['db-env']];
    if (envVal === undefined || envVal.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbInput = envVal;
  } else if (dbInput === undefined && initialConfig !== undefined) {
    dbInput = env[initialConfig.sourceEnv];
  }

  if (dbInput === undefined || dbInput.trim().length === 0) {
    io.stderr('Error: --db <sqlite-file|postgres-url> or --db-env <ENV_VAR> is required.\n');
    return 2;
  }

  const dialectRaw = parsed.values.dialect;
  if (dialectRaw !== undefined && dialectRaw !== 'sqlite' && dialectRaw !== 'postgres') {
    io.stderr(`Error: invalid --dialect "${dialectRaw}". Expected sqlite | postgres.\n`);
    return 2;
  }

  const isPostgres =
    dialectRaw === 'postgres' ||
    initialConfig?.dialect === 'postgres' ||
    /^postgres(ql)?:\/\//i.test(dbInput);

  let port = 0;
  if (parsed.values.port !== undefined) {
    const num = Number.parseInt(parsed.values.port, 10);
    if (
      !Number.isFinite(num) ||
      num < 0 ||
      num > 65_535 ||
      String(num) !== parsed.values.port.trim()
    ) {
      io.stderr('Error: --port must be an integer between 0 and 65535.\n');
      return 2;
    }
    port = num;
  }

  const sourcePath = isPostgres ? undefined : resolve(dbInput);
  if (sourcePath !== undefined && !existsSync(sourcePath)) {
    io.stderr(`Error: SQLite database file not found: ${dbInput}\n`);
    return 1;
  }

  const schemas =
    parsed.values.schema !== undefined && parsed.values.schema.length > 0
      ? parsed.values.schema
      : ['public'];

  const source: SourceDialectAdapter = isPostgres
    ? new PostgresSourceAdapter(dbInput, schemas)
    : new SqliteSourceAdapter(sourcePath ?? resolve(dbInput));

  const secretEnvName = initialConfig?.secretEnv ?? parsed.values['secret-env'];
  const outputRootDir = resolve(parsed.values['out-dir'] ?? process.cwd());

  let handle: Awaited<ReturnType<typeof startStudioServer>> | null = null;
  try {
    handle = await startStudioServer({
      source,
      dialect: isPostgres ? 'postgres' : 'sqlite',
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      includeSchemas: schemas,
      ...(initialConfig !== undefined ? { initialConfig } : {}),
      ...(configPath !== undefined ? { configPath } : {}),
      secretEnvName,
      outputRootDir,
      port,
      env,
    });

    io.stdout(
      [
        `GraftDB Studio listening on loopback only (127.0.0.1:${handle.port})`,
        `Open: ${handle.url}`,
        `Security: token lives in URL fragment (#token=...), verified via X-GraftDB-Token header.`,
        configPath !== undefined
          ? `Config: writable (${configPath})`
          : `Config: read-only preview (pass --config <graftdb.yaml> to enable saving)`,
        `Press Ctrl+C to stop.`,
        '',
      ].join('\n'),
    );

    if (!parsed.values['no-open']) {
      tryOpenBrowser(handle.url);
    }

    if (!signal.aborted) {
      await new Promise<void>((resolvePromise) => {
        signal.addEventListener('abort', () => resolvePromise(), { once: true });
      });
    }
    return 0;
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (handle !== null) {
      await handle.close();
    }
    await source.close();
  }
}
