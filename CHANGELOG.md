# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2027-01-02

### Added

- **Zero-Secret Static Schema PII Drift Gate (`@ghost-alpha/graftdb-core`, `@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`, `action.yml`):**
  - Promoted pure zero-I/O static schema parser (`detectStaticSchemaFormat`, `parsePrismaSchemaText`, `parseSqlSchemaText`) into `@ghost-alpha/graftdb-core` (fixing `@id` / `@unique` boundary matching and eliminating duplication in Studio).
  - Added `loadStaticSchemaFile` supporting single `.prisma` files, multi-file `prisma/schema/` directories, `.sql` DDL files, and SQL migrations folders (skipping `meta/`).
  - Added `--schema-file` and `--format text|markdown|json` to `graftdb diff`, `--schema-file` and `.env` `GRAFTDB_SOURCE_URL` / `DATABASE_URL` fallback to `graftdb init`, and `command: diff` to `action.yml` with `uncovered_count` / `stale_count` outputs and Markdown `$GITHUB_STEP_SUMMARY` tables.
- **Zero-Glue Drizzle Seeder (`@ghost-alpha/graftdb-adapters`):**
  - Added `seedDrizzleClient(db, schema, options?)` to generated Drizzle seed scripts using Drizzle's runtime symbols (`drizzle:Name`, `drizzle:Schema`, `drizzle:Columns`) for automatic column mapping, `Date` coercion, `skipDuplicates`, and deferred FK updates.
- **Scoped PostgreSQL & MySQL `--include-ddl` (`@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`):**
  - Added `synthesizePostgresDdl` (schemas, custom `ENUM` types, tables, `GENERATED ALWAYS AS IDENTITY`, PKs, UNIQUEs, and post-table FK constraints) and `synthesizeMysqlDdl` so cyclic dumps restore into fresh local Docker databases.
- **Trigger-Safe SQL Exports & PK-less Handling (`@ghost-alpha/graftdb-contracts`, `@ghost-alpha/graftdb-core`, `@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`):**
  - Added `onConflict: 'error' | 'do-nothing'` (`--on-conflict`), defaulting to `do-nothing` for `--preset supabase` without requiring superuser `session_replication_role`, plus opt-in `--disable-triggers` and `--skip-pkless`.
- **Extended Parameterized `--where` Operators (`@ghost-alpha/graftdb-contracts`, `@ghost-alpha/graftdb-adapters`):**
  - Added `LIKE`, `ILIKE`, `NOT`, `NOT IN`, and `BETWEEN` to `FilterExpr`, `parseWhereExpression`, and all three dialect filter compilers (`pg`, `mysql`, `sqlite`).
- **Multi-File Prisma Schema Loading & JSONB PII Sampling:**
  - Added `loadPrismaSchemaMappings` for `prisma/schema/` directories and recursive `json`/`jsonb` PII path sampling in `refinePiiWithSamples` (suggesting `json_mask` in `graftdb diff`).
  - Enhanced `PostgresSchemaIntrospector` to classify custom `ENUM` types (`typtype = 'e'`) as `'string'`, honor partial/expression single-column unique indexes, and expose `readEnumTypes`.

### Changed

- Lowered `engines.node` to `>=20.11.0` across workspace manifests (local SQLite engine continues to require Node `>=22.13.0` for built-in `node:sqlite`).
- Updated `graftdb mcp` `protocolVersion` to `2025-03-26`.
- Corrected the Neon row in `README.md` to reflect native anonymized branches (`Anonymized branches (PG/Neon-locked)`) and bumped default `action.yml` / `README.md` tags to `0.5.0`.

## [0.4.0] - 2027-01-02

### Added

