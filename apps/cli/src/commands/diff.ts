import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { DialectKind, PiiConfidence } from '@ghost-alpha/graftdb-contracts';
import {
  classifySchemaPii,
  diffSchemaAgainstConfig,
  refinePiiWithSamples,
  type SchemaIntrospector,
} from '@ghost-alpha/graftdb-core';
import {
  MysqlSchemaIntrospector,
  PostgresSchemaIntrospector,
  SqliteSchemaIntrospector,
  loadGraftConfigFile,
  loadStaticSchemaFile,
  parseMysqlDatabaseName,
} from '@ghost-alpha/graftdb-adapters';
import { loadEnvWithDotenv } from '../env-loader.js';
import { formatDiffMarkdown, formatDiffReport } from '../format-diff.js';
import { formatGraftError } from '../format-error.js';
import type { IoStreams } from './inspect.js';

function parseDialect(raw: string | undefined, dbTarget: string): DialectKind | null {
  if (raw === 'sqlite' || raw === 'postgres' || raw === 'mysql') return raw;
  if (raw === undefined) {
    if (/^postgres(ql)?:\/\//i.test(dbTarget)) return 'postgres';
    if (/^mysql2?:\/\//i.test(dbTarget)) return 'mysql';
    return 'sqlite';
  }
  return null;
}

function parseMinConfidence(raw: string): PiiConfidence | null {
  if (raw === 'high' || raw === 'medium' || raw === 'low') return raw;
  return null;
}

export async function runDiffCommand(
  args: readonly string[],
  signal: AbortSignal,
  io: IoStreams,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        config: { type: 'string' };
        'schema-file': { type: 'string' };
        db: { type: 'string' };
        'db-env': { type: 'string' };
        dialect: { type: 'string' };
        schema: { type: 'string'; multiple: true };
        sample: { type: 'boolean'; default: false };
        'sample-limit': { type: 'string' };
        'min-confidence': { type: 'string'; default: 'medium' };
        'allow-stale': { type: 'boolean'; default: false };
        format: { type: 'string'; default: 'text' };
        'env-file': { type: 'string' };
        'no-env-file': { type: 'boolean'; default: false };
        json: { type: 'boolean'; default: false };
      };
      strict: true;
    }>
  >;

  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        config: { type: 'string' },
        'schema-file': { type: 'string' },
        db: { type: 'string' },
        'db-env': { type: 'string' },
        dialect: { type: 'string' },
        schema: { type: 'string', multiple: true },
        sample: { type: 'boolean', default: false },
        'sample-limit': { type: 'string' },
        'min-confidence': { type: 'string', default: 'medium' },
        'allow-stale': { type: 'boolean', default: false },
        format: { type: 'string', default: 'text' },
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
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

  const minConfidence = parseMinConfidence(parsed.values['min-confidence']);
  if (minConfidence === null) {
    io.stderr(
      `Error: invalid --min-confidence "${parsed.values['min-confidence']}". Expected high | medium | low.\n`,
    );
    return 2;
  }

  const outputFormat = parsed.values.json ? 'json' : parsed.values.format;
  if (outputFormat !== 'text' && outputFormat !== 'markdown' && outputFormat !== 'json') {
    io.stderr(
      `Error: invalid --format "${parsed.values.format}". Expected text | markdown | json.\n`,
    );
    return 2;
  }

  const defaultConfigPath = resolve(process.cwd(), 'graftdb.yaml');
  const configPath =
    parsed.values.config !== undefined
      ? resolve(parsed.values.config)
      : existsSync(defaultConfigPath)
        ? defaultConfigPath
        : undefined;

  if (configPath === undefined) {
    io.stderr('Error: --config <graftdb.yaml> is required (or place graftdb.yaml in cwd).\n');
    return 2;
  }

  const loaded = await loadGraftConfigFile(configPath);
  if (!loaded.ok) {
    io.stderr(formatGraftError(loaded.error));
    return 2;
  }
  const config = loaded.value;

  const schemaFileArg = parsed.values['schema-file'];
  if (schemaFileArg !== undefined) {
    const rawDialect = parsed.values.dialect;
    if (
      rawDialect !== undefined &&
      rawDialect !== 'sqlite' &&
      rawDialect !== 'postgres' &&
      rawDialect !== 'mysql'
    ) {
      io.stderr(`Error: invalid --dialect "${rawDialect}". Expected sqlite | postgres | mysql.\n`);
      return 2;
    }
    const staticRes = loadStaticSchemaFile(schemaFileArg, {
      dialect: rawDialect ?? config.dialect,
    });
    if (!staticRes.ok) {
      io.stderr(formatGraftError(staticRes.error));
      return 1;
    }
    const detectedPii = classifySchemaPii(staticRes.value);
    const report = diffSchemaAgainstConfig(staticRes.value, config, {
      minConfidence,
      allowStale: parsed.values['allow-stale'],
      detectedPii,
    });
    if (outputFormat === 'json') {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else if (outputFormat === 'markdown') {
      io.stdout(formatDiffMarkdown(report));
    } else {
      io.stdout(formatDiffReport(report));
    }
    return report.passed ? 0 : 1;
  }

  let dbTarget = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const val = effectiveEnv[parsed.values['db-env']];
    if (val === undefined || val.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbTarget = val;
  }
  if (dbTarget === undefined) {
    dbTarget = effectiveEnv[config.sourceEnv];
  }
  if (dbTarget === undefined || dbTarget.trim().length === 0) {
    io.stderr(
      `Error: provide --db <path|url>, --db-env <ENV_VAR>, or set ${config.sourceEnv} in your environment.\n`,
    );
    return 2;
  }

  const dialect = parseDialect(parsed.values.dialect ?? config.dialect, dbTarget);
  if (dialect === null) {
    io.stderr(
      `Error: invalid --dialect "${parsed.values.dialect}". Expected sqlite | postgres | mysql.\n`,
    );
    return 2;
  }

  const resolvedDbPath = dialect === 'sqlite' ? resolve(dbTarget) : dbTarget;
  if (dialect === 'sqlite' && !existsSync(resolvedDbPath)) {
    io.stderr(`Error: SQLite database not found: ${resolvedDbPath}\n`);
    return 1;
  }

  const rawSchemas = parsed.values.schema ?? config.schemas;
  const schemas =
    rawSchemas !== undefined && rawSchemas.length > 0
      ? rawSchemas
      : dialect === 'mysql'
        ? (() => {
            const dbName = parseMysqlDatabaseName(resolvedDbPath);
            return dbName !== null ? [dbName] : undefined;
          })()
        : undefined;

  let sampleLimit = 20;
  if (parsed.values['sample-limit'] !== undefined) {
    const num = Number.parseInt(parsed.values['sample-limit'], 10);
    if (!Number.isFinite(num) || num < 1 || num > 50) {
      io.stderr('Error: --sample-limit must be an integer between 1 and 50.\n');
      return 2;
    }
    sampleLimit = num;
  }

  const introspector: SchemaIntrospector =
    dialect === 'postgres'
      ? new PostgresSchemaIntrospector(resolvedDbPath, schemas ?? ['public'])
      : dialect === 'mysql'
        ? new MysqlSchemaIntrospector(resolvedDbPath, schemas)
        : new SqliteSchemaIntrospector(resolvedDbPath);

  try {
    const schemaRes = await introspector.introspect(
      schemas !== undefined ? { includeSchemas: schemas } : {},
      signal,
    );
    if (!schemaRes.ok) {
      io.stderr(formatGraftError(schemaRes.error));
      return 1;
    }

    let detectedPii = classifySchemaPii(schemaRes.value);
    if (parsed.values.sample && introspector.sampleColumnValues !== undefined) {
      const sampleFn = introspector.sampleColumnValues.bind(introspector);
      await schemaRes.value.tables.reduce<Promise<void>>(
        (chain, table) =>
          chain.then(async () => {
            const candidateCols = table.columns
              .filter(
                (c) =>
                  c.normalizedType === 'string' ||
                  c.normalizedType === 'json' ||
                  c.normalizedType === 'unknown',
              )
              .map((c) => c.name);
            if (candidateCols.length === 0) return;
            const res = await sampleFn(table.id, candidateCols, sampleLimit, signal);
            if (!res.ok) return;
            detectedPii = refinePiiWithSamples(detectedPii, table.id, res.value);
          }),
        Promise.resolve(),
      );
    }

    const report = diffSchemaAgainstConfig(schemaRes.value, config, {
      minConfidence,
      allowStale: parsed.values['allow-stale'],
      detectedPii,
    });

    if (outputFormat === 'json') {
      io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    } else if (outputFormat === 'markdown') {
      io.stdout(formatDiffMarkdown(report));
    } else {
      io.stdout(formatDiffReport(report));
    }
    return report.passed ? 0 : 1;
  } finally {
    await introspector.close();
  }
}
