import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  parseGraftConfig,
  type ExportFormat,
  type GraftConfig,
  type TargetRule,
} from '@graftdb/contracts';
import { executePull, type ExportSink } from '@graftdb/core';
import {
  DirectSqliteSink,
  FileBackedDeferredUpdateStore,
  JsonlSink,
  SqlDumpSink,
  SqliteSourceAdapter,
  loadGraftConfigFile,
  nodeHmacSha256,
  validateSqliteTargetSafety,
} from '@graftdb/adapters';
import type { IoStreams } from './inspect.js';
import { formatPullSummary } from '../format-pull.js';

function parseFormat(raw: string): ExportFormat | null {
  switch (raw) {
    case 'sql':
    case 'jsonl':
    case 'direct-sqlite':
      return raw;
    case 'sqlite':
      return 'direct-sqlite';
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
  if (format === 'jsonl') {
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
        out: { type: 'string' };
        format: { type: 'string'; default: 'sql' };
        config: { type: 'string' };
        target: { type: 'string'; multiple: true };
        'secret-env': { type: 'string'; default: 'GRAFTDB_SECRET' };
        'include-ddl': { type: 'boolean'; default: false };
        'no-auto-pii': { type: 'boolean'; default: false };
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
        out: { type: 'string' },
        format: { type: 'string', default: 'sql' },
        config: { type: 'string' },
        target: { type: 'string', multiple: true },
        'secret-env': { type: 'string', default: 'GRAFTDB_SECRET' },
        'include-ddl': { type: 'boolean', default: false },
        'no-auto-pii': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const dbArg = parsed.values.db;
  const outArg = parsed.values.out;
  if (dbArg === undefined || outArg === undefined) {
    io.stderr('Error: --db <sqlite-file> and --out <output-path> are required.\n');
    return 2;
  }

  const format = parseFormat(parsed.values.format);
  if (format === null) {
    io.stderr(
      `Error: invalid --format "${parsed.values.format}". Expected sql | jsonl | sqlite.\n`,
    );
    return 2;
  }

  const sourcePath = resolve(dbArg);
  const outPath = resolve(outArg);
  if (!existsSync(sourcePath)) {
    io.stderr(`Error: SQLite database file not found: ${dbArg}\n`);
    return 1;
  }

  if (format === 'direct-sqlite') {
    const safety = validateSqliteTargetSafety(sourcePath, outPath);
    if (!safety.ok) {
      io.stderr(`Error [${safety.error.code}]: ${safety.error.message}\n`);
      return 2;
    }
  }

  let config: GraftConfig;
  if (parsed.values.config !== undefined) {
    const loaded = await loadGraftConfigFile(resolve(parsed.values.config));
    if (!loaded.ok) {
      io.stderr(`Error [${loaded.error.code}]: ${loaded.error.message}\n`);
      return 2;
    }
    config = loaded.value;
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
    const built = parseGraftConfig({
      version: 1,
      dialect: 'sqlite',
      sourceEnv: 'GRAFTDB_SOURCE_URL',
      secretEnv: parsed.values['secret-env'],
      targets,
    });
    if (!built.ok) {
      io.stderr(`Error [${built.error.code}]: ${built.error.message}\n`);
      return 2;
    }
    config = built.value;
  }

  const secretValue = env[config.secretEnv];
  if (secretValue === undefined || secretValue.trim().length === 0) {
    io.stderr(
      `Error: pseudonymization secret environment variable "${config.secretEnv}" is missing or empty. Export it before running pull.\n`,
    );
    return 2;
  }

  const source = new SqliteSourceAdapter(sourcePath);
  const spillStore = new FileBackedDeferredUpdateStore(10_000);

  try {
    let ddlStatements: readonly string[] | undefined;
    if (parsed.values['include-ddl'] || format === 'direct-sqlite') {
      const ddlRes = source.readSourceDdl();
      if (!ddlRes.ok) {
        io.stderr(`Error [${ddlRes.error.code}]: ${ddlRes.error.message}\n`);
        return 1;
      }
      ddlStatements = ddlRes.value;
    }

    let sink: ExportSink;
    switch (format) {
      case 'sql':
        sink = new SqlDumpSink({
          outputPath: outPath,
          ...(ddlStatements !== undefined ? { ddlStatements } : {}),
        });
        break;
      case 'jsonl':
        sink = new JsonlSink(outPath);
        break;
      case 'direct-sqlite':
        sink = new DirectSqliteSink({
          sourcePath,
          targetPath: outPath,
          ...(ddlStatements !== undefined ? { ddlStatements } : {}),
        });
        break;
    }

    const result = await executePull(
      {
        source,
        sink,
        hmacSha256: nodeHmacSha256,
        spillStore,
      },
      {
        config,
        format,
        secretBytes: Buffer.from(secretValue, 'utf8'),
        autoAnonymizeDetected: !parsed.values['no-auto-pii'],
      },
      signal,
    );

    if (!result.ok) {
      io.stderr(`Error [${result.error.code}]: ${result.error.message}\n`);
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