- **`graftdb diff` CI PII Drift Gate (`@ghost-alpha/graftdb-contracts`, `@ghost-alpha/graftdb-core`, `@ghost-alpha/graftdb`):**
  - Added pure `diffSchemaAgainstConfig` (`packages/core/src/diff.ts`) reusing `CATEGORY_TO_TRANSFORMER` to detect uncovered PII columns (treating explicit `preserve` as reviewed) and stale `pii`/`targets` entries.
  - Added `graftdb diff` CLI command (`--min-confidence`, `--allow-stale`, `--sample`, `--sample-limit`, `--json`) exiting `1` on drift with copy-pasteable `graftdb.yaml` suggestions.
- **CLI Progress Streaming (`@ghost-alpha/graftdb`):**
  - Added `--progress` flag on `graftdb pull` streaming throttled `[introspect]`, `[plan]`, `[closure]`, `[export]`, `[deferred-updates]`, and `[complete]` stages to stderr.
- **Official Docker Image & GHCR Publishing:**
  - Added multi-stage non-root `Dockerfile`, `.dockerignore` (excluding `**/*.tsbuildinfo` for clean builds), and automated `docker` job in `.github/workflows/release.yml` publishing `ghcr.io/ductinhkzz/graftdb:<version>` and `:latest`.
- **Enterprise Runbook, Migration Guides & PostgreSQL 17 Docker Example:**
  - Added `docs/in-vpc-anonymizer.md`, `docs/migrate-from-snaplet.md`, `docs/migrate-from-neosync.md`, and `examples/04-postgres-prisma-docker/` (multi-schema `auth`+`public`, `JSONB`, `text[]`, `NUMERIC`, `GENERATED ALWAYS AS IDENTITY`, partitioned table, cyclic FK, and Prisma `@map`/`@@map`/`@@id`).

### Performance & Resilience

- **Byte-Size Batch Budgeting:** Added `batch-budget.ts` (`4 MiB` default `maxBatchBytes`) in `DirectPostgresSink` and `DirectMysqlSink`, plus `256 KiB` chunked flushing in `SqlDumpSink`.
- **Composite-PK Keyset Pagination:** Upgraded SQLite and MySQL snapshot sessions to tuple keyset paging `(pk1, pk2) > (?, ?)` instead of `O(N^2)` `OFFSET`.
- **Batched Phase 2 Deferred `UPDATE`s:** Grouped up to 200 cyclic FK updates per query via `UPDATE ... FROM (VALUES ...)` on PostgreSQL and `CASE ... WHERE ... IN (...)` on MySQL (single and composite PKs).
- **PgBouncer & Replica Safety:** Removed session-level startup `options` from PostgreSQL pools in favor of transaction-scoped `BEGIN READ ONLY` + `SET LOCAL statement_timeout`, and added `SET SESSION MAX_EXECUTION_TIME` on MySQL (safely ignoring `ER_UNKNOWN_SYSTEM_VARIABLE` on MariaDB).

### Changed

- Updated `action.yml`, `README.md`, and `apps/cli/src/commands/mcp.ts` default version references to `0.4.0`.

## [0.3.0] - 2027-01-02

### Added

- **Cross-Dialect SQLite Export (`@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`):**
  - Added `sqlite-ddl-synthesizer.ts` (`createSqliteTableNameResolver`, `synthesizeSqliteDdl`) enabling `PostgreSQL/MySQL → Local SQLite` DDL synthesis and export (`--format sqlite` / `--format sqlite-sql`) across CLI and Studio.
- **Nested JSON / JSONB Path Masking (`@ghost-alpha/graftdb-core`):**
  - Added `json_mask` transformer (`packages/core/src/pii/json-masker.ts`) supporting `$.a.b`, `$.items[*].phone`, and `$..token` on JSONB/JSON and SQLite text columns.
- **Ergonomic `--where` Parser & `--truncate` (`@ghost-alpha/graftdb-contracts`, `@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`):**
  - Added pure recursive-descent `parseWhereExpression` (`packages/contracts/src/filter-parser.ts`), string/object `where` YAML shorthands, CLI `--where`, and repeatable `--truncate` across `direct-postgres`, `direct-mysql`, and `direct-sqlite` sinks.
