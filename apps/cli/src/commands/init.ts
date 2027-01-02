import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  parseGraftConfig,
  type DialectKind,
  type PiiCategory,
  type PiiRule,
  type TableId,
  type TargetRule,
  type VirtualForeignKeyInput,
} from '@ghost-alpha/graftdb-contracts';
import { inspectSchema, type SchemaIntrospector } from '@ghost-alpha/graftdb-core';
import {
  MysqlSchemaIntrospector,
  PostgresSchemaIntrospector,
  SqliteSchemaIntrospector,
  loadStaticSchemaFile,
  parseMysqlDatabaseName,
  saveGraftConfigFile,
} from '@ghost-alpha/graftdb-adapters';
import type { IoStreams } from './inspect.js';
import { loadEnvWithDotenv } from '../env-loader.js';

const PII_CATEGORY_TRANSFORMER: Readonly<Record<PiiCategory, PiiRule['transformer']>> = {
  email: 'email',
  phone: 'phone',
  full_name: 'full_name',
  first_name: 'first_name',
  last_name: 'last_name',
  street_address: 'street_address',
  city: 'city',
  postal_code: 'postal_code',
  ip_address: 'ip_address',
  credit_card: 'credit_card',
  ssn_tax_id: 'redact',
  date_of_birth: 'date_shift',
  secret_token: 'redact',
};

