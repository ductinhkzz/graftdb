# GraftDB

**Local-first Visual Database Subsetter, Deterministic PII Anonymizer & Seed Studio.**

[![CI](https://github.com/ductinhkzz/graftdb/actions/workflows/ci.yml/badge.svg)](https://github.com/ductinhkzz/graftdb/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7.1%20strict-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Knip: Zero Dead Code](https://img.shields.io/badge/knip-zero%20dead%20code-f59e0b.svg)](./knip.json)

GraftDB extracts referentially intact database subsets, detects and pseudonymizes sensitive columns deterministically (preserving cross-table joins and unique constraints), exports reproducible dev/CI seeds (`sql`, `jsonl`, `ts-seed` for Prisma/Drizzle, `direct-sqlite`, `direct-postgres`), and ships a hardened loopback visual Studio — without superuser privileges, cloud uploads, or credential leakage.

## Architecture

```mermaid
flowchart LR
  C["@graftdb/contracts<br/>(Zod, Schema IR, Filter AST)"]
  CORE["@graftdb/core<br/>(Pure Engine: Tarjan, Kahn, DSU,<br/>Two-Stage Subsetter, HMAC PII)"]
  ADAPT["@graftdb/adapters<br/>(SQLite, PostgreSQL, Sinks,<br/>Verifiers, YAML Config, Spill)"]
  CLI["apps/cli (graftdb)<br/>(inspect | pull | verify | studio)"]
  UI["apps/studio (@graftdb/studio)<br/>(React 19, Tailwind v4, shadcn v4,<br/>@xyflow/react SPA)"]

  C --> CORE
  CORE --> ADAPT
  ADAPT --> CLI
  C --> UI
  UI <-->|"Loopback HTTP/SSE + X-GraftDB-Token"| CLI
```

- **Pure Hexagonal Core (`@graftdb/core`):** Zero I/O, zero database drivers, zero `node:*` imports.
- **SQLite + PostgreSQL:** Native `node:sqlite` (zero `node-gyp`) plus `pg` + `pg-cursor` (`REPEATABLE READ READ ONLY` snapshots, `pg_catalog` introspection, `DEFERRABLE` cycles, `setval()` resets, credential redaction).
- **Zero-Privilege Cycle Breaking:** Iterative **Tarjan's SCC** + **Binary MinHeap Kahn's Topological Sort** detect self-referential and mutually cyclic foreign keys and execute two-phase `NULL`-then-`UPDATE` inserts without disabling FK checks globally.
- **Deterministic PII Anonymization:** **Disjoint-Set Union (DSU)** propagates canonical `DomainKey`s across FK-linked columns and hashes values with domain-separated **HMAC-SHA256** against frozen `v1` synthetic dictionaries (length-safe `VARCHAR(N)` unique preservation).
- **Hardened Loopback Studio (`graftdb studio`):** Interactive FK DAG visualizer, target/cap editor, live side-by-side Raw vs. Pseudonymized preview, comment-preserving `graftdb.yaml` saving, and SSE pull runner built with React 19, Tailwind CSS v4, **shadcn v4 (`base-mira` / `@base-ui/react`)**, and `@xyflow/react`.
- **Zero-Bypass & Zero-Dead-Code Tooling:** Strict TypeScript 7 (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), `oxlint --deny-warnings`, `oxfmt`, and **`knip`** (`includeEntryExports: true`, zero ignore lists).

## Quickstart

Requires **Node.js >= 22.5.0** and **pnpm**.

```bash
pnpm install
pnpm check

# 1. Inspect SQLite or PostgreSQL (read-only; use env vars for credentials)
export GRAFTDB_SOURCE_URL="postgres://user:pass@localhost:5432/app"
node apps/cli/dist/cli.js inspect --db-env GRAFTDB_SOURCE_URL --sample

# 2. Pull a referentially intact, deterministically anonymized subset
export GRAFTDB_SECRET="replace-with-local-dev-secret"
node apps/cli/dist/cli.js pull --db ./app.sqlite --out ./seed.sql --format sql --target orders:50 --include-ddl
node apps/cli/dist/cli.js pull --db-env GRAFTDB_SOURCE_URL --out ./prisma-seed --format ts-seed --framework prisma --config ./graftdb.example.yaml

# 3. Verify referential integrity, unique constraints, PII canaries & SHA-256 determinism
node apps/cli/dist/cli.js verify --kind sql --target ./seed.sql --canary "real.user@example.test" --expected-sha256 <hex>

# 4. Launch the local-first Visual Studio (bound strictly to 127.0.0.1)
node apps/cli/dist/cli.js studio --db ./app.sqlite --config ./graftdb.yaml
```

## Benchmarks

Reproducible locally via `pnpm run bench` (`apps/cli/scripts/benchmark.mjs`, fails if 250k-row peak RSS >= 256 MB or throughput < 10,000 rows/s).

Measured on **Node.js v26.13.0 · darwin-arm64 · Apple M1 Pro (10 cores)**:

| Suite                     | Workload                                                                                                     | Result                                                                             |
| :------------------------ | :----------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| **Schema Planning & PII** | 500 tables, 35 cyclic SCCs, 195 PII findings                                                                 | **8.46 ms** (35 deferred edges)                                                    |
| **End-to-End Pull**       | 250,000 rows (`orgs`/`users`/`orders`/`order_items`), cyclic FK + HMAC-SHA256 + streaming SQL dump (29.5 MB) | **1,445 ms** (**173,000 rows/s** · **252.7 MB** peak RSS · 2,000 deferred updates) |
| **Cross-Run Determinism** | 50,000 rows × 2 independent runs                                                                             | **IDENTICAL** SHA-256 (`4f0cbebf…0a6dfc1d`)                                        |

## Monorepo Layout

```text
packages/
  contracts/             # @graftdb/contracts — Schema IR, Zod config, Filter AST, Error/Studio DTOs
  core/                  # @graftdb/core      — Pure graph engine (Tarjan, Kahn, DSU), subsetter & PII
  adapters/              # @graftdb/adapters  — SQLite, PostgreSQL, sinks, verifiers, YAML & spill store
apps/
  cli/                   # graftdb            — Composition root, CLI commands, Studio server & benchmark
  studio/                # @graftdb/studio    — React 19 + Tailwind v4 + shadcn v4 (base-mira) SPA
docs/adr/                # Architecture Decision Records
docker-compose.test.yml  # Ephemeral loopback PostgreSQL 17 test harness
graftdb.example.yaml     # Annotated declarative config example (env var refs only)
knip.json                # Strict zero-dead-code config (includeEntryExports: true)
```

See [ARCHITECTURE.md](./ARCHITECTURE.md), [SECURITY.md](./SECURITY.md), [CONTRIBUTING.md](./CONTRIBUTING.md), [CHANGELOG.md](./CHANGELOG.md), and [ADR-0001](./docs/adr/0001-core-architecture.md) for system boundaries, threat model, and design trade-offs.

## License

MIT © Ghost Alpha
