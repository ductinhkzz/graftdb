import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { VerifyTargetKind } from '@ghost-alpha/graftdb-contracts';
import { verifyArtifact, type ArtifactVerifierPort } from '@ghost-alpha/graftdb-core';
import {
  JsonlArtifactVerifier,
  MysqlDbVerifier,
  PostgresDbVerifier,
  SqlDumpVerifier,
  SqliteDbVerifier,
  parseMysqlDatabaseName,
} from '@ghost-alpha/graftdb-adapters';
import { formatVerifyReport } from '../format-verify.js';
import type { IoStreams } from './inspect.js';

function parseTargetKind(raw: string): VerifyTargetKind | null {
  switch (raw) {
    case 'sqlite':
    case 'postgres':
    case 'mysql':
    case 'jsonl':
    case 'sql':
      return raw;
    default:
      return null;
  }
}

export async function runVerifyCommand(
  args: readonly string[],
  signal: AbortSignal,
  io: IoStreams,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        kind: { type: 'string' };
        target: { type: 'string' };
        'target-env': { type: 'string' };
        schema: { type: 'string'; multiple: true };
        canary: { type: 'string'; multiple: true };
        'canary-file': { type: 'string' };
        'expected-sha256': { type: 'string' };
        json: { type: 'boolean'; default: false };
      };
      strict: true;
    }>
  >;

  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        kind: { type: 'string' },
        target: { type: 'string' },
        'target-env': { type: 'string' },
        schema: { type: 'string', multiple: true },
        canary: { type: 'string', multiple: true },
        'canary-file': { type: 'string' },
        'expected-sha256': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const kindRaw = parsed.values.kind;
  if (kindRaw === undefined) {
    io.stderr('Error: --kind <sqlite|postgres|mysql|jsonl|sql> is required.\n');
    return 2;
  }
  const kind = parseTargetKind(kindRaw);
  if (kind === null) {
    io.stderr(
      `Error: invalid --kind "${kindRaw}". Expected sqlite | postgres | mysql | jsonl | sql.\n`,
    );
    return 2;
  }

  let target = parsed.values.target;
  if (parsed.values['target-env'] !== undefined) {
    const val = env[parsed.values['target-env']];
    if (val === undefined || val.trim().length === 0) {
      io.stderr(
        `Error: environment variable "${parsed.values['target-env']}" is missing or empty.\n`,
      );
      return 2;
    }
    target = val;
  }

  if (target === undefined || target.trim().length === 0) {
    io.stderr('Error: --target <path> or --target-env <ENV_VAR> is required.\n');
    return 2;
  }

  let verifier: ArtifactVerifierPort;
  if (kind === 'postgres') {
    const schemas =
      parsed.values.schema !== undefined && parsed.values.schema.length > 0
        ? parsed.values.schema
        : ['public'];
    verifier = new PostgresDbVerifier(target, schemas);
  } else if (kind === 'mysql') {
    const mysqlDefaultDb = parseMysqlDatabaseName(target);
    const schemas =
      parsed.values.schema !== undefined && parsed.values.schema.length > 0
        ? parsed.values.schema
        : mysqlDefaultDb !== null
          ? [mysqlDefaultDb]
          : undefined;
    verifier = new MysqlDbVerifier(target, schemas);
  } else {
    const resolvedPath = resolve(target);
    if (!existsSync(resolvedPath)) {
      io.stderr(`Error: target path not found: ${target}\n`);
      return 1;
    }
    if (kind === 'sqlite') {
      verifier = new SqliteDbVerifier(resolvedPath);
    } else if (kind === 'jsonl') {
      verifier = new JsonlArtifactVerifier(resolvedPath);
    } else {
      verifier = new SqlDumpVerifier(resolvedPath);
    }
  }

  const canaries: string[] = [...(parsed.values.canary ?? [])];
  if (parsed.values['canary-file'] !== undefined) {
    const canaryFilePath = resolve(parsed.values['canary-file']);
    if (!existsSync(canaryFilePath)) {
      io.stderr(`Error: canary file not found: ${parsed.values['canary-file']}\n`);
      return 1;
    }
    const fileLines = readFileSync(canaryFilePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    canaries.push(...fileLines);
  }

  const result = await verifyArtifact(
    { verifier },
    {
      targetKind: kind,
      ...(canaries.length > 0 ? { canaries } : {}),
      ...(parsed.values['expected-sha256'] !== undefined
        ? { expectedDigest: parsed.values['expected-sha256'] }
        : {}),
    },
    signal,
  );

  if (!result.ok) {
    io.stderr(`Error [${result.error.code}]: ${result.error.message}\n`);
    return 1;
  }

  if (parsed.values.json) {
    io.stdout(`${JSON.stringify(result.value, null, 2)}\n`);
  } else {
    io.stdout(formatVerifyReport(result.value));
  }

  return result.value.passed ? 0 : 1;
}