function parseDialect(raw: string | undefined, dbTarget: string): DialectKind | null {
  if (raw === 'sqlite' || raw === 'postgres' || raw === 'mysql') return raw;
  if (raw === undefined) {
    if (/^postgres(ql)?:\/\//i.test(dbTarget)) return 'postgres';
    if (/^mysql2?:\/\//i.test(dbTarget)) return 'mysql';
    return 'sqlite';
  }
  return null;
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

function parsePositiveInt(raw: string, min: number, max: number): number | null {
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num) || num < min || num > max || String(num) !== raw.trim()) {
    return null;
  }
  return num;
}

export async function runInitCommand(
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
        'schema-file': { type: 'string' };
        dialect: { type: 'string' };
        schema: { type: 'string'; multiple: true };
        out: { type: 'string'; default: 'graftdb.yaml' };
        'source-env': { type: 'string'; default: 'GRAFTDB_SOURCE_URL' };
        'secret-env': { type: 'string'; default: 'GRAFTDB_SECRET' };
        target: { type: 'string'; multiple: true };
        'target-limit': { type: 'string'; default: '100' };
        sample: { type: 'boolean'; default: false };
        'sample-limit': { type: 'string' };
        preset: { type: 'string' };
        'env-file': { type: 'string' };
        'no-env-file': { type: 'boolean'; default: false };
        force: { type: 'boolean'; default: false };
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
        'schema-file': { type: 'string' },
        dialect: { type: 'string' },
        schema: { type: 'string', multiple: true },
        out: { type: 'string', default: 'graftdb.yaml' },
        'source-env': { type: 'string', default: 'GRAFTDB_SOURCE_URL' },
        'secret-env': { type: 'string', default: 'GRAFTDB_SECRET' },
        target: { type: 'string', multiple: true },
        'target-limit': { type: 'string', default: '100' },
        sample: { type: 'boolean', default: false },
        'sample-limit': { type: 'string' },
        preset: { type: 'string' },
        'env-file': { type: 'string' },
        'no-env-file': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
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

  const schemaFileArg = parsed.values['schema-file'];
  let dbTarget = parsed.values.db;
  if (parsed.values['db-env'] !== undefined) {
    const envVal = effectiveEnv[parsed.values['db-env']];
    if (envVal === undefined || envVal.trim().length === 0) {
      io.stderr(`Error: environment variable "${parsed.values['db-env']}" is missing or empty.\n`);
      return 2;
    }
    dbTarget = envVal;
  }
  if (schemaFileArg === undefined && (dbTarget === undefined || dbTarget.trim().length === 0)) {
    const fallback = effectiveEnv['GRAFTDB_SOURCE_URL'] ?? effectiveEnv['DATABASE_URL'];
    if (fallback !== undefined && fallback.trim().length > 0) {
      dbTarget = fallback;
    }
  }

  if (schemaFileArg === undefined && (dbTarget === undefined || dbTarget.trim().length === 0)) {
    io.stderr(
      'Error: provide --db <path|url>, --db-env <ENV_VAR>, --schema-file <prisma|sql>, or set GRAFTDB_SOURCE_URL / DATABASE_URL in .env.\n',
    );
    return 2;
  }

  const dialect =
    schemaFileArg !== undefined
      ? parsed.values.dialect === 'sqlite' ||
        parsed.values.dialect === 'postgres' ||
        parsed.values.dialect === 'mysql'
        ? parsed.values.dialect
        : parsed.values.dialect === undefined
          ? 'postgres'
          : null
      : parseDialect(parsed.values.dialect, dbTarget ?? '');
  if (dialect === null) {
    io.stderr(
      `Error: invalid --dialect "${parsed.values.dialect}". Expected sqlite | postgres | mysql.\n`,
    );
    return 2;
  }

  const targetLimit = parsePositiveInt(parsed.values['target-limit'], 1, 500_000);
  if (targetLimit === null) {
    io.stderr('Error: --target-limit must be an integer between 1 and 500000.\n');
    return 2;
  }

  let sampleLimit: number | undefined;
  if (parsed.values['sample-limit'] !== undefined) {
    const num = parsePositiveInt(parsed.values['sample-limit'], 1, 50);
    if (num === null) {
      io.stderr('Error: --sample-limit must be an integer between 1 and 50.\n');
      return 2;
    }
    sampleLimit = num;
  }

  const outPath = resolve(parsed.values.out);
  if (existsSync(outPath) && !parsed.values.force) {
    io.stderr(
      `Error: output file already exists: ${parsed.values.out}. Pass --force to overwrite.\n`,
    );
    return 2;
  }

  const explicitTargets: TargetRule[] = [];
  for (const spec of parsed.values.target ?? []) {
    const target = parseTargetShorthand(spec);
    if (target === null) {
      io.stderr(
        `Error: invalid --target specification "${spec}". Expected <table> or <table>:<limit>.\n`,
      );
      return 2;
    }
    explicitTargets.push(target);
  }

  const preset = parsed.values.preset;
  if (preset !== undefined && preset !== 'supabase') {
    io.stderr(`Error: unknown --preset "${preset}". Supported presets: supabase.\n`);
    return 2;
  }

  let introspector: SchemaIntrospector;
  let resolvedDialect: DialectKind = dialect;
  if (schemaFileArg !== undefined) {
    const staticRes = loadStaticSchemaFile(
      schemaFileArg,
      parsed.values.dialect !== undefined ? { dialect } : {},
    );
    if (!staticRes.ok) {
      io.stderr(`Error [${staticRes.error.code}]: ${staticRes.error.message}\n`);
      return 1;
    }
    resolvedDialect = staticRes.value.dialect;
    introspector = {
      capabilities: staticRes.value.capabilities,
      introspect: () => Promise.resolve(staticRes),
      sampleColumnValues: () => Promise.resolve({ ok: true, value: new Map() }),
      close: () => Promise.resolve(),
    };
  } else if (dialect === 'postgres') {
    introspector = new PostgresSchemaIntrospector(dbTarget ?? '');
  } else if (dialect === 'mysql') {
    introspector = new MysqlSchemaIntrospector(dbTarget ?? '');
  } else {
    const resolvedDb = resolve(dbTarget ?? '');
    if (!existsSync(resolvedDb)) {
      io.stderr(`Error: SQLite database file not found: ${dbTarget ?? ''}\n`);
      return 1;
    }
    introspector = new SqliteSchemaIntrospector(resolvedDb);
  }

  try {
    const mysqlDefaultDb =
      schemaFileArg === undefined && resolvedDialect === 'mysql'
        ? parseMysqlDatabaseName(dbTarget ?? '')
        : null;
    const schemas =
      parsed.values.schema !== undefined && parsed.values.schema.length > 0
        ? parsed.values.schema
        : preset === 'supabase'
          ? ['public', 'auth']
          : mysqlDefaultDb !== null
            ? [mysqlDefaultDb]
            : undefined;

    const introspectOptions =
      schemas !== undefined && schemas.length > 0 ? { includeSchemas: schemas } : {};
    const rawRes = await introspector.introspect(introspectOptions, signal);
    if (!rawRes.ok) {
      io.stderr(`Error [${rawRes.error.code}]: ${rawRes.error.message}\n`);
      return 1;
    }

    // Reuse the single introspected schema inside inspectSchema without querying the DB twice.
    const cachedIntrospector: SchemaIntrospector = {
      capabilities: introspector.capabilities,
      introspect: () => Promise.resolve(rawRes),
      sampleColumnValues: (table, columns, limit, sig) =>
        introspector.sampleColumnValues(table, columns, limit, sig),
      close: () => introspector.close(),
    };

    const inspectRes = await inspectSchema(
      { introspector: cachedIntrospector },
      {
        onUnbreakableCycle: 'error',
        samplePii: parsed.values.sample,
        ...(sampleLimit !== undefined ? { sampleLimit } : {}),
        ...introspectOptions,
      },
      signal,
    );
    if (!inspectRes.ok) {
      io.stderr(`Error [${inspectRes.error.code}]: ${inspectRes.error.message}\n`);
      return 1;
    }

    const report = inspectRes.value;
    const warnings: string[] = [...report.plan.warnings];

    const missingPkTables: TableId[] = rawRes.value.tables
      .filter((t) => t.primaryKey.length === 0)
      .map((t) => t.id);
    const missingPkSet = new Set<TableId>(missingPkTables);
    const eligibleTables = report.plan.insertionOrder.filter((id) => !missingPkSet.has(id));
    if (missingPkTables.length > 0) {
      warnings.push(
        `Skipped ${missingPkTables.length} table(s) without primary key: ${missingPkTables.join(', ')}`,
      );
    }

    const starterTargets: TargetRule[] =
      explicitTargets.length > 0
        ? explicitTargets
        : eligibleTables.slice(0, 5).map((table) => ({
            mode: 'sample' as const,
            table,
            limit: targetLimit,
          }));

    if (starterTargets.length === 0) {
      io.stderr('Error: no eligible tables with primary keys found to generate targets.\n');
      return 1;
    }

    const piiRules: PiiRule[] = report.piiFindings.map((finding) => ({
      table: finding.table,
      column: finding.column,
      transformer: PII_CATEGORY_TRANSFORMER[finding.category],
    }));

    const virtualForeignKeys: VirtualForeignKeyInput[] = [];
    if (preset === 'supabase') {
      const tableMap = new Map(rawRes.value.tables.map((t) => [t.id, t]));
      const profiles = tableMap.get('public.profiles' as TableId);
      const authUsers = tableMap.get('auth.users' as TableId);
      const hasCol = (tbl: typeof profiles, name: string): boolean =>
        tbl?.columns.some((c) => c.name === name) ?? false;

      if (
        profiles !== undefined &&
        authUsers !== undefined &&
        hasCol(profiles, 'id') &&
        hasCol(authUsers, 'id')
      ) {
        const alreadyLinked = profiles.foreignKeys.some((fk) => fk.toTable === authUsers.id);
        if (!alreadyLinked) {
          virtualForeignKeys.push({
            id: 'supabase_profiles_auth_users',
            fromTable: 'public.profiles',
            fromColumns: ['id'],
            toTable: 'auth.users',
            toColumns: ['id'],
            nullable: false,
          });
        }
      }

      const upsertPiiRule = (nextRule: PiiRule): void => {
        const idx = piiRules.findIndex(
          (r) => r.table === nextRule.table && r.column === nextRule.column,
        );
        if (idx >= 0) {
          piiRules[idx] = nextRule;
        } else {
          piiRules.push(nextRule);
        }
      };

      if (hasCol(authUsers, 'raw_user_meta_data')) {
        upsertPiiRule({
          table: 'auth.users',
          column: 'raw_user_meta_data',
          transformer: 'json_mask',
          jsonPaths: [
            { path: '$..email', transformer: 'email' },
            { path: '$..phone', transformer: 'phone' },
            { path: '$..full_name', transformer: 'full_name' },
            { path: '$..name', transformer: 'full_name' },
          ],
        });
      }
      if (hasCol(authUsers, 'encrypted_password')) {
        upsertPiiRule({
          table: 'auth.users',
          column: 'encrypted_password',
          transformer: 'constant',
          value: '$2a$10$graftdbdevonlypasswordhash000000000000000000000000000',
        });
      }
      const authIdentities = tableMap.get('auth.identities' as TableId);
      if (hasCol(authIdentities, 'identity_data')) {
        upsertPiiRule({
          table: 'auth.identities',
          column: 'identity_data',
          transformer: 'json_mask',
          jsonPaths: [
            { path: '$..email', transformer: 'email' },
            { path: '$..phone', transformer: 'phone' },
            { path: '$..name', transformer: 'full_name' },
          ],
        });
      }
    }

    const hasDeferredCycle = report.plan.resolvedSccs.some(
      (s) => s.strategy === 'defer-constraints',
    );
    const configRes = parseGraftConfig({
      version: 1,
      dialect: resolvedDialect,
      ...(schemas !== undefined && schemas.length > 0 ? { schemas } : {}),
      sourceEnv: parsed.values['source-env'],
      secretEnv: parsed.values['secret-env'],
      onUnbreakableCycle: hasDeferredCycle ? 'defer-constraints' : 'error',
      ...(preset === 'supabase' ? { onConflict: 'do-nothing' as const } : {}),
      targets: starterTargets,
      ...(virtualForeignKeys.length > 0 ? { virtualForeignKeys } : {}),
      ...(piiRules.length > 0 ? { pii: piiRules } : {}),
    });
    if (!configRes.ok) {
      const details = configRes.error.issues.map((i) => `${i.path}: ${i.message}`).join('; ');
      io.stderr(`Error [${configRes.error.code}]: ${configRes.error.message} (${details})\n`);
      return 2;
    }

    const saveRes = await saveGraftConfigFile(outPath, configRes.value);
    if (!saveRes.ok) {
      io.stderr(`Error [${saveRes.error.code}]: ${saveRes.error.message}\n`);
      return 1;
    }

    if (preset === undefined && existsSync(resolve(process.cwd(), 'supabase/config.toml'))) {
      warnings.push(
        'Detected supabase/config.toml — pass --preset supabase for auth/profiles rules and trigger-safe onConflict: do-nothing seeds.',
      );
    }

    if (parsed.values.json) {
      io.stdout(
        `${JSON.stringify(
          {
            outputPath: outPath,
            dialect: resolvedDialect,
            targetCount: starterTargets.length,
            piiRuleCount: piiRules.length,
            sourceEnv: configRes.value.sourceEnv,
            secretEnv: configRes.value.secretEnv,
            warnings,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout(
        [
          `Generated ${outPath} (${resolvedDialect})`,
          `  Targets:   ${starterTargets.length} (${starterTargets.map((t) => (t.mode === 'sample' ? `${t.table}:${t.limit}` : t.table)).join(', ')})`,
          `  PII rules: ${piiRules.length}`,
          `  Secrets:   env vars only (${configRes.value.sourceEnv}, ${configRes.value.secretEnv})`,
          ...(warnings.length > 0 ? warnings.map((w) => `  Warning:   ${w}`) : []),
          '',
          `Next: export ${configRes.value.sourceEnv}=... ${configRes.value.secretEnv}=...`,
          `      graftdb pull --config ${parsed.values.out} --out ./subset.sql`,
          '',
        ].join('\n'),
      );
    }
    return 0;
  } finally {
    await introspector.close();
  }
}
