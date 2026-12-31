# GraftDB

**Local-first Visual Database Subsetter, Deterministic PII Anonymizer & Seed Studio.**

GraftDB extracts referentially intact database subsets, detects and pseudonymizes sensitive columns deterministically (preserving cross-table joins and unique constraints), and produces reproducible dev/CI seeds — without superuser privileges, cloud uploads, or credential leakage.

> [!NOTE]
> **Current milestone:** Slice 1 (`@graftdb/contracts`, pure `@graftdb/core` graph & PII engine, read-only SQLite introspector via `node:sqlite`, and `graftdb inspect` CLI). Upcoming slices add two-stage streaming `pull`, PostgreSQL adapter, `verify`, and the local-first Visual Studio (`graftdb studio`).

## Highlights

- **Pure Hexagonal Core (`@graftdb/core`):** Zero I/O, zero database drivers, and zero `node:*` imports. Graph algorithms and PII classification are 100% deterministic and unit-tested.
- **Zero-Privilege Cycle Breaking:** Iterative **Tarjan's SCC** + **Binary MinHeap Kahn's Topological Sort** detect self-referential and mutually cyclic foreign keys (e.g., `users.org_id <-> organizations.owner_id`) and plan two-phase `NULL`-then-`UPDATE` execution without disabling FK checks globally.
- **FK Equivalence Classes (DSU):** Disjoint-Set Union groups foreign-key-linked columns under one canonical `DomainKey` so linked keys stay consistent under deterministic pseudonymization.
- **Safety-First Config (`graftdb.yaml`):** Structured Filter AST (no raw SQL `WHERE` strings) and strict rejection of inline credentials or database URIs — only environment variable names are accepted.
- **Minimal Dependencies:** Uses Node.js built-ins (`node:sqlite`, `node:util`, `node:crypto`) — zero `node-gyp` native build failures.

## Quickstart (Slice 1)

Requires **Node.js >= 22.5.0** and **pnpm**.

```bash
pnpm install
pnpm check

# Inspect a local SQLite database (strictly read-only)
node apps/cli/dist/cli.js inspect --db ./path/to/app.sqlite --sample

# Machine-readable JSON output
node apps/cli/dist/cli.js inspect --db ./path/to/app.sqlite --json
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
