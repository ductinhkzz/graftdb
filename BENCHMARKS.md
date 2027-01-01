# GraftDB Benchmarks & Hard Evidence

Every number below was measured directly by running `apps/cli/scripts/benchmark.mjs` against real SQLite databases (`node:sqlite`), a live **PostgreSQL 17** container (`postgres:17-alpine`), and a live **MySQL 8.4** container (`mysql:8.4`). No extrapolated or synthetic timing numbers.

## Test Environment

| Component      | Spec                                                     |
| :------------- | :------------------------------------------------------- |
| **Runtime**    | Node.js `v26.13.0`                                       |
| **OS / Arch**  | `darwin-arm64`                                           |
| **CPU**        | Apple M1 Pro (10 cores)                                  |
| **PostgreSQL** | `postgres:17-alpine` (Docker loopback `127.0.0.1:55433`) |
| **MySQL**      | `mysql:8.4` (Docker loopback `127.0.0.1:33306`)          |

## Reproduce Locally

```bash
# Suites 1-4 (SQLite schema scaling, row scaling, 250k vs 5% subset, determinism)
pnpm run bench

# Optional Suite 5 (Live PostgreSQL 17 50,000-row cyclic-FK pull)
docker run -d --rm --name graftdb-bench-pg \
  -e POSTGRES_USER=graftdb -e POSTGRES_PASSWORD=graftdb -e POSTGRES_DB=graftdb_bench \
  -p 127.0.0.1:55433:5432 postgres:17-alpine

GRAFTDB_BENCH_PG_URL="postgres://graftdb:graftdb@127.0.0.1:55433/graftdb_bench" \
  node apps/cli/scripts/benchmark.mjs

docker rm -f graftdb-bench-pg

# Optional Suite 6 (Live MySQL 8.4 50,000-row cyclic-FK pull)
docker run -d --rm --name graftdb-bench-mysql \
  -e MYSQL_ROOT_PASSWORD=graftpass -e MYSQL_DATABASE=graftdb_bench \
  -p 127.0.0.1:33306:3306 mysql:8.4

GRAFTDB_BENCH_MYSQL_URL="mysql://root:graftpass@127.0.0.1:33306/graftdb_bench?allowPublicKeyRetrieval=true" \
  node apps/cli/scripts/benchmark.mjs --no-assert

docker rm -f graftdb-bench-mysql
```

---

## 1. Schema Complexity Scaling (Graph Planning + PII Classification)

Synthesizes schemas with 5% mutually cyclic 2-table SCCs, 2% self-referential FK tables, multi-hop FK chains, and PII columns (`email`, `full_name`, `phone`, `ip_address`). Runs canonical graph construction, iterative **Tarjan SCC**, **MinHeap Kahn topological sort**, **two-phase cycle breaking**, **DSU FK equivalence classes**, and **heuristic PII classification**.

|    Tables | Cyclic SCCs | PII Findings |  Total Time |
| --------: | ----------: | -----------: | ----------: |
|    **50** |           3 |           19 | **1.99 ms** |
|   **200** |          14 |           78 | **2.40 ms** |
|   **500** |          35 |          195 | **6.38 ms** |
| **1,000** |          70 |          390 | **8.95 ms** |

Zero recursion stack risk: Tarjan SCC and DFS reachability use explicit iterative stacks.

---

## 2. SQLite Row Volume Scaling (End-to-End Pull + HMAC-SHA256 + Streaming SQL)

Four interrelated tables (`orgs ↔ users` cyclic nullable FK, `orders`, `order_items`) with deterministic domain-separated HMAC-SHA256 anonymization on `email`, `full_name`, `phone`, and `ip_address`.

| Dataset  | Total Rows | Duration |     Throughput | Dump Size | Process Peak RSS\* | Verification             |
| :------- | ---------: | -------: | -------------: | --------: | -----------------: | :----------------------- |
| **10k**  |     10,000 |    95 ms | 105,026 rows/s |   1.14 MB |           135.5 MB | `RI PASS` · `0` canaries |
| **50k**  |     50,000 |   252 ms | 198,167 rows/s |   5.76 MB |           188.2 MB | —                        |
| **100k** |    100,000 |   479 ms | 208,691 rows/s |  11.57 MB |           240.2 MB | —                        |
| **250k** |    250,000 | 1,346 ms | 185,801 rows/s |  29.54 MB |           303.4 MB | —                        |