- **Auto-Wired Prisma/Drizzle Seeds & Supabase Init Preset (`@ghost-alpha/graftdb-adapters`, `@ghost-alpha/graftdb`):**
  - Added `prisma-schema-parser.ts` (`parsePrismaSchema`) and upgraded `SeedScriptSink` (`--format ts-seed --framework prisma|drizzle`) with FK-ordered upserts/inserts and automatic `--prisma-schema` detection (`./prisma/schema.prisma`).
  - Added `graftdb init --preset supabase` to introspect `public` + `auth`, wire virtual FK `public.profiles → auth.users`, mask `raw_user_meta_data`/`identity_data` via `json_mask`, and apply a `constant` dev bcrypt hash to `encrypted_password`.
- **MCP Server for AI Coding Agents (`@ghost-alpha/graftdb`):**
  - Added zero-dependency JSON-RPC 2.0 stdio MCP server (`graftdb mcp`) exposing `graftdb_schema_graph`, `graftdb_refresh_sandbox` (refuses to expose unverified sandboxes), and `graftdb_query_sandbox` (read-only static + runtime SQLite authorizer).
- **Zero-Config Onboarding & Browser Schema Importer (`@ghost-alpha/graftdb`, `@ghost-alpha/graftdb-studio`):**
  - Added `graftdb demo`, zero-arg `graftdb studio` (auto-launches interactive demo), `--ephemeral-secret`, and `.env` / `.env.local` auto-loading.
  - Linked `@ghost-alpha/graftdb-core` into `apps/studio` and added client-side Prisma/SQL schema importer (`schema-importer.ts`, `import-schema-dialog.tsx`) running `planSchema` + `classifySchemaPii` 100% locally in Browser Studio Demo.

### Fixed

- **PII Classifier & Pseudonymizer Accuracy:**
  - Added type guards so `email_verified_at`, `password_updated_at`, `email_count`, and `ip_version` are not misclassified, and enforced `PERSON_NAME_TABLES` precedence on join tables.
  - Supported PostgreSQL `NUMERIC`/`BIGINT` string jitter, epoch-safe `date_shift`, `constant` transformer, DSU `min(maxLength)`, collision-safe `UNIQUE` generation (`redact`, `phone`, `ip_address`, names), and explicit PII drift warnings.
- **Subsetter Correctness & Memory:**
  - Honored `--schema` and `graftdb.yaml` `schemas` during `pull`, skipped PK-less child tables on downward expansion with explicit warnings, switched `exportSingleTable` to lazy chunked `decodeTupleKey`, and fixed `edgeId` in `graftdb.example.yaml`.
- **Adapter & Sink Fidelity:**
  - Lazy-loaded `node:sqlite` (`load-sqlite.ts`) to suppress `ExperimentalWarning` on PostgreSQL/MySQL commands.
  - Added pool-local timezone-safe `PG_DETERMINISTIC_TYPES`, PostgreSQL native `ARRAY` (`{ pgArray }`), partitioned parent table discovery (`relkind IN ('r', 'p') AND NOT c.relispartition`), `GENERATED ALWAYS AS IDENTITY` (`OVERRIDING SYSTEM VALUE`), `disableFkChecks` parity, and `openSafeWriteStream`.

### Security

- **Verifier & CI Action Hardening:**
  - Guarded `SqlDumpVerifier` with static + SQLite `enableDefensive`/`setAuthorizer` checks blocking `ATTACH DATABASE`, reported honest `[SKIP]` for non-SQLite/no-DDL/>50 MiB dumps, and added `realpathSync` containment in `JsonlArtifactVerifier`.
  - Added case-insensitive and escaped canary scanning, consolidated 1-query-per-table DB canary scans, `--canary-file`, and `::add-mask::` + `0o600` temp canary file + `$GITHUB_STEP_SUMMARY` in `action.yml`.
