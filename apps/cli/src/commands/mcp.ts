import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  parseGraftConfig,
  type DialectKind,
  type GraftConfig,
} from '@ghost-alpha/graftdb-contracts';
import type { SourceDialectAdapter } from '@ghost-alpha/graftdb-core';
import {
  MysqlSourceAdapter,
  PostgresSourceAdapter,
  SqliteSourceAdapter,
  loadGraftConfigFile,
  parseMysqlDatabaseName,
} from '@ghost-alpha/graftdb-adapters';
import { createDemoDatabase, type DemoDatabaseHandle } from '../demo-db.js';
import { loadEnvWithDotenv } from '../env-loader.js';
import { formatGraftError } from '../format-error.js';
import type { IoStreams } from './inspect.js';
import { runMcpServer } from '../mcp/server.js';

export async function runMcpCommand(
  args: readonly string[],
  signal: AbortSignal,
  io: IoStreams,
  env: Readonly<Record<string, string | undefined>> = process.env,
  version = '0.2.0',
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        db: { type: 'string' };
        'db-env': { type: 'string' };
        dialect: { type: 'string' };
        schema: { type: 'string'; multiple: true };
        config: { type: 'string' };
        'secret-env': { type: 'string'; default: 'GRAFTDB_SECRET' };
        'ephemeral-secret': { type: 'boolean'; default: false };
        sandbox: { type: 'string' };
        'env-file': { type: 'string' };
        'no-env-file': { type: 'boolean'; default: false };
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
        'secret-env': { type: 'string', default: 'GRAFTDB_SECRET' },
        'ephemeral-secret': { type: 'boolean', default: false },
        sandbox: { type: 'string' },
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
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
  let config: GraftConfig | undefined;

  if (parsed.values.config !== undefined) {
    const loaded = await loadGraftConfigFile(resolve(parsed.values.config));
    if (!loaded.ok) {
      io.stderr(formatGraftError(loaded.error));
      return 2;
    }
    config = loaded.value;
  } else if (!parsed.values.demo) {
    const defaultCfg = resolve(process.cwd(), 'graftdb.yaml');
    if (existsSync(defaultCfg)) {
      const loaded = await loadGraftConfigFile(defaultCfg);
      if (loaded.ok) config = loaded.value;
    }
  }

  let dbInput = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const val = effectiveEnv[parsed.values['db-env']];
    if (val === undefined || val.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbInput = val;
  } else if (dbInput === undefined && config !== undefined && !parsed.values.demo) {
    dbInput = effectiveEnv[config.sourceEnv];
  }

  if (parsed.values.demo || dbInput === undefined || dbInput.trim().length === 0) {
    if (!parsed.values.demo) {
      const fallback = effectiveEnv['GRAFTDB_SOURCE_URL'] ?? effectiveEnv['DATABASE_URL'];
      if (fallback !== undefined && fallback.trim().length > 0) {
        dbInput = fallback;
      }
    }
    if (parsed.values.demo || dbInput === undefined || dbInput.trim().length === 0) {
      if (!parsed.values.demo) {
        io.stderr('Error: provide --config, --db, --db-env, or --demo to launch graftdb mcp.\n');
        return 2;
      }
      demoHandle = await createDemoDatabase();
      dbInput = demoHandle.dbPath;
      config = demoHandle.config;
    }
  }

  const dialect: DialectKind =
    demoHandle !== null
      ? 'sqlite'
      : parsed.values.dialect === 'postgres' ||
          config?.dialect === 'postgres' ||
          /^postgres(ql)?:\/\//i.test(dbInput)
        ? 'postgres'
        : parsed.values.dialect === 'mysql' ||
            config?.dialect === 'mysql' ||
            /^mysql2?:\/\//i.test(dbInput)
          ? 'mysql'
          : 'sqlite';
  const isNetwork = dialect === 'postgres' || dialect === 'mysql';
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
      : config?.schemas !== undefined && config.schemas.length > 0
        ? config.schemas
        : dialect === 'postgres'
          ? ['public']
          : mysqlDefaultDb !== null
            ? [mysqlDefaultDb]
            : undefined;

  if (config === undefined) {
    const synthSource =
      dialect === 'postgres'
        ? new PostgresSourceAdapter(dbInput, schemas)
        : dialect === 'mysql'
          ? new MysqlSourceAdapter(dbInput, schemas)
          : new SqliteSourceAdapter(sourcePath ?? resolve(dbInput));
    try {
      const schemaRes = await synthSource.introspector.introspect(
        schemas !== undefined ? { includeSchemas: schemas } : {},
        signal,
      );
      if (!schemaRes.ok) {
        demoHandle?.cleanup();
        io.stderr(formatGraftError(schemaRes.error));
        return 1;
      }
      const firstTable = schemaRes.value.tables.find((t) => t.primaryKey.length > 0);
      if (firstTable === undefined) {
        demoHandle?.cleanup();
        io.stderr('Error: no tables with primary keys found in database.\n');
        return 1;
      }
      const built = parseGraftConfig({
        version: 1,
        dialect,
        ...(schemas !== undefined ? { schemas } : {}),
        sourceEnv: 'GRAFTDB_SOURCE_URL',
        secretEnv: parsed.values['secret-env'],
        targets: [{ mode: 'sample', table: firstTable.id, limit: 50 }],
      });
      if (!built.ok) {
        demoHandle?.cleanup();
        io.stderr(formatGraftError(built.error));
        return 2;
      }
      config = built.value;
    } finally {
      await synthSource.close();
    }
  }

  const secretEnvName = config.secretEnv;
  const secretRaw = effectiveEnv[secretEnvName];
  let secretBytes: Uint8Array;
  if (secretRaw !== undefined && secretRaw.trim().length > 0) {
    secretBytes = Buffer.from(secretRaw, 'utf8');
  } else if (demoHandle !== null || parsed.values['ephemeral-secret']) {
    secretBytes = randomBytes(32);
    io.stderr(
      `Notice: graftdb mcp using ephemeral pseudonymization key. Set ${secretEnvName} for cross-session determinism.\n`,
    );
  } else {
    io.stderr(
      `Error: pseudonymization secret env var "${secretEnvName}" is missing. Export it or pass --ephemeral-secret.\n`,
    );
    return 2;
  }

  const source: SourceDialectAdapter =
    dialect === 'postgres'
      ? new PostgresSourceAdapter(dbInput, schemas)
      : dialect === 'mysql'
        ? new MysqlSourceAdapter(dbInput, schemas)
        : new SqliteSourceAdapter(sourcePath ?? resolve(dbInput));

  try {
    return await runMcpServer(
      {
        source,
        dialect,
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        ...(schemas !== undefined ? { includeSchemas: schemas } : {}),
        baseConfig: config,
        secretBytes,
        ...(parsed.values.sandbox !== undefined
          ? { sandboxPath: resolve(parsed.values.sandbox) }
          : {}),
        version,
        logError: (msg) => io.stderr(`${msg}\n`),
      },
      signal,
    );
  } finally {
    await source.close();
    demoHandle?.cleanup();
  }
}
