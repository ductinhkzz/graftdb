# Architecture Overview

GraftDB follows a strict **Clean / Hexagonal** monorepo layout with one-way dependency arrows:

```text
@ghost-alpha/graftdb-contracts  <--  @ghost-alpha/graftdb-core  <--  @ghost-alpha/graftdb-adapters  <--  apps/cli (@ghost-alpha/graftdb)
        ^                                                                    ^
        └──────────────────────  apps/studio (@ghost-alpha/graftdb-studio)  ─────────────┘ (loopback HTTP/SSE)
```

## Package Responsibilities

| Package                          | Purpose                                                                                                                                                                           | External Runtime Dependencies       |
| :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------- |
| `@ghost-alpha/graftdb-contracts` | Branded domain IDs, canonical Schema IR, Zod-validated `graftdb.yaml` config, structured Filter AST, `Result<T, E>`, discriminated error unions, and CLI/Studio DTOs.             | `zod`                               |
| `@ghost-alpha/graftdb-core`      | Pure domain algorithms and consumer-owned ports (`SchemaIntrospector`, `ReadSnapshotSession`, `ExportSink`, `ArtifactVerifierPort`, `HmacSha256Fn`). **Zero I/O, zero `node:*`.** | None                                |
| `@ghost-alpha/graftdb-adapters`  | SQLite (`node:sqlite`), PostgreSQL (`pg` + `pg-cursor`), & MySQL 8+ (`mysql2/promise`) adapters, HMAC-SHA256, `yaml` loader/writer, spill store, sinks, and verifiers.            | `mysql2`, `pg`, `pg-cursor`, `yaml` |
| `apps/cli`                       | Composition root wiring CLI parsing (`node:util` `parseArgs`), cancellation (`AbortController`), adapters, `init`/`inspect`/`pull`/`verify` commands, and loopback Studio server. | None                                |
| `apps/studio`                    | Local-first visual SPA (`React 19`, `Tailwind CSS v4`, `shadcn v4 base-mira` / `@base-ui/react`, `@xyflow/react`). Built by Vite into `apps/cli/dist/studio-ui`.                  | UI-only (not in CLI runtime)        |

## Core Graph, Subsetting, PII & Verification Pipeline

1. **Canonical Graph Construction (`O(V log V + E log E)`):** Pre-sorts tables and edges lexicographically so every downstream traversal and plan is identical across runs and platforms.
2. **Iterative Tarjan's SCC (`O(V + E)`):** Explicit call-frame stack eliminates recursion stack overflows on deep schemas. Flags both multi-table cycles and self-referential FKs.
3. **MinHeap Kahn's Topological Sort (`O(V log V + E)`):** Orders SCC condensation DAG and acyclic intra-SCC tables canonically by smallest table identifier.
4. **Two-Phase Cycle Breaker:** Inside each cyclic SCC, selects nullable feedback edges (honoring `MATCH SIMPLE` vs `MATCH FULL`) to break cycles via Phase 1 `INSERT (NULL)` followed by Phase 2 `UPDATE`. Unbreakable non-nullable cycles fail fast with `CYCLE_UNBREAKABLE` unless the dialect supports `DEFERRABLE` constraints or the user explicitly opts into `disable-fk-checks`.
5. **DSU FK Equivalence Classes (`O(E * alpha(C))`):** Disjoint-Set Union merges all FK-connected columns (including `virtualForeignKeys`) and elects the root parent PK/UK column as canonical `DomainKey`.
6. **Heuristic + Bounded-Sample PII Classifier (`O(C)`):** Tokenizes column identifiers with table-context and boolean/surrogate-key guards, optionally boosted by bounded read-only sample checks using linear non-backtracking matchers.
7. **Two-Stage Pinned-Snapshot Subsetter:** Stage 1 discovers a minimal PK/FK closure stored compactly as `Set<EncodedTupleKey>` (decoding tuples lazily via `decodeTupleKey` during batched queries and releasing each table's key set immediately after export); Stage 2 streams full non-generated columns in canonical topo + sorted PK order through Phase 1 `INSERT` and Phase 2 deferred `UPDATE` splitting (`FileBackedDeferredUpdateStore` spills >10k updates to `0o600` temp NDJSON).
8. **Deterministic HMAC-SHA256 Pseudonymizer (`O(1)`/cell):** Precomputes domain-separated subkeys per canonical DSU `DomainKey` and maps digests onto immutable, versioned `v1` power-of-2 synthetic dictionaries with length-safe high-entropy uniqueness suffixes.

## Packaging & Dead-Code Invariants

- **Clean Build Separation:** `tsc -b` compiles CLI server modules into `apps/cli/dist/studio/`, while Vite emits static Studio SPA assets into `apps/cli/dist/studio-ui/` so `emptyOutDir: true` never removes compiled server code.
- **Zero Internal Barrels & Zero Dead Code:** No internal pass-through `index.ts` barrel files or cross-package duplicate re-exports. `knip` runs inside `pnpm check` with `"includeEntryExports": true` and zero ignore lists.
- **Zero UI Runtime Leak into CLI:** `apps/cli/package.json` carries zero React, Vite, or CSS runtime dependencies; static assets are served by a zero-dependency `node:http` loopback server.

## Security & Privacy Invariants

- Source database connections are strictly **read-only**.
- `graftdb.yaml` accepts **only environment variable names** (`sourceEnv`, `targetEnv`, `secretEnv`) — raw URIs and secrets fail validation on both load and save.
- Structured `FilterExpr` AST prevents raw SQL injection; identifiers are allowlisted and quoted per dialect.
- Loopback Studio binds strictly to `127.0.0.1`, delivers its 256-bit CSPRNG token via URL fragment (`#token=...` stripped into memory only), verifies `X-GraftDB-Token` with `timingSafeEqual`, validates `Host`/`Origin`/`Sec-Fetch-Site`, enforces `realpathSync` symlink containment on both static and output paths, caps request bodies at `1 MiB`, and streams static assets with strict CSP headers.