- **Studio & Seed Script Hardening:**
  - Upgraded Studio auth to `POST /api/session` `HttpOnly; SameSite=Strict` cookie (fixes browser reload lockout), locked `secretEnv`, added `409 OUTPUT_EXISTS` overwrite protection, and wired `res.on('close')` abort propagation.
  - Added prototype-pollution (`__proto__`) and path-containment (`resolveContainedDataFile`) guards in generated Prisma/Drizzle seed scripts.

### Changed

- Refreshed `README.md` positioning with an honest comparison table (Snaplet sunset, Neosync archived, Greenmask, `pg_anon`, Cloud Branching).
- Updated `action.yml`, `README.md`, and `apps/cli/src/commands/mcp.ts` default version references to `0.3.0`.

## [0.2.0] - 2027-01-01

### Added

- **MySQL 8+ / MariaDB Dialect Adapter (`@ghost-alpha/graftdb-adapters`):**
  - Read-only `information_schema` introspector (`MysqlSchemaIntrospector`) with `SET SESSION TRANSACTION READ ONLY`, generated-column detection, prefix/expression unique index skipping, and secure `mysql2` defaults.
  - Pinned MVCC snapshot session (`MysqlSourceAdapter`, `REPEATABLE READ WITH CONSISTENT SNAPSHOT`) with O(N) keyset pagination for single-PK scans and MySQL 8+ `ROW_NUMBER()` bounded child expansion.
  - Deterministic `formatMysqlLiteral` & `SqlDumpSink` (`mysql`), `DirectMysqlSink` (parameterized multi-row Phase 1/2), and `MysqlDbVerifier` (FK anti-joins, unique checks, literal `LOCATE()` canary scan). Single-DB exports omit database qualifiers so dumps replay cleanly into any target DB.
  - Full CLI (`inspect`, `pull`, `verify`, `studio`, `init`) and Studio server wiring for `mysql://` / `mysql2://` URLs and `--format mysql` / `--kind mysql`.
  - Unit tests (`mysql-filter-compiler.test.ts`), live Docker `mysql:8.4` integration suite (`mysql-integration.test.ts`), and 50,000-row MySQL 8.4 benchmark (`382 ms`, `131,018 rows/s`, `0` canaries).
- **`graftdb init` Config Generator (`@ghost-alpha/graftdb`):** Introspects SQLite, PostgreSQL, or MySQL strictly read-only, skips tables without PKs with explicit warnings, detects PII categories into `pii` rules, and atomically writes secret-free `graftdb.yaml` (`0o600`, `--force` overwrite guard).
- **Reusable Composite GitHub Action (`action.yml`):** Zero-injection CI action passing all inputs strictly through `env:` into `execFileSync("npx", ...)`, exporting `digest`, `passed`, and `out-path` outputs.
- **ADR-0002:** Documented MySQL 8+ snapshot/escaping semantics, `graftdb init` invariants, and injection-safe `action.yml` design.

## [0.1.3] - 2027-01-01

### Added

- Automated GitHub Actions release workflow (`.github/workflows/release.yml`) with **npm Trusted Publishing (OIDC + cryptographic provenance)**, isolated pre-publish tarball smoke testing, and idempotent GitHub Release creation with `SHA256SUMS.txt`.
- Single-command `pnpm run release` version/tag helper (`scripts/release.mjs`).

### Changed

- Read CLI version dynamically from `apps/cli/package.json` (`apps/cli/src/cli.ts` and `apps/cli/tests/cli-entry.test.ts`), eliminating hardcoded version strings.
- Aligned all four published `@ghost-alpha/*` packages on `0.1.3`.

## [0.1.1] - 2027-01-01

### Fixed

- **CLI (`@ghost-alpha/graftdb`):** Resolve symlinks via `realpathSync` before matching `import.meta.url` against `process.argv[1]` so `npx @ghost-alpha/graftdb`, `node_modules/.bin/graftdb`, and global npm bin installs execute cleanly instead of exiting silently.