\*In the single-process sequential multi-run script above, RSS reflects the cumulative V8 high-water mark after seeding and running `10k → 50k → 100k → 250k` back to back. In an isolated standalone **250,000-row** pull process (`pnpm run bench` single-250k run), peak RSS was **252.7 MB** (`1,445 ms`, **173,000 rows/s**, after optimizing Stage 1 closure tracking from `Map<EncodedTupleKey, CellValue[]>` to `Set<EncodedTupleKey>`, saving **43.2 MB** from the earlier `295.9 MB` high-water mark).

---

## 3. Full 250k Dump vs. Targeted 5% Bug-Repro Subset

Same 250,000-row SQLite database (`orgs ↔ users`, `orders`, `order_items`), pulling either all rows or a targeted 5% sample of `order_items` (`7,500` root rows expanded upward through mandatory FK closure to keep referential integrity 100% intact):

| Mode               | Rows Exported |   Duration | SQL Dump Size | Reduction / Speedup             |
| :----------------- | ------------: | ---------: | ------------: | :------------------------------ |
| **Full 250k Dump** |       250,000 |   1,346 ms |      29.54 MB | Baseline                        |
| **5% Subset**      |        25,964 | **182 ms** |   **3.46 MB** | **88.3% smaller · 7.4× faster** |

In the runnable SaaS bug-repro demo (`pnpm run demo:bug-repro`), isolating one failing tenant out of 20 tenants reduced the database from **1,620 rows (64.0 KB)** to **13 rows (2.3 KB — 96.4% smaller)** in **9 ms** with **0 FK violations** and **0 PII leaks**.

---

## 4. Cross-Run Determinism (50,000 Rows × 2 Independent Runs)

| Workload               | Run A & B SHA-256                                                  | Match         |
| :--------------------- | :----------------------------------------------------------------- | :------------ |
| **50,000 SQLite rows** | `4f0cbebf0235aa4dc0528aab6144c31fb380f9765efd1405dd5c7c370a6dfc1d` | **IDENTICAL** |

---

## 5. Live PostgreSQL 17 Benchmark (50,000 Rows)

Real ephemeral `postgres:17-alpine` container (`orgs ↔ users` with `DEFERRABLE` cycle, `orders`, `order_items`). Executed via `PostgresSourceAdapter` (`REPEATABLE READ READ ONLY` snapshot + server-side `pg-cursor` streaming) → `SqlDumpSink` (PostgreSQL dialect with Phase 2 deferred updates and `setval()` sequence resets).

| Engine            | Total Rows |   Duration |         Throughput | Dump Size | Canary Scan    | SHA-256                 |
| :---------------- | ---------: | ---------: | -----------------: | --------: | :------------- | :---------------------- |
| **PostgreSQL 17** |     50,000 | **328 ms** | **152,316 rows/s** |   6.19 MB | **0 canaries** | `875a3ebdc812…103eb082` |

---

## 6. Live MySQL 8.4 Benchmark (50,000 Rows)

Real ephemeral `mysql:8.4` container (`orgs ↔ users` cyclic FK, `orders`, `order_items`). Executed via `MysqlSourceAdapter` (`REPEATABLE READ WITH CONSISTENT SNAPSHOT` + O(N) keyset paging) → `SqlDumpSink` (MySQL dialect with Phase 2 deferred updates and unqualified single-DB table names).

| Engine        | Total Rows |   Duration |         Throughput | Dump Size | Canary Scan    | SHA-256                 |
| :------------ | ---------: | ---------: | -----------------: | --------: | :------------- | :---------------------- |
| **MySQL 8.4** |     50,000 | **382 ms** | **131,018 rows/s** |   5.76 MB | **0 canaries** | `65b313e16c08…34ddb1c1` |

---

## Honest Scope & Limitations

- These benchmarks use local loopback databases (`node:sqlite`, Docker `postgres:17-alpine`, and Docker `mysql:8.4` on Apple M1 Pro). Over a WAN connection to a remote staging RDS instance, throughput will be network-bound rather than CPU-bound.
- Studio UI is local-first (`127.0.0.1`) and designed for developer workstations, not multi-tenant hosted deployment.
- **Stage 1 key closure** keeps compact encoded primary keys (`Set<EncodedTupleKey>`) in memory so Stage 2 can export in canonical deterministic order; schemas pulling tens of millions of unique keys into a single subset should use `caps.maxTotalRows` or targeted `where` filters.
