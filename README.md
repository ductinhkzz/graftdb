# GraftDB

**Local-first Visual Database Subsetter, Deterministic PII Anonymizer & Seed Studio.**

GraftDB extracts referentially intact database subsets, detects and pseudonymizes sensitive columns deterministically (preserving cross-table joins and unique constraints), and produces reproducible dev/CI seeds — without superuser privileges, cloud uploads, or credential leakage.

> [!NOTE]
> **Current milestone:** Slice 3 (`@graftdb/contracts`, pure `@graftdb/core` graph/subset/PII/verify engines, **SQLite + PostgreSQL** adapters, deterministic `sql`/`jsonl`/`ts-seed` [Prisma/Drizzle]/`direct-sqlite`/`direct-postgres` sinks, and `graftdb inspect` + `pull` + `verify` CLI). Next milestone: Slice 4 — local-first Visual Studio (`graftdb studio`).

## Highlights

- **Pure Hexagonal Core (`@graftdb/core`):** Zero I/O, zero database drivers, and zero `node:*` imports. Graph algorithms, two-stage subsetting, PII pseudonymization, and verification orchestration are 100% deterministic and unit-tested.
- **SQLite + PostgreSQL Support:** Native `node:sqlite` (zero `node-gyp`) plus full `pg` + `pg-cursor` PostgreSQL adapter (`REPEATABLE READ READ ONLY` snapshots, `pg_catalog` introspection, `DEFERRABLE` cycle handling, `setval()` sequence resets, `UNNEST`/composite tuple matching, credential redaction).
- **Zero-Privilege Cycle Breaking:** Iterative **Tarjan's SCC** + **Binary MinHeap Kahn's Topological Sort** detect self-referential and mutually cyclic foreign keys (e.g., `users.org_id <-> organizations.owner_id`) and execute two-phase `NULL`-then-`UPDATE` inserts without disabling FK checks globally.
- **Deterministic PII Anonymization & Join Preservation:** **Disjoint-Set Union (DSU)** propagates canonical `DomainKey`s across FK-linked columns and hashes values with domain-separated **HMAC-SHA256** against frozen, versioned `v1` synthetic dictionaries (length-safe `VARCHAR(N)` unique preservation, zero `@faker-js/faker` bloat).
- **Bounded-Memory Streaming Exports & Verification:** Export to deterministic `sql`, `jsonl`, `ts-seed` (**Prisma / Drizzle / generic** streaming `seed.ts`), `direct-sqlite`, or `direct-postgres` — then audit with `graftdb verify` (RI, unique constraints, PII canaries, SHA-256 determinism).
- **Safety-First Config (`graftdb.yaml`):** Structured Filter AST (no raw SQL `WHERE` strings), strict rejection of inline credentials/URIs, and local-only target overwrite guards.

## Quickstart (Slice 3)

Requires **Node.js >= 22.5.0** and **pnpm**.

```bash
pnpm install
pnpm check

# Inspect SQLite or PostgreSQL (env var recommended so secrets stay out of shell history)
export GRAFTDB_SOURCE_URL="postgres://user:pass@localhost:5432/app"
node apps/cli/dist/cli.js inspect --db-env GRAFTDB_SOURCE_URL --sample

# Pull a referentially intact, deterministically anonymized subset
export GRAFTDB_SECRET="replace-with-local-dev-secret"
node apps/cli/dist/cli.js pull --db ./app.sqlite --out ./seed.sql --format sql --target orders:50 --include-ddl
node apps/cli/dist/cli.js pull --db-env GRAFTDB_SOURCE_URL --out ./prisma-seed --format ts-seed --framework prisma --config ./graftdb.yaml

# Verify referential integrity, unique constraints, PII canaries & SHA-256 determinism
node apps/cli/dist/cli.js verify --kind sql --target ./seed.sql --canary "real.user@example.test" --expected-sha256 <hex>
```

## Monorepo Layout

```text
packages/
  contracts/   # @graftdb/contracts — Schema IR, Zod config, Filter AST, Error unions
  core/        # @graftdb/core      — Pure graph engine (Tarjan, Kahn, DSU) & PII classifier
  adapters/    # @graftdb/adapters  — Read-only SQLite introspector (node:sqlite)
apps/
  cli/         # graftdb            — Composition root & `inspect` CLI (node:util parseArgs)
docs/adr/      # Architecture Decision Records
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) and [ADR-0001](./docs/adr/0001-core-architecture.md) for system boundaries, complexity budgets, and design trade-offs.

## License

MIT © Ghost Alpha
