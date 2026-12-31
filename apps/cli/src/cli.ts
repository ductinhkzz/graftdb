#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { runInspectCommand, type IoStreams } from './commands/inspect.js';
import { runPullCommand } from './commands/pull.js';

const VERSION = '0.1.0';

const HELP_TEXT = `graftdb v${VERSION} — Local-first Visual Database Subsetter, PII Anonymizer & Seed Studio

Usage:
  graftdb inspect --db <sqlite-file> [options]
  graftdb pull --db <sqlite-file> --out <path> --format <sql|jsonl|sqlite> [options]

Inspect Options:
  --db <path>                          Path to local SQLite database (opened read-only)
  --sample                             Boost PII detection with bounded read-only samples
  --sample-limit <1..50>               Max sampled rows per table (default: 20)
  --json                               Emit machine-readable JSON report
  --on-unbreakable-cycle <policy>      error | defer-constraints | disable-fk-checks (default: error)

Pull Options:
  --db <path>                          Path to source SQLite database (opened read-only)
  --out <path>                         Output file (sql/sqlite) or directory (jsonl)
  --format <sql|jsonl|sqlite>          Export format (default: sql)
  --config <graftdb.yaml>              Declarative config file (env var references only)
  --target <table>[:<limit>]           Target table shorthand (repeatable)
  --secret-env <ENV_VAR>               Env var holding HMAC secret (default: GRAFTDB_SECRET)
  --include-ddl                        Include CREATE TABLE/INDEX statements in SQL dump
  --no-auto-pii                        Only apply explicit PII rules from config
  --json                               Emit machine-readable JSON summary

General Options:
  -h, --help                           Show this help message
  -v, --version                        Show version
`;

export async function runCli(
  argv: readonly string[],
  signal: AbortSignal,
  io: IoStreams = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '-h' || command === '--help') {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (command === '-v' || command === '--version') {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (command === 'inspect') {
    return runInspectCommand(rest, signal, io);
  }
  if (command === 'pull') {
    return runPullCommand(rest, signal, io, env);
  }

  io.stderr(`Unknown command: ${command}\n\n${HELP_TEXT}`);
  return 2;
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const controller = new AbortController();
  const handleSignal = (): void => {
    controller.abort();
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  const exitCode = await runCli(process.argv.slice(2), controller.signal);
  process.removeListener('SIGINT', handleSignal);
  process.removeListener('SIGTERM', handleSignal);
  process.exitCode = exitCode;
}
