import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { executePull, verifyArtifact } from '@ghost-alpha/graftdb-core';
import {
  FileBackedDeferredUpdateStore,
  SqlDumpSink,
  SqlDumpVerifier,
  SqliteSourceAdapter,
  nodeHmacSha256,
} from '@ghost-alpha/graftdb-adapters';
import { createDemoDatabase } from '../demo-db.js';
import { formatGraftError } from '../format-error.js';
import { formatPullSummary } from '../format-pull.js';
import { formatVerifyReport } from '../format-verify.js';
import type { IoStreams } from './inspect.js';
import { runStudioCommand } from './studio.js';

/**
 * Zero-clone, zero-config interactive demo command.
 * Runs a complete offline cyclic-FK pull + anonymization + verify cycle against a synthetic SaaS DB,
 * or launches GraftDB Studio with `--studio`.
 */
export async function runDemoCommand(
  args: readonly string[],
  signal: AbortSignal,
  io: IoStreams,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        studio: { type: 'boolean'; default: false };
        'no-open': { type: 'boolean'; default: false };
        port: { type: 'string' };
        json: { type: 'boolean'; default: false };
      };
      strict: true;
    }>
  >;

  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        studio: { type: 'boolean', default: false },
        'no-open': { type: 'boolean', default: false },
        port: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      strict: true,
    });
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (parsed.values.studio) {
    const studioArgs = ['--demo'];
    if (parsed.values['no-open']) studioArgs.push('--no-open');
    if (parsed.values.port !== undefined) studioArgs.push('--port', parsed.values.port);
    return runStudioCommand(studioArgs, signal, io, env);
  }

  const demo = await createDemoDatabase();
  const outDir = mkdtempSync(join(tmpdir(), 'graftdb-demo-out-'));
  const outPath = join(outDir, 'demo-seed.sql');
  const source = new SqliteSourceAdapter(demo.dbPath);
  const spillStore = new FileBackedDeferredUpdateStore(10_000);

  try {
    const ddlRes = await source.readSourceDdl();
    if (!ddlRes.ok) {
      io.stderr(formatGraftError(ddlRes.error));
      return 1;
    }

    const sink = new SqlDumpSink({
      outputPath: outPath,
      dialect: 'sqlite',
      ddlStatements: ddlRes.value,
    });
    const secretBytes = Buffer.from('graftdb-offline-demo-deterministic-key', 'utf8');
    const pullRes = await executePull(
      { source, sink, hmacSha256: nodeHmacSha256, spillStore },
      { config: demo.config, format: 'sql', secretBytes },
      signal,
    );
    if (!pullRes.ok) {
      io.stderr(formatGraftError(pullRes.error));
      return 1;
    }

    const verifier = new SqlDumpVerifier(outPath);
    const verifyRes = await verifyArtifact(
      { verifier },
      {
        targetKind: 'sql',
        canaries: ['alice.demo@northwind.example', 'bob.demo@northwind.example'],
      },
      signal,
    );
    if (!verifyRes.ok) {
      io.stderr(formatGraftError(verifyRes.error));
      return 1;
    }

    if (parsed.values.json) {
      io.stdout(`${JSON.stringify({ pull: pullRes.value, verify: verifyRes.value }, null, 2)}\n`);
    } else {
      io.stdout(
        'GraftDB Offline Demo (synthetic SaaS SQLite DB with cyclic organizations <-> users)\n',
      );
      io.stdout('────────────────────────────────────────────────────────────────────────────\n');
      io.stdout(formatPullSummary(pullRes.value, outPath, verifyRes.value.digest));
      io.stdout('\n');
      io.stdout(formatVerifyReport(verifyRes.value));
      io.stdout('\nTry visual Studio: npx @ghost-alpha/graftdb studio --demo\n');
    }

    return verifyRes.value.passed ? 0 : 1;
  } finally {
    await source.close();
    rmSync(outDir, { recursive: true, force: true });
    demo.cleanup();
  }
}