### Added

- Package-scoped `README.md` documentation and public `publishConfig` (`access: "public"`) for `@ghost-alpha/graftdb`, `@ghost-alpha/graftdb-contracts`, `@ghost-alpha/graftdb-core`, and `@ghost-alpha/graftdb-adapters`.

## [0.1.0] - 2026-12-31

### Added

- **Contracts (`@graftdb/contracts`):** Branded IDs, canonical Schema IR, Zod-validated `graftdb.yaml` schema (env var references only), recursive `FilterExpr` AST, `Result<T, E>`, discriminated error unions, and inspect/pull/verify/Studio DTOs.
- **Pure Engine (`@graftdb/core`):** Zero-I/O graph builder, iterative Tarjan SCC, Binary MinHeap Kahn topological sort, two-phase cycle breaker (`MATCH SIMPLE`/`FULL`), DSU FK equivalence classes, heuristic + linear sample PII classifier, two-stage pinned-snapshot subsetter (`Set<EncodedTupleKey>` memory-optimized closure), domain-separated HMAC-SHA256 pseudonymizer (16 transformers + frozen `v1` dictionaries), and artifact verification orchestration.
- **Adapters (`@graftdb/adapters`):**
  - Read-only SQLite introspector and snapshot session (`node:sqlite`, zero `node-gyp`).
  - Read-only PostgreSQL introspector and `REPEATABLE READ READ ONLY` `pg-cursor` snapshot session (`pg_catalog`, `DEFERRABLE` cycles, `setval()` sequence resets, URL credential redaction, loopback safety normalization).
  - Comment-preserving atomic `saveGraftConfigFile` YAML writer (`0o600`).
  - `FileBackedDeferredUpdateStore` (`0o600` temp NDJSON spill).
  - Streaming sinks: deterministic `sql` (SQLite & PostgreSQL), `jsonl` (atomic swap + SHA-256 manifest), `ts-seed` (`prisma` / `drizzle` / `generic`), `direct-sqlite` (inode overwrite guard), and `direct-postgres`.
  - Verifiers: `SqliteDbVerifier`, `PostgresDbVerifier`, `JsonlArtifactVerifier` (manifest traversal guard), and `SqlDumpVerifier` (64 KB header probe + 50 MiB replay cap).
- **CLI (`graftdb`):** `inspect`, `pull`, `verify`, and `studio` commands with `node:util` `parseArgs`, streaming SHA-256 digests, and hardened loopback HTTP/SSE Studio server (`127.0.0.1`, 256-bit `#token=` → memory-only `X-GraftDB-Token`, `Host`/`Origin`/`Sec-Fetch-Site` guards, CSP, `1 MiB` body cap, `realpathSync` symlink containment).
- **Visual Studio (`@graftdb/studio`):** React 19, Tailwind CSS v4, `shadcn v4` (`base-mira` / `@base-ui/react`), and `@xyflow/react` SPA with topological DAG layout, target/cap editor, edge `nullify`/`childLimit` overrides, live side-by-side Raw vs. Pseudonymized preview, comment-preserving YAML dialog, and live SSE pull runner (built into `apps/cli/dist/studio-ui`).
- **Quality & Launch Readiness:** Strict TypeScript 7 across all 5 workspaces, `oxlint --deny-warnings`, `oxfmt`, `knip` (`includeEntryExports: true`, zero ignore lists), reproducible 500-table / 250k-row scale benchmark (`pnpm run bench`), security regression test suite, Docker PostgreSQL 17 integration harness, and `graftdb.example.yaml`.

### Performance

- Reduced Stage 1 closure peak RSS on 250,000 rows from `295.9 MB` to **`252.7 MB`** by storing compact `Set<EncodedTupleKey>` keys with lazy `decodeTupleKey` batching and immediate per-table release after export (`173,000 rows/s` end-to-end on Apple M1 Pro, identical SHA-256 digest).
