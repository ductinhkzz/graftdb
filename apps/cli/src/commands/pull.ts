import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  parseGraftConfig,
  parseWhereExpression,
  type DialectKind,
  type ExportFormat,
  type GraftConfig,
  type SeedFramework,
  type TableId,
  type TargetRule,
} from '@ghost-alpha/graftdb-contracts';
import { executePull, type ExportSink, type SourceDialectAdapter } from '@ghost-alpha/graftdb-core';
import {
  DirectMysqlSink,
  DirectPostgresSink,
  DirectSqliteSink,
  FileBackedDeferredUpdateStore,
  JsonlSink,
  MysqlSourceAdapter,
  PostgresSourceAdapter,
  SeedScriptSink,
  SqlDumpSink,
  SqliteSourceAdapter,
  createSqliteTableNameResolver,
  loadGraftConfigFile,
  loadPrismaSchemaMappings,
  nodeHmacSha256,
  parseMysqlDatabaseName,
  synthesizeMysqlDdl,
  synthesizePostgresDdl,
  synthesizeSqliteDdl,
  validateMysqlTargetSafety,
  validatePostgresTargetSafety,
  validateSqliteTargetSafety,
  type PrismaModelMapping,
  type SerialColumnRef,
} from '@ghost-alpha/graftdb-adapters';
import type { IoStreams } from './inspect.js';
import { loadEnvWithDotenv } from '../env-loader.js';
import { formatGraftError } from '../format-error.js';
import { formatPullSummary } from '../format-pull.js';

function parseFormat(raw: string): ExportFormat | null {
  switch (raw) {
    case 'sql':
    case 'jsonl':
    case 'ts-seed':
    case 'direct-sqlite':
    case 'direct-postgres':
    case 'direct-mysql':
      return raw;
    case 'sqlite':
      return 'direct-sqlite';
    case 'postgres':
      return 'direct-postgres';
    case 'mysql':
      return 'direct-mysql';
    default:
      return null;
  }
}

function parseFramework(raw: string): SeedFramework | null {
  switch (raw) {
    case 'prisma':
    case 'drizzle':
    case 'generic':
      return raw;
    default:
      return null;
  }
}

function parseTargetShorthand(spec: string): TargetRule | null {
  const colonIdx = spec.indexOf(':');
  if (colonIdx === -1) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(spec)) return null;
    return { mode: 'full', table: spec };
  }
  const table = spec.slice(0, colonIdx).trim();
  const limitRaw = spec.slice(colonIdx + 1).trim();
  const limit = Number.parseInt(limitRaw, 10);
  if (!Number.isFinite(limit) || limit <= 0 || String(limit) !== limitRaw) return null;
  return { mode: 'sample', table, limit };
}

async function hashFileStreaming(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  try {
    for await (const chunk of stream) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  } finally {
    stream.destroy();
  }
}

async function computeOutputDigest(
  format: ExportFormat,
  outPath: string,
): Promise<string | undefined> {
  if (format === 'sql') {
    return hashFileStreaming(outPath);
  }
  if (format === 'jsonl' || format === 'ts-seed') {
    return hashFileStreaming(join(outPath, 'manifest.json'));
  }
  return undefined;
}

