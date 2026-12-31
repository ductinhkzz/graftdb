# Architecture Overview

GraftDB follows a strict **Clean / Hexagonal** monorepo layout with one-way dependency arrows:

```text
@graftdb/contracts  <--  @graftdb/core  <--  @graftdb/adapters  <--  apps/cli (graftdb)
```

## Package Responsibilities

| Package              | Purpose                                                                                                                                                                              | External Runtime Dependencies            |
| :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------- |
| `@graftdb/contracts` | Branded domain IDs, canonical Schema IR, Zod-validated `graftdb.yaml` config, structured Filter AST, `Result<T, E>`, discriminated error unions, and inspect DTOs.                   | `zod`                                    |
| `@graftdb/core`      | Pure domain algorithms and consumer-owned port interfaces (`SchemaIntrospector`, `ReadSnapshotSession`, `ExportSink`, `HmacSha256Fn`). **Zero I/O, zero `node:*`, zero DB drivers.** | None                                     |
| `@graftdb/adapters`  | Concrete dialect implementations (`node:sqlite` read-only introspector in Slice 1; PostgreSQL, streaming sinks, crypto PRF, YAML store in Slices 2–3).                               | None in Slice 1 (`node:sqlite` built-in) |
| `apps/cli`           | Composition root wiring CLI argument parsing (`node:util` `parseArgs`), cancellation (`AbortController`), adapters, and formatted output.                                            | None                                     |

## Core Graph & PII Pipeline (Slice 1)

1. **Canonical Graph Construction (`O(V log V + E log E)`):** Pre-sorts tables and edges lexicographically so every downstream traversal and plan is identical across runs and platforms.
2. **Iterative Tarjan's SCC (`O(V + E)`):** Explicit call-frame stack eliminates recursion stack overflows on deep 2,000+ table schemas. Flags both multi-table cycles and self-referential FKs.
3. **MinHeap Kahn's Topological Sort (`O(V log V + E)`):** Orders SCC condensation DAG and acyclic intra-SCC tables canonically by smallest table identifier.
4. **Two-Phase Cycle Breaker:** Inside each cyclic SCC, selects nullable feedback edges (honoring `MATCH SIMPLE` vs `MATCH FULL`) to break cycles via Phase 1 `INSERT (NULL)` followed by Phase 2 `UPDATE`. Unbreakable non-nullable cycles fail fast with `CYCLE_UNBREAKABLE` unless the dialect supports `DEFERRABLE` constraints or the user explicitly opts into `disable-fk-checks`.
5. **DSU FK Equivalence Classes (`O(E * alpha(C))`):** Disjoint-Set Union merges all FK-connected columns (including `virtualForeignKeys`) and elects the root parent PK/UK column as canonical `DomainKey`.
6. **Heuristic + Bounded-Sample PII Classifier (`O(C)`):** Tokenizes column identifiers with table-context and boolean/surrogate-key guards, optionally boosted by bounded read-only sample checks using linear non-backtracking matchers.

## Security & Privacy Invariants

- Source database connections are strictly **read-only**.
- `graftdb.yaml` accepts **only environment variable names** (`sourceEnv`, `targetEnv`, `secretEnv`) — raw URIs and secrets fail validation.
- Structured `FilterExpr` AST prevents raw SQL injection.
- Dynamic sample queries allowlist-check table and column names against introspected metadata and quote every identifier via dialect-specific escaping.
