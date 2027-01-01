import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { DialectKind, GraftConfig } from '@ghost-alpha/graftdb-contracts';
import type { SourceDialectAdapter } from '@ghost-alpha/graftdb-core';
import {
  MysqlSourceAdapter,
  PostgresSourceAdapter,
  SqliteSourceAdapter,
  loadGraftConfigFile,
  parseMysqlDatabaseName,
} from '@ghost-alpha/graftdb-adapters';
import type { IoStreams } from './inspect.js';
import { createDemoDatabase, type DemoDatabaseHandle } from '../demo-db.js';
import { loadEnvWithDotenv } from '../env-loader.js';
import { formatGraftError } from '../format-error.js';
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
        'env-file': { type: 'string' };
        'no-env-file': { type: 'boolean'; default: false };
        'out-dir': { type: 'string' };
        'no-open': { type: 'boolean'; default: false };
        demo: { type: 'boolean'; default: false };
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
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
        'out-dir': { type: 'string' },
        'no-open': { type: 'boolean', default: false },
        demo: { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const effectiveEnv = loadEnvWithDotenv(env, {
    ...(parsed.values['env-file'] !== undefined ? { envFile: parsed.values['env-file'] } : {}),
    noEnvFile: parsed.values['no-env-file'],
  });

  let demoHandle: DemoDatabaseHandle | null = null;
  let initialConfig: GraftConfig | undefined;
  let configPath: string | undefined;

  if (parsed.values.config !== undefined) {
    configPath = resolve(parsed.values.config);
    const loaded = await loadGraftConfigFile(configPath);
    if (!loaded.ok) {
      io.stderr(formatGraftError(loaded.error));
      return 2;
    }
    initialConfig = loaded.value;
  }

  let dbInput = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const envVal = effectiveEnv[parsed.values['db-env']];
    if (envVal === undefined || envVal.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbInput = envVal;
  } else if (dbInput === undefined && initialConfig !== undefined) {
    dbInput = effectiveEnv[initialConfig.sourceEnv];
  }

  // Zero-arg onboarding fallback: auto-load ./graftdb.yaml -> GRAFTDB_SOURCE_URL / DATABASE_URL -> built-in demo DB.
  if (parsed.values.demo || dbInput === undefined || dbInput.trim().length === 0) {
    if (!parsed.values.demo && initialConfig === undefined && parsed.values.config === undefined) {
      const defaultConfigPath = resolve(process.cwd(), 'graftdb.yaml');
      if (existsSync(defaultConfigPath)) {
        const loaded = await loadGraftConfigFile(defaultConfigPath);
        if (loaded.ok) {
          configPath = defaultConfigPath;
          initialConfig = loaded.value;
          dbInput = effectiveEnv[loaded.value.sourceEnv];
        }
      }
    }

    if (!parsed.values.demo && (dbInput === undefined || dbInput.trim().length === 0)) {
      const fallbackUrl = effectiveEnv['GRAFTDB_SOURCE_URL'] ?? effectiveEnv['DATABASE_URL'];
      if (fallbackUrl !== undefined && fallbackUrl.trim().length > 0) {
        dbInput = fallbackUrl;
        io.stdout('Detected database connection from environment / .env.\n');
      }
    }

    if (parsed.values.demo || dbInput === undefined || dbInput.trim().length === 0) {
      demoHandle = await createDemoDatabase();
      dbInput = demoHandle.dbPath;
      initialConfig = demoHandle.config;
      configPath = undefined;
      if (!parsed.values.demo) {
        io.stdout(
          'No --db or ./graftdb.yaml found — launching GraftDB Studio with built-in synthetic SaaS demo database.\n' +
            'Pass --db <path|url> or --db-env <ENV_VAR> to connect your own database.\n',
        );
      }
    }
  }

  const dialectRaw = parsed.values.dialect;
  if (
    dialectRaw !== undefined &&
    dialectRaw !== 'sqlite' &&
    dialectRaw !== 'postgres' &&
    dialectRaw !== 'mysql'
  ) {
    demoHandle?.cleanup();
    io.stderr(`Error: invalid --dialect "${dialectRaw}". Expected sqlite | postgres | mysql.\n`);
    return 2;
  }

  const dialect: DialectKind =
    demoHandle !== null
      ? 'sqlite'
      : dialectRaw === 'postgres' ||
          initialConfig?.dialect === 'postgres' ||
          /^postgres(ql)?:\/\//i.test(dbInput)
        ? 'postgres'
        : dialectRaw === 'mysql' ||
            initialConfig?.dialect === 'mysql' ||
            /^mysql2?:\/\//i.test(dbInput)
          ? 'mysql'
          : 'sqlite';
  const isNetwork = dialect === 'postgres' || dialect === 'mysql';

  let port = 0;
  if (parsed.values.port !== undefined) {
    const num = Number.parseInt(parsed.values.port, 10);
    if (
      !Number.isFinite(num) ||
      num < 0 ||
      num > 65_535 ||
      String(num) !== parsed.values.port.trim()
    ) {
      demoHandle?.cleanup();
      io.stderr('Error: --port must be an integer between 0 and 65535.\n');
      return 2;
    }
    port = num;
  }

  const sourcePath = isNetwork ? undefined : resolve(dbInput);
  if (sourcePath !== undefined && !existsSync(sourcePath)) {
    demoHandle?.cleanup();
    io.stderr(`Error: SQLite database file not found: ${dbInput}\n`);
    return 1;
  }

  const mysqlDefaultDb = dialect === 'mysql' ? parseMysqlDatabaseName(dbInput) : null;
  const schemas =
    parsed.values.schema !== undefined && parsed.values.schema.length > 0
      ? parsed.values.schema
      : initialConfig?.schemas !== undefined && initialConfig.schemas.length > 0
        ? initialConfig.schemas
        : dialect === 'postgres'
          ? ['public']
          : mysqlDefaultDb !== null
            ? [mysqlDefaultDb]
            : undefined;

  const source: SourceDialectAdapter =
    dialect === 'postgres'
      ? new PostgresSourceAdapter(dbInput, schemas)
      : dialect === 'mysql'
        ? new MysqlSourceAdapter(dbInput, schemas)
        : new SqliteSourceAdapter(sourcePath ?? resolve(dbInput));

  const secretEnvName = initialConfig?.secretEnv ?? parsed.values['secret-env'];
  const outputRootDir = resolve(parsed.values['out-dir'] ?? process.cwd());

  let handle: Awaited<ReturnType<typeof startStudioServer>> | null = null;
  try {
    handle = await startStudioServer({
      source,
      dialect,
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(schemas !== undefined ? { includeSchemas: schemas } : {}),
      ...(initialConfig !== undefined ? { initialConfig } : {}),
      ...(configPath !== undefined ? { configPath } : {}),
      secretEnvName,
      outputRootDir,
      port,
      env: effectiveEnv,
    });

    io.stdout(
      [
        `GraftDB Studio listening on loopback only (127.0.0.1:${handle.port})`,
        `Open: ${handle.url}`,
        `Security: token lives in URL fragment (#token=...), exchanged into HttpOnly SameSite=Strict session cookie.`,
        configPath !== undefined
          ? `Config: writable (${configPath})`
          : demoHandle !== null
            ? `Config: built-in demo DB (read-only preview)`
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
    demoHandle?.cleanup();
  }
}