export async function runPullCommand(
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
        'target-env': { type: 'string' };
        dialect: { type: 'string' };
        schema: { type: 'string'; multiple: true };
        out: { type: 'string' };
        format: { type: 'string'; default: 'sql' };
        framework: { type: 'string'; default: 'generic' };
        'prisma-schema': { type: 'string' };
        config: { type: 'string' };
        target: { type: 'string'; multiple: true };
        where: { type: 'string' };
        truncate: { type: 'boolean'; default: false };
        'secret-env': { type: 'string'; default: 'GRAFTDB_SECRET' };
        'ephemeral-secret': { type: 'boolean'; default: false };
        'env-file': { type: 'string' };
        'no-env-file': { type: 'boolean'; default: false };
        'include-ddl': { type: 'boolean'; default: false };
        'skip-pkless': { type: 'boolean'; default: false };
        'on-conflict': { type: 'string' };
        'disable-triggers': { type: 'boolean'; default: false };
        'no-auto-pii': { type: 'boolean'; default: false };
        'allow-remote-target': { type: 'boolean'; default: false };
        progress: { type: 'boolean'; default: false };
        json: { type: 'boolean'; default: false };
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
        'target-env': { type: 'string' },
        dialect: { type: 'string' },
        schema: { type: 'string', multiple: true },
        out: { type: 'string' },
        format: { type: 'string', default: 'sql' },
        framework: { type: 'string', default: 'generic' },
        'prisma-schema': { type: 'string' },
        config: { type: 'string' },
        target: { type: 'string', multiple: true },
        where: { type: 'string' },
        truncate: { type: 'boolean', default: false },
        'secret-env': { type: 'string', default: 'GRAFTDB_SECRET' },
        'ephemeral-secret': { type: 'boolean', default: false },
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
        'include-ddl': { type: 'boolean', default: false },
        'skip-pkless': { type: 'boolean', default: false },
        'on-conflict': { type: 'string' },
        'disable-triggers': { type: 'boolean', default: false },
        'no-auto-pii': { type: 'boolean', default: false },
        'allow-remote-target': { type: 'boolean', default: false },
        progress: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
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

  const format = parseFormat(parsed.values.format);
  if (format === null) {
    io.stderr(
      `Error: invalid --format "${parsed.values.format}". Expected sql | jsonl | ts-seed | sqlite | postgres | mysql.\n`,
    );
    return 2;
  }

  const framework = parseFramework(parsed.values.framework);
  if (framework === null) {
    io.stderr(
      `Error: invalid --framework "${parsed.values.framework}". Expected prisma | drizzle | generic.\n`,
    );
    return 2;
  }

  const rawOnConflict = parsed.values['on-conflict'];
  if (rawOnConflict !== undefined && rawOnConflict !== 'error' && rawOnConflict !== 'do-nothing') {
    io.stderr(`Error: invalid --on-conflict "${rawOnConflict}". Expected error | do-nothing.\n`);
    return 2;
  }

  let dbInput = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const val = effectiveEnv[parsed.values['db-env']];
    if (val === undefined || val.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbInput = val;
  }

  let config: GraftConfig;
  if (parsed.values.config !== undefined) {
    const loaded = await loadGraftConfigFile(resolve(parsed.values.config));
    if (!loaded.ok) {
      io.stderr(formatGraftError(loaded.error));
      return 2;
    }
    config = loaded.value;
    if (dbInput === undefined) {
      dbInput = effectiveEnv[config.sourceEnv];
    }
  } else {
    const targetSpecs = parsed.values.target ?? [];
    if (targetSpecs.length === 0) {
      io.stderr(
        'Error: provide either --config <graftdb.yaml> or at least one --target <table>[:<limit>].\n',
      );
      return 2;
    }
    const targets: TargetRule[] = [];
    for (const spec of targetSpecs) {
      const target = parseTargetShorthand(spec);
      if (target === null) {
        io.stderr(
          `Error: invalid --target specification "${spec}". Expected <table> or <table>:<limit>.\n`,
        );
        return 2;
      }
      targets.push(target);
    }
    if (parsed.values.where !== undefined) {
      if (targets.length !== 1 || targets[0] === undefined) {
        io.stderr(
          'Error: --where requires exactly one --target table (use graftdb.yaml for multiple filtered targets).\n',
        );
        return 2;
      }
      const whereRes = parseWhereExpression(parsed.values.where);
      if (!whereRes.ok) {
        io.stderr(formatGraftError(whereRes.error));
        return 2;
      }
      const firstTarget = targets[0];
      targets[0] =
        firstTarget.mode === 'sample'
          ? { ...firstTarget, where: whereRes.value }
          : { mode: 'sample', table: firstTarget.table, limit: 50_000, where: whereRes.value };
    }
    const inferredDialect: DialectKind =
      parsed.values.dialect === 'postgres' ||
      (dbInput !== undefined && /^postgres(ql)?:\/\//i.test(dbInput))
        ? 'postgres'
        : parsed.values.dialect === 'mysql' ||
            (dbInput !== undefined && /^mysql2?:\/\//i.test(dbInput))
          ? 'mysql'
          : 'sqlite';
    const built = parseGraftConfig({
      version: 1,
      dialect: inferredDialect,
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: parsed.values['secret-env'],
      targets,
    });
    if (!built.ok) {
      io.stderr(formatGraftError(built.error));
      return 2;
    }
    config = built.value;
  }

  if (dbInput === undefined || dbInput.trim().length === 0) {
    io.stderr(
      `Error: source database is required (--db, --db-env, or env var "${config.sourceEnv}").\n`,
    );
    return 2;
  }

  const secretValue = effectiveEnv[config.secretEnv];
  const needsPiiSecret =
    !parsed.values['no-auto-pii'] || (config.pii !== undefined && config.pii.length > 0);
  let secretBytes: Uint8Array;
  if (secretValue !== undefined && secretValue.trim().length > 0) {
    secretBytes = Buffer.from(secretValue, 'utf8');
  } else if (parsed.values['ephemeral-secret']) {
    secretBytes = randomBytes(32);
    io.stderr(
      `Notice: using ephemeral secret; output will not be deterministic across runs. Export ${config.secretEnv} for deterministic pulls.\n`,
    );
  } else if (!needsPiiSecret) {
    secretBytes = randomBytes(32);
  } else {
    io.stderr(
      `Error: pseudonymization secret environment variable "${config.secretEnv}" is missing or empty.\n` +
        `Hint: export ${config.secretEnv}=$(openssl rand -hex 32)  (or pass --ephemeral-secret for non-deterministic local debugging).\n`,
    );
    return 2;
  }

  const sourceDialect: DialectKind =
    config.dialect === 'postgres' ||
    parsed.values.dialect === 'postgres' ||
    /^postgres(ql)?:\/\//i.test(dbInput)
      ? 'postgres'
      : config.dialect === 'mysql' ||
          parsed.values.dialect === 'mysql' ||
          /^mysql2?:\/\//i.test(dbInput)
        ? 'mysql'
        : 'sqlite';
  const isNetworkSource = sourceDialect === 'postgres' || sourceDialect === 'mysql';

  let outPath = '';
  let pgTargetUrl: string | undefined;
  let mysqlTargetUrl: string | undefined;

  if (format === 'direct-postgres') {
    const targetEnvName = parsed.values['target-env'] ?? config.targetEnv ?? 'GRAFTDB_TARGET_URL';
    pgTargetUrl = effectiveEnv[targetEnvName];
    if (pgTargetUrl === undefined || pgTargetUrl.trim().length === 0) {
      io.stderr(`Error: target PostgreSQL env var "${targetEnvName}" is missing or empty.\n`);
      return 2;
    }
    const safety = validatePostgresTargetSafety(
      dbInput,
      pgTargetUrl,
      parsed.values['allow-remote-target'],
    );
    if (!safety.ok) {
      io.stderr(formatGraftError(safety.error));
      return 2;
    }
    outPath = targetEnvName;
  } else if (format === 'direct-mysql') {
    const targetEnvName = parsed.values['target-env'] ?? config.targetEnv ?? 'GRAFTDB_TARGET_URL';
    mysqlTargetUrl = effectiveEnv[targetEnvName];
    if (mysqlTargetUrl === undefined || mysqlTargetUrl.trim().length === 0) {
      io.stderr(`Error: target MySQL env var "${targetEnvName}" is missing or empty.\n`);
      return 2;
    }
    const safety = validateMysqlTargetSafety(
      dbInput,
      mysqlTargetUrl,
      parsed.values['allow-remote-target'],
    );
    if (!safety.ok) {
      io.stderr(formatGraftError(safety.error));
      return 2;
    }
    outPath = targetEnvName;
  } else {
    const outArg = parsed.values.out;
    if (outArg === undefined || outArg.trim().length === 0) {
      io.stderr('Error: --out <output-path> is required for file/directory exports.\n');
      return 2;
    }
    outPath = resolve(outArg);
  }

  const sourcePath = isNetworkSource ? dbInput : resolve(dbInput);
  if (!isNetworkSource && !existsSync(sourcePath)) {
    io.stderr(`Error: SQLite database file not found: ${dbInput}\n`);
    return 1;
  }

  if (format === 'direct-sqlite' && !isNetworkSource) {
    const safety = validateSqliteTargetSafety(sourcePath, outPath);
    if (!safety.ok) {
      io.stderr(`Error [${safety.error.code}]: ${safety.error.message}\n`);
      return 2;
    }
  }

  const mysqlDefaultDb = sourceDialect === 'mysql' ? parseMysqlDatabaseName(sourcePath) : null;
  const schemas =
    parsed.values.schema !== undefined && parsed.values.schema.length > 0
      ? parsed.values.schema
      : config.schemas !== undefined && config.schemas.length > 0
        ? config.schemas
        : sourceDialect === 'postgres'
          ? ['public']
          : mysqlDefaultDb !== null
            ? [mysqlDefaultDb]
            : undefined;

  const sqliteSource = sourceDialect === 'sqlite' ? new SqliteSourceAdapter(sourcePath) : null;
  const pgSource =
    sourceDialect === 'postgres' ? new PostgresSourceAdapter(sourcePath, schemas) : null;
  const mysqlSource =
    sourceDialect === 'mysql' ? new MysqlSourceAdapter(sourcePath, schemas) : null;
  const source: SourceDialectAdapter =
    pgSource ?? mysqlSource ?? sqliteSource ?? new SqliteSourceAdapter(sourcePath);
  const spillStore = new FileBackedDeferredUpdateStore(10_000);

  try {
    let ddlStatements: readonly string[] | undefined;
    let sqliteTableNameResolver: ((tableId: TableId) => string) | undefined;
    if (sqliteSource !== null && (parsed.values['include-ddl'] || format === 'direct-sqlite')) {
      const ddlRes = await sqliteSource.readSourceDdl();
      if (!ddlRes.ok) {
        io.stderr(formatGraftError(ddlRes.error));
        return 1;
      }
      ddlStatements = ddlRes.value;
    }

    let serialColumns: readonly SerialColumnRef[] | undefined;
    let overridingSystemValueTables: ReadonlySet<TableId> | undefined;
    if (pgSource !== null && (format === 'sql' || format === 'direct-postgres')) {
      const serialRes = await pgSource.readSerialColumns(signal);
      if (!serialRes.ok) {
        io.stderr(formatGraftError(serialRes.error));
        return 1;
      }
      serialColumns = serialRes.value;
      const schemaRes = await pgSource.introspector.introspect(
        schemas !== undefined ? { includeSchemas: schemas } : {},
        signal,
      );
      if (schemaRes.ok) {
        const alwaysTables = new Set<TableId>();
        for (const table of schemaRes.value.tables) {
          if (table.columns.some((c) => c.isGeneratedAlwaysIdentity === true)) {
            alwaysTables.add(table.id);
          }
        }
        if (alwaysTables.size > 0) {
          overridingSystemValueTables = alwaysTables;
        }
        if (format === 'sql' && parsed.values['include-ddl']) {
          const enumRes = await pgSource.readEnumTypes(signal);
          ddlStatements = synthesizePostgresDdl(schemaRes.value, enumRes.ok ? enumRes.value : []);
          io.stderr(
            'Notice: PostgreSQL --include-ddl emits schemas, enums, tables, PKs, UNIQUEs, and FKs (extensions/triggers/RLS omitted — use pg_dump --schema-only for full fidelity).\n',
          );
        }
      }
    }

    if (mysqlSource !== null && format === 'sql' && parsed.values['include-ddl']) {
      const schemaRes = await mysqlSource.introspector.introspect(
        schemas !== undefined ? { includeSchemas: schemas } : {},
        signal,
      );
      if (schemaRes.ok) {
        ddlStatements = synthesizeMysqlDdl(schemaRes.value);
      }
    }

    if (isNetworkSource && format === 'direct-sqlite') {
      const schemaRes = await source.introspector.introspect(
        schemas !== undefined ? { includeSchemas: schemas } : {},
        signal,
      );
      if (!schemaRes.ok) {
        io.stderr(formatGraftError(schemaRes.error));
        return 1;
      }
      sqliteTableNameResolver = createSqliteTableNameResolver(schemaRes.value);
      ddlStatements = synthesizeSqliteDdl(schemaRes.value, {
        tableNameResolver: sqliteTableNameResolver,
      });
    }

    const effectiveOnConflict = rawOnConflict ?? config.onConflict;
    let sink: ExportSink;
    switch (format) {
      case 'sql':
        sink = new SqlDumpSink({
          outputPath: outPath,
          dialect: sourceDialect,
          ...(ddlStatements !== undefined ? { ddlStatements } : {}),
          ...(serialColumns !== undefined ? { serialColumns } : {}),
          ...(overridingSystemValueTables !== undefined ? { overridingSystemValueTables } : {}),
          ...(effectiveOnConflict !== undefined ? { onConflict: effectiveOnConflict } : {}),
          ...(parsed.values['disable-triggers'] ? { disableTriggers: true } : {}),
        });
        break;
      case 'jsonl':
        sink = new JsonlSink(outPath);
        break;
      case 'ts-seed': {
        let prismaMappings: readonly PrismaModelMapping[] | undefined;
        if (framework === 'prisma') {
          const singleDefault = resolve(process.cwd(), 'prisma/schema.prisma');
          const dirDefault = resolve(process.cwd(), 'prisma/schema');
          const candidatePath =
            parsed.values['prisma-schema'] !== undefined
              ? resolve(parsed.values['prisma-schema'])
              : existsSync(dirDefault)
                ? dirDefault
                : singleDefault;
          if (parsed.values['prisma-schema'] !== undefined && !existsSync(candidatePath)) {
            io.stderr(`Error: Prisma schema path not found: ${parsed.values['prisma-schema']}\n`);
            return 1;
          }
          if (existsSync(candidatePath)) {
            prismaMappings = loadPrismaSchemaMappings(candidatePath);
          }
        }
        sink = new SeedScriptSink({
          outputDir: outPath,
          framework,
          ...(prismaMappings !== undefined ? { prismaMappings } : {}),
        });
        break;
      }
      case 'direct-sqlite':
        sink = new DirectSqliteSink({
          ...(isNetworkSource ? {} : { sourcePath }),
          targetPath: outPath,
          ...(ddlStatements !== undefined ? { ddlStatements } : {}),
          ...(sqliteTableNameResolver !== undefined
            ? { tableNameResolver: sqliteTableNameResolver }
            : {}),
          ...(parsed.values.truncate ? { truncate: true } : {}),
        });
        break;
      case 'direct-postgres':
        if (pgTargetUrl === undefined) {
          io.stderr('Error: missing PostgreSQL target URL.\n');
          return 2;
        }
        sink = new DirectPostgresSink({
          sourceUrl: sourcePath,
          targetUrl: pgTargetUrl,
          allowRemoteTarget: parsed.values['allow-remote-target'],
          ...(serialColumns !== undefined ? { serialColumns } : {}),
          ...(overridingSystemValueTables !== undefined ? { overridingSystemValueTables } : {}),
          ...(parsed.values.truncate ? { truncate: true } : {}),
        });
        break;
      case 'direct-mysql':
        if (mysqlTargetUrl === undefined) {
          io.stderr('Error: missing MySQL target URL.\n');
          return 2;
        }
        sink = new DirectMysqlSink({
          sourceUrl: sourcePath,
          targetUrl: mysqlTargetUrl,
          allowRemoteTarget: parsed.values['allow-remote-target'],
          ...(parsed.values.truncate ? { truncate: true } : {}),
        });
        break;
    }

    const result = await executePull(
      {
        source,
        sink,
        hmacSha256: nodeHmacSha256,
        spillStore,
        ...(parsed.values.progress && !parsed.values.json
          ? {
              onProgress: (event) => {
                switch (event.stage) {
                  case 'introspect':
                    io.stderr(`[introspect] ${event.tableCount} tables discovered\n`);
                    break;
                  case 'plan':
                    io.stderr(
                      `[plan] ${event.tableCount} tables, ${event.deferredEdgeCount} deferred edge(s), ${event.anonymizedColumnCount} anonymized column(s)\n`,
                    );
                    break;
                  case 'closure':
                    io.stderr(
                      `[closure] ${event.table}: +${event.discoveredKeys} keys (total ${event.totalDiscovered})\n`,
                    );
                    break;
                  case 'export':
                    io.stderr(
                      `[export] ${event.table}: ${event.rowsExported}/${event.tableTotal} rows\n`,
                    );
                    break;
                  case 'deferred-updates':
                    io.stderr(
                      `[deferred-updates] applied ${event.updatesApplied} cycle update(s)\n`,
                    );
                    break;
                  case 'complete':
                    io.stderr(
                      `[complete] ${event.totalRows} rows, ${event.deferredUpdateCount} deferred update(s) in ${event.durationMs}ms\n`,
                    );
                    break;
                }
              },
            }
          : {}),
      },
      {
        config,
        format,
        secretBytes,
        ...(schemas !== undefined ? { includeSchemas: schemas } : {}),
        autoAnonymizeDetected: !parsed.values['no-auto-pii'],
        ...(parsed.values['skip-pkless'] ? { skipPkless: true } : {}),
      },
      signal,
    );

    if (!result.ok) {
      io.stderr(formatGraftError(result.error));
      return 1;
    }

    const sha256 = await computeOutputDigest(format, outPath);
    if (parsed.values.json) {
      io.stdout(`${JSON.stringify({ ...result.value, outputPath: outPath, sha256 }, null, 2)}\n`);
    } else {
      io.stdout(formatPullSummary(result.value, outPath, sha256));
    }
    return 0;
  } finally {
    await source.close();
  }
}
