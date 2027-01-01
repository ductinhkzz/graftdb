# ADR-0002: MySQL 8+ Dialect Adapter, `graftdb init`, and Reusable GitHub Action

- **Status:** Accepted (`v0.2.0`)
- **Scope:** `@ghost-alpha/graftdb-contracts`, `@ghost-alpha/graftdb-core`, `@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`

## Context

`v0.1.x` established GraftDB for SQLite and PostgreSQL. Production teams adopting local-first subsetting and CI PII gates asked for three concrete capabilities:

1. First-class **MySQL 8+ / MariaDB** support using the same pure graph, cycle-breaking, and deterministic pseudonymization core.
2. Zero-boilerplate config scaffolding (`graftdb init`) without ever writing raw database URLs or secrets to disk.
3. A drop-in reusable **GitHub Action** (`action.yml`) for running `pull` + `verify` in CI without risking shell injection.

## Decisions

1. **MySQL 8+ Adapter (`mysql2/promise`, zero `node-gyp`):**
   - Uses `SET SESSION TRANSACTION READ ONLY` on introspection and `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ` + `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` for pinned snapshot sessions.
   - Uses **O(N) keyset pagination** (`pk > ? ORDER BY pk ASC LIMIT ?`) for default single-PK seed scans, falling back to parameterized `LIMIT ? OFFSET ?` only for custom `orderBy` or composite PKs.
   - Uses MySQL 8+ `ROW_NUMBER() OVER (...)` for bounded child expansion.
   - Keeps `mysql2`'s secure default for `caching_sha2_password` (does not hardcode `allowPublicKeyRetrieval: true`; callers opt in explicitly via TLS or URL query param on local dev servers).
   - **Single-DB unqualified dump semantics:** MySQL conflates schemas and databases. When exporting a single database, both `SqlDumpSink` (`mysql`) and `DirectMysqlSink` emit unqualified backtick-quoted table names (`` `orders` ``) so subsets replay cleanly into any target database; multi-database exports retain `` `db`.`table` `` qualifiers.

2. **Secret-Free `graftdb init` Generator:**
   - Reuses canonical `saveGraftConfigFile` (`parseGraftConfig` Zod gate + atomic `0o600` write).
   - Emits only environment variable names (`sourceEnv`, `secretEnv`), detects tables missing primary keys (skipping them with explicit warnings), maps `PiiCategory` findings directly to `PiiRule` transformers, and refuses to overwrite existing files without `--force`.

3. **Injection-Safe Composite GitHub Action (`action.yml`):**
   - Passes **every** `${{ inputs.* }}` value exclusively through `env:` variables into Node.js using `execFileSync("npx", args)` — zero `${{ inputs.* }}` interpolation inside shell `run:` blocks.
   - Validates `version` and `command` inputs strictly, maps output formats to verifier target kinds, and writes `digest`, `passed`, and `out_path` to `$GITHUB_OUTPUT`.

## Consequences

- `@ghost-alpha/graftdb-core` remains 100% pure (zero I/O, zero `node:*`, zero database drivers) across all three dialects (SQLite, PostgreSQL 17, MySQL 8.4).
- Live Docker `mysql:8.4` integration tests and a 50k-row benchmark (`131,018 rows/s`, `382 ms`, `0` canaries) verify correctness and performance end-to-end.
- Any CI consumer can adopt GraftDB PII leak gating in ~8 lines of workflow YAML without hand-rolling shell wrappers.
