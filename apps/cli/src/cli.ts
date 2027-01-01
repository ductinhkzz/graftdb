#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runDemoCommand } from './commands/demo.js';
import { runDiffCommand } from './commands/diff.js';
import { runInitCommand } from './commands/init.js';
import { runInspectCommand, type IoStreams } from './commands/inspect.js';
import { runMcpCommand } from './commands/mcp.js';
import { runPullCommand } from './commands/pull.js';
import { runStudioCommand } from './commands/studio.js';
import { runVerifyCommand } from './commands/verify.js';

function readCliVersion(): string {
  const pkgUrl = new URL('../package.json', import.meta.url);
  const parsed: unknown = JSON.parse(readFileSync(pkgUrl, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    typeof parsed.version !== 'string' ||
    parsed.version.length === 0
  ) {
    throw new Error(`Invalid or missing version field in ${pkgUrl.href}`);
  }
  return parsed.version;
}

const VERSION = readCliVersion();

const HELP_TEXT = `graftdb v${VERSION} — Local-first Visual Database Subsetter, PII Anonymizer & Seed Studio

Usage:
  graftdb demo    [--studio] [--no-open] [--port <port>] [--json]
  graftdb init    (--db <path|url> | --db-env <ENV_VAR>) [options]
  graftdb inspect (--db <path|url> | --db-env <ENV_VAR>) [options]
  graftdb diff    --config <graftdb.yaml> (--db <path|url> | --db-env <ENV_VAR>) [options]
  graftdb pull    (--db <path|url> | --db-env <ENV_VAR>) [options]
  graftdb verify  --kind <sqlite|postgres|mysql|jsonl|sql> (--target <path> | --target-env <ENV_VAR>) [options]
  graftdb studio  [--db <path|url> | --db-env <ENV_VAR> | --demo] [options]
  graftdb mcp     [--config <graftdb.yaml> | --db <path|url> | --demo] [options]

Demo Options:
  --studio                             Launch interactive GraftDB Studio on built-in synthetic SaaS DB
  --no-open                            Do not auto-open the system browser
  --port <0..65535>                    Loopback port on 127.0.0.1 (default: ephemeral)
  --json                               Emit machine-readable JSON summary

Init Options:
  --db <path|url>                      SQLite path, PostgreSQL URL, or MySQL URL (read-only)
  --db-env <ENV_VAR>                   Read DB URL/path from env var
  --dialect <sqlite|postgres|mysql>    Explicit dialect (auto-detected if omitted)
  --schema <name>                      PostgreSQL schema or MySQL database (repeatable)
  --out <path>                         Output YAML path (default: graftdb.yaml)
  --source-env <ENV_VAR>               sourceEnv reference written to YAML (default: GRAFTDB_SOURCE_URL)
  --secret-env <ENV_VAR>               secretEnv reference written to YAML (default: GRAFTDB_SECRET)
  --target <table>[:<limit>]           Target table shorthand (repeatable)
  --target-limit <1..500000>           Default sample limit per auto-selected target (default: 100)
  --preset <supabase>                  Apply built-in schema preset (e.g. supabase: public+auth, virtual FK, JSONB rules)
  --sample                             Boost PII rule detection with bounded read-only samples
  --sample-limit <1..50>               Max sampled rows per table (default: 20)
  --env-file <path>                    Load environment variables from a specific .env file
  --no-env-file                        Disable automatic .env / .env.local loading
  --force                              Overwrite existing output file
  --json                               Emit machine-readable JSON summary

Inspect Options:
  --db <path|url>                      SQLite path, PostgreSQL URL, or MySQL URL (read-only)
  --db-env <ENV_VAR>                   Read DB URL/path from env var (recommended for Postgres/MySQL)
  --dialect <sqlite|postgres|mysql>    Explicit dialect (auto-detected if omitted)
  --schema <name>                      PostgreSQL schema or MySQL database (repeatable)
  --sample                             Boost PII detection with bounded read-only samples
  --sample-limit <1..50>               Max sampled rows per table (default: 20)
  --on-unbreakable-cycle <policy>      error | defer-constraints | disable-fk-checks (default: error)
  --env-file <path>                    Load environment variables from a specific .env file
  --no-env-file                        Disable automatic .env / .env.local loading
  --json                               Emit machine-readable JSON report

Diff Options (CI PII Drift Gate):
  --config <graftdb.yaml>              Declarative config file (auto-loads ./graftdb.yaml if present)
  --db <path|url>                      SQLite path, PostgreSQL URL, or MySQL URL (read-only)
  --db-env <ENV_VAR>                   Read DB URL/path from env var
  --dialect <sqlite|postgres|mysql>    Explicit dialect (auto-detected if omitted)
  --schema <name>                      PostgreSQL schema or MySQL database (repeatable)
  --min-confidence <high|medium|low>   Minimum confidence to flag uncovered PII (default: medium)
  --allow-stale                        Ignore stale pii/target entries referencing dropped tables/columns
  --sample                             Boost PII detection with bounded read-only samples
  --sample-limit <1..50>               Max sampled rows per table (default: 20)
  --env-file <path>                    Load environment variables from a specific .env file
  --no-env-file                        Disable automatic .env / .env.local loading
  --json                               Emit machine-readable JSON report

Pull Options:
  --db <path|url>                      Source SQLite path, PostgreSQL URL, or MySQL URL (read-only)
  --db-env <ENV_VAR>                   Read source DB URL/path from env var
  --target-env <ENV_VAR>               Read direct-postgres / direct-mysql target URL from env var
  --dialect <sqlite|postgres|mysql>    Explicit dialect (auto-detected if omitted)
  --schema <name>                      PostgreSQL schema or MySQL database (repeatable)
  --out <path>                         Output file (sql/sqlite) or directory (jsonl/ts-seed)
  --format <fmt>                       sql | jsonl | ts-seed | sqlite | postgres | mysql (default: sql)
  --framework <prisma|drizzle|generic> Seed script framework for ts-seed (default: generic)
  --prisma-schema <path>               Path to schema.prisma for zero-glue Prisma seed mapping (auto-detects ./prisma/schema.prisma)
  --config <graftdb.yaml>              Declarative config file (env var references only)
  --target <table>[:<limit>]           Target table shorthand (repeatable)
  --where <expr>                       Safe filter expression (e.g. "status = 'failed' AND org_id = 7")
  --truncate                           Clear existing target tables in reverse FK order before direct load
  --secret-env <ENV_VAR>               Env var holding HMAC secret (default: GRAFTDB_SECRET)
  --ephemeral-secret                   Generate a one-off secret when secret env var is unset (non-deterministic)
  --env-file <path>                    Load environment variables from a specific .env file
  --no-env-file                        Disable automatic .env / .env.local loading
  --include-ddl                        Include CREATE TABLE/INDEX DDL in SQLite SQL dump
  --no-auto-pii                        Only apply explicit PII rules from config
  --allow-remote-target                Allow writing to non-local PostgreSQL/MySQL target host
  --progress                           Stream progress stages to stderr
  --json                               Emit machine-readable JSON summary

Verify Options:
  --kind <sqlite|postgres|mysql|jsonl|sql>  Target artifact kind
  --target <path>                           File/directory/DB path to verify
  --target-env <ENV_VAR>                    Read PostgreSQL/MySQL URL from env var
  --schema <name>                           PostgreSQL schema or MySQL database (repeatable)
  --canary <text>                           Fail if plaintext PII canary appears (repeatable)
  --canary-file <path>                      Read newline-separated PII canaries from a file (keeps secrets out of argv)
  --expected-sha256 <hex>                   Verify cross-run determinism against expected digest
  --json                                    Emit machine-readable JSON report

Studio Options:
  --db <path|url>                      Source SQLite path, PostgreSQL URL, or MySQL URL (read-only)
  --db-env <ENV_VAR>                   Read source DB URL/path from env var
  --demo                               Launch on built-in synthetic SaaS demo DB
  --dialect <sqlite|postgres|mysql>    Explicit dialect (auto-detected if omitted)
  --schema <name>                      PostgreSQL schema or MySQL database (repeatable)
  --config <graftdb.yaml>              Enable comment-preserving saving to graftdb.yaml
  --port <0..65535>                    Loopback port on 127.0.0.1 (default: ephemeral)
  --secret-env <ENV_VAR>               Env var holding HMAC secret (default: GRAFTDB_SECRET)
  --env-file <path>                    Load environment variables from a specific .env file
  --no-env-file                        Disable automatic .env / .env.local loading
  --out-dir <dir>                      Allowed output directory for Studio pulls (default: cwd)
  --no-open                            Do not auto-open the system browser

MCP Options (AI Coding Agent Safe Sandbox — stdio JSON-RPC 2.0):
  --config <graftdb.yaml>              Declarative config file (auto-loads ./graftdb.yaml if present)
  --db <path|url>                      Source SQLite path, PostgreSQL URL, or MySQL URL (read-only)
  --db-env <ENV_VAR>                   Read source DB URL/path from env var
  --demo                               Run MCP server on built-in synthetic SaaS demo DB
  --sandbox <path>                     Persist verified SQLite sandbox at a specific path
  --secret-env <ENV_VAR>               Env var holding HMAC secret (default: GRAFTDB_SECRET)
  --ephemeral-secret                   Generate a one-off session secret if unset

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
  if (command === 'demo') {
    return runDemoCommand(rest, signal, io, env);
  }
  if (command === 'init') {
    return runInitCommand(rest, signal, io, env);
  }
  if (command === 'inspect') {
    return runInspectCommand(rest, signal, io, env);
  }
  if (command === 'diff') {
    return runDiffCommand(rest, signal, io, env);
  }
  if (command === 'pull') {
    return runPullCommand(rest, signal, io, env);
  }
  if (command === 'verify') {
    return runVerifyCommand(rest, signal, io, env);
  }
  if (command === 'studio') {
    return runStudioCommand(rest, signal, io, env);
  }
  if (command === 'mcp') {
    return runMcpCommand(rest, signal, io, env, VERSION);
  }

  io.stderr(`Unknown command: ${command}\n\n${HELP_TEXT}`);
  return 2;
}

function isDirectEntryInvocation(entryArg: string | undefined, moduleUrl: string): boolean {
  if (entryArg === undefined) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(entryArg)).href;
  } catch {
    return moduleUrl === pathToFileURL(entryArg).href;
  }
}

const isDirectEntry = isDirectEntryInvocation(process.argv[1], import.meta.url);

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
