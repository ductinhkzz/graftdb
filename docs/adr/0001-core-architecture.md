# ADR-0001: Two-Stage Graph-Closure Subsetting, Two-Phase Cycle Breaking & Zero-Dependency Deterministic Pseudonymization

- **Status:** Accepted
- **Date:** 2026-12-31
- **Scope:** `@graftdb/contracts`, `@graftdb/core`, `@graftdb/adapters`, `apps/cli`

## Context

GraftDB must extract referentially intact, deterministically anonymized database subsets from large staging/read-replica databases on developer laptops (`< 256 MB` RAM), supporting cyclic schemas, composite foreign keys, strict read-only source access, and cross-table join preservation without requiring database superuser privileges or leaking PII/credentials.

Single-pass row streaming cannot guarantee referential integrity when row caps trigger or cyclic FKs exist, and third-party Faker packages introduce large install footprints and cross-version output drift.

## Decision

1. **Pure Hexagonal Core (`@graftdb/core`):** Zero I/O, framework, DB driver, or `node:*` imports; all database, filesystem, and cryptographic primitives enter through narrow, consumer-owned ports (`SchemaIntrospector`, `ReadSnapshotSession`, `ExportSink`, `HmacSha256Fn`).
2. **Two-Stage Pinned-Snapshot Subsetting:** Execute Stage 1 (PK/FK-only worklist closure with mandatory upward closure and window-bounded downward expansion) and Stage 2 (canonical topo-ordered streaming full-row fetch, transform, and export) within a single read-only repeatable-read snapshot.
3. **Zero-Privilege Two-Phase Cycle Breaking:** Decompose the schema graph with iterative Tarjan's SCC and Binary MinHeap Kahn's topological sort; break cycles inside cyclic SCCs using nullable feedback edges emitted as `NULL` in Phase 1 `INSERT` statements and patched via streamed Phase 2 `UPDATE` statements.
4. **DSU-Linked HMAC-SHA256 Pseudonymization:** Compute FK column equivalence classes via Disjoint-Set Union so linked keys share one canonical `DomainKey`. Derive domain-separated HMAC-SHA256 digests mapped onto immutable, versioned (`v1`) synthetic dictionaries with length-safe uniqueness suffixes.
5. **Loopback-Only Hardened Studio (Slice 4):** Embed static React 19 + Tailwind v4 assets served by `node:http` on `127.0.0.1` with `#fragment` CSPRNG session token, `Host`/`Origin`/CSP guards, and zero external telemetry.

## Complexity & Scale Profile

- **Time Complexity:** `O(V log V + E)` schema planning; `O(sum ceil(|S_t| / B))` batched DB round-trips; `O(|S| * C)` streaming transform.
- **Space Complexity:** `O(V + E)` graph + `O(|S| * avgPkBytes)` Stage 1 key index + `O(B * avgRowBytes)` Stage 2 streaming buffer (`< 256 MB` RSS target at 250k rows).
- **Failure Modes & Mitigations:**
  - Non-nullable, non-deferrable cycles: fail fast with `CYCLE_UNBREAKABLE` diagnostics (unless dialect supports `DEFERRABLE` or user opts into `disable-fk-checks`).
  - Runaway downward graph expansion: bounded by `maxDepth`, `defaultChildLimit`, `maxRowsPerTable`, `maxTotalRows`, and `nullify` edge cutoffs.
  - Abort or crash mid-export: `AbortSignal` propagation, transaction rollback, and atomic `.tmp` rename.
- **Security / Privacy Impact:** Enforces read-only sources, zero credentials in `graftdb.yaml` or browser storage, structured Filter AST preventing SQLi, and loopback-only Studio guards.

## Consequences

### Positive

- 100% referential integrity at every SQL statement without superuser privileges across SQLite, PostgreSQL, MySQL, Prisma, and Drizzle.
- Byte-for-byte deterministic anonymized seeds across runs, machines, and dependency upgrades.
- Pure `@graftdb/core` enables fast, deterministic unit tests without Docker.

### Trade-offs & Costs

- Two-stage execution issues two passes of PK-indexed queries, trading modest query overhead for strict RI, bounded memory, and canonical output ordering.
- Built-in synthetic dictionaries require curating a small versioned wordlist instead of inheriting Faker locales.

## Alternatives Rejected

- **Single-Pass Row Streaming:** Cannot enforce caps safely without risking dangling FKs or buffering full row payloads.
- **Global FK Disable (`session_replication_role = replica`):** Requires superuser privileges unavailable on managed cloud databases and hides real RI bugs.
- **`@faker-js/faker` Seeded Globally:** Large dependency footprint, order-dependent determinism, and drift across minor upgrades.
- **Raw SQL `WHERE` Strings in `graftdb.yaml`:** Unacceptable SQL injection and mutation vector for Git-shared configs.
