import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { DialectKind, OnUnbreakableCyclePolicy } from '@ghost-alpha/graftdb-contracts';
import { inspectSchema, type SchemaIntrospector } from '@ghost-alpha/graftdb-core';
import {
  MysqlSchemaIntrospector,
  PostgresSchemaIntrospector,
  SqliteSchemaIntrospector,
  parseMysqlDatabaseName,
} from '@ghost-alpha/graftdb-adapters';
import { loadEnvWithDotenv } from '../env-loader.js';
import { formatInspectReport } from '../format-inspect.js';

export interface IoStreams {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

function parseCyclePolicy(value: string): OnUnbreakableCyclePolicy | null {
  switch (value) {
    case 'error':
    case 'defer-constraints':
    case 'disable-fk-checks':
      return value;
    default:
      return null;
  }
}

function parseDialect(raw: string | undefined, dbTarget: string): DialectKind | null {
  if (raw === 'sqlite' || raw === 'postgres' || raw === 'mysql') return raw;
  if (raw === undefined) {
    if (/^postgres(ql)?:\/\//i.test(dbTarget)) return 'postgres';
    if (/^mysql2?:\/\//i.test(dbTarget)) return 'mysql';
    return 'sqlite';
  }
  return null;
}

export async function runInspectCommand(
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
        sample: { type: 'boolean'; default: false };
        json: { type: 'boolean'; default: false };
        'sample-limit': { type: 'string' };
        'on-unbreakable-cycle': { type: 'string'; default: 'error' };
        'env-file': { type: 'string' };
        'no-env-file': { type: 'boolean'; default: false };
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
        sample: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'sample-limit': { type: 'string' },
        'on-unbreakable-cycle': { type: 'string', default: 'error' },
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${message}\n`);
    return 2;
  }

  const effectiveEnv = loadEnvWithDotenv(env, {
    ...(parsed.values['env-file'] !== undefined ? { envFile: parsed.values['env-file'] } : {}),
    noEnvFile: parsed.values['no-env-file'],
  });

  let dbTarget = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const envVal = effectiveEnv[parsed.values['db-env']];
    if (envVal === undefined || envVal.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbTarget = envVal;
  }

  if (dbTarget === undefined || dbTarget.trim().length === 0) {
    io.stderr(
      'Error: --db <sqlite-file|postgres-url|mysql-url> or --db-env <ENV_VAR> is required.\n',
    );
    return 2;
  }

  const dialect = parseDialect(parsed.values.dialect, dbTarget);
  if (dialect === null) {
    io.stderr(
      `Error: invalid --dialect "${parsed.values.dialect}". Expected sqlite | postgres | mysql.\n`,
    );
    return 2;
  }

  const policyRaw = parsed.values['on-unbreakable-cycle'];
  const policy = parseCyclePolicy(policyRaw);
  if (policy === null) {
    io.stderr(
      `Error: invalid --on-unbreakable-cycle value "${policyRaw}". Expected error | defer-constraints | disable-fk-checks.\n`,
    );
    return 2;
  }

  let sampleLimit: number | undefined;
  const sampleLimitRaw = parsed.values['sample-limit'];
  if (sampleLimitRaw !== undefined) {
    const num = Number.parseInt(sampleLimitRaw, 10);
    if (!Number.isFinite(num) || num < 1 || num > 50 || String(num) !== sampleLimitRaw.trim()) {
      io.stderr('Error: --sample-limit must be an integer between 1 and 50.\n');
      return 2;
    }
    sampleLimit = num;
  }

  let introspector: SchemaIntrospector;
  if (dialect === 'postgres') {
    introspector = new PostgresSchemaIntrospector(dbTarget);
  } else if (dialect === 'mysql') {
    introspector = new MysqlSchemaIntrospector(dbTarget);
  } else {
    const resolvedPath = resolve(dbTarget);
    if (!existsSync(resolvedPath)) {
      io.stderr(`Error: SQLite database file not found: ${dbTarget}\n`);
      return 1;
    }
    introspector = new SqliteSchemaIntrospector(resolvedPath);
  }

  try {
    const mysqlDefaultDb = dialect === 'mysql' ? parseMysqlDatabaseName(dbTarget) : null;
    const schemas =
      parsed.values.schema !== undefined && parsed.values.schema.length > 0
        ? parsed.values.schema
        : mysqlDefaultDb !== null
          ? [mysqlDefaultDb]
          : undefined;
    const inspectOptions = {
      onUnbreakableCycle: policy,
      samplePii: parsed.values.sample,
      ...(sampleLimit !== undefined ? { sampleLimit } : {}),
      ...(schemas !== undefined && schemas.length > 0 ? { includeSchemas: schemas } : {}),
    };
    const result = await inspectSchema({ introspector }, inspectOptions, signal);
    if (!result.ok) {
      io.stderr(`Error [${result.error.code}]: ${result.error.message}\n`);
      return 1;
    }

    if (parsed.values.json) {
      io.stdout(`${JSON.stringify(result.value, null, 2)}\n`);
    } else {
      io.stdout(formatInspectReport(result.value));
    }
    return 0;
  } finally {
    await introspector.close();
  }
}
