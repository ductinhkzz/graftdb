import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { OnUnbreakableCyclePolicy } from '@graftdb/contracts';
import { inspectSchema } from '@graftdb/core';
import { SqliteSchemaIntrospector } from '@graftdb/adapters';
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

export async function runInspectCommand(
  args: readonly string[],
  signal: AbortSignal,
  io: IoStreams,
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        db: { type: 'string' };
        sample: { type: 'boolean'; default: false };
        json: { type: 'boolean'; default: false };
        'sample-limit': { type: 'string' };
        'on-unbreakable-cycle': { type: 'string'; default: 'error' };
      };
      strict: true;
    }>
  >;

  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        db: { type: 'string' },
        sample: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        'sample-limit': { type: 'string' },
        'on-unbreakable-cycle': { type: 'string', default: 'error' },
      },
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${message}\n`);
    return 2;
  }

  const dbArg = parsed.values.db;
  if (dbArg === undefined || dbArg.trim().length === 0) {
    io.stderr('Error: --db <sqlite-file> is required.\n');
    return 2;
  }

  const resolvedPath = resolve(dbArg);
  if (!existsSync(resolvedPath)) {
    io.stderr(`Error: SQLite database file not found: ${dbArg}\n`);
    return 1;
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

  const introspector = new SqliteSchemaIntrospector(resolvedPath);
  try {
    const inspectOptions = {
      onUnbreakableCycle: policy,
      samplePii: parsed.values.sample,
      ...(sampleLimit !== undefined ? { sampleLimit } : {}),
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
