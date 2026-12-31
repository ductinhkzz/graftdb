# GraftDB

**Local-first Visual Database Subsetter, Deterministic PII Anonymizer & Seed Studio.**

GraftDB extracts referentially intact database subsets, detects and pseudonymizes sensitive columns deterministically (preserving cross-table joins and unique constraints), and produces reproducible dev/CI seeds — without superuser privileges, cloud uploads, or credential leakage.

> [!NOTE]
> **Current milestone:** Slice 2 (`@graftdb/contracts`, pure `@graftdb/core` graph planner + two-stage RI subsetter + deterministic HMAC-SHA256 PII pseudonymizer, SQLite snapshot adapter + streaming SQL/JSONL/Direct-SQLite sinks, and `graftdb inspect` + `graftdb pull` CLI). Upcoming slices add PostgreSQL adapter, `verify`, and the local-first Visual Studio (`graftdb studio`).

## Highlights

- **Pure Hexagonal Core (`@graftdb/core`):** Zero I/O, zero database drivers, and zero `node:*` imports. Graph algorithms, two-stage subsetting, and PII pseudonymization are 100% deterministic and unit-tested.
- **Zero-Privilege Cycle Breaking:** Iterative **Tarjan's SCC** + **Binary MinHeap Kahn's Topological Sort** detect self-referential and mutually cyclic foreign keys (e.g., `users.org_id <-> organizations.owner_id`) and execute two-phase `NULL`-then-`UPDATE` inserts without disabling FK checks globally.
- **Deterministic PII Anonymization & Join Preservation:** **Disjoint-Set Union (DSU)** propagates canonical `DomainKey`s across FK-linked columns and hashes values with domain-separated **HMAC-SHA256** against frozen, versioned `v1` synthetic dictionaries (length-safe `VARCHAR(N)` unique preservation, zero `@faker-js/faker` bloat).
- **Bounded-Memory Streaming Exports:** Pinned read-only snapshot key-closure followed by topo-ordered streaming export to deterministic `sql`, `jsonl` (with SHA-256 `manifest.json`), or `direct-sqlite` (verified with `PRAGMA foreign_key_check` before commit).
- **Safety-First Config (`graftdb.yaml`):** Structured Filter AST (no raw SQL `WHERE` strings) and strict rejection of inline credentials or database URIs — only environment variable names are accepted.
- **Minimal Dependencies:** Uses Node.js built-ins (`node:sqlite`, `node:util`, `node:crypto`) — zero `node-gyp` native build failures.

## Quickstart (Slice 2)

Requires **Node.js >= 22.5.0** and **pnpm**.

```bash
pnpm install
pnpm check

# Inspect a local SQLite database (strictly read-only)
node apps/cli/dist/cli.js inspect --db ./path/to/app.sqlite --sample

# Pull a referentially intact, deterministically anonymized subset
export GRAFTDB_SECRET="replace-with-local-dev-secret"
node apps/cli/dist/cli.js pull --db ./path/to/app.sqlite --out ./seed.sql --format sql --target orders:50 --include-ddl

# Or pull using a Git-committable graftdb.yaml config into JSONL or a fresh SQLite DB
node apps/cli/dist/cli.js pull --db ./path/to/app.sqlite --out ./seed-dir --format jsonl --config ./graftdb.yaml
node apps/cli/dist/cli.js pull --db ./path/to/app.sqlite --out ./dev.sqlite --format sqlite --config ./graftdb.yaml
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
