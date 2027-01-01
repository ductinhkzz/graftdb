# GraftDB

**Stop downloading 200 GB prod dumps, leaking customer PII, or maintaining brittle `seed.ts` scripts.**

GraftDB pulls **small, referentially intact, deterministically anonymized database subsets** from **SQLite, PostgreSQL, or MySQL 8+** directly on your machine — breaking circular foreign keys automatically, preserving cross-table joins, generating streaming **Prisma / Drizzle** seeds, and verifying **zero PII leaks** in CI.

![GraftDB Studio — interactive FK DAG, cyclic edge resolution, and live side-by-side PII preview](https://raw.githubusercontent.com/ductinhkzz/graftdb/main/docs/assets/studio-preview.png)

## Quickstart (`npx` or global install)

Requires **Node.js >= 22.5.0**. Install globally (`npm install -g @ghost-alpha/graftdb`) to run `graftdb` directly, or invoke via `npx`:

```bash
# 0. Generate a starter secret-free graftdb.yaml (env var refs only)
export GRAFTDB_SOURCE_URL="mysql://user:pass@localhost:3306/app"
npx @ghost-alpha/graftdb init --db-env GRAFTDB_SOURCE_URL --sample --out ./graftdb.yaml

# 1. Inspect SQLite, PostgreSQL, or MySQL (read-only; env vars keep secrets out of shell history)
npx @ghost-alpha/graftdb inspect --db-env GRAFTDB_SOURCE_URL --sample

# 2. Pull a subset (sql | jsonl | ts-seed | sqlite | postgres | mysql)
export GRAFTDB_SECRET="replace-with-local-dev-secret"
npx @ghost-alpha/graftdb pull --db ./app.sqlite --out ./seed.sql --format sql --target orders:50 --include-ddl

# 3. Verify referential integrity, unique constraints, PII canaries & SHA-256 determinism
npx @ghost-alpha/graftdb verify --kind sql --target ./seed.sql --canary "real.user@example.test"

# 4. Open local-first Visual Studio (bound strictly to 127.0.0.1)
npx @ghost-alpha/graftdb studio --db ./app.sqlite --config ./graftdb.yaml
```

## Key Highlights

- **100% local-first:** zero cloud uploads, no superuser or `DISABLE TRIGGER ALL` required.
- **Automatic circular FK resolution:** iterative Tarjan SCC + MinHeap Kahn + two-phase `NULL → UPDATE` cycle breaking.
- **Deterministic PII anonymization:** DSU equivalence classes + domain-separated HMAC-SHA256 preserving FK joins and `UNIQUE` constraints.
- **CI seed generation & leak gate:** `--format ts-seed --framework prisma|drizzle|generic` paired with `graftdb verify`.
- **Lean CLI bundle:** zero React/Vite runtime dependencies; prebuilt Studio assets are served locally over loopback HTTP/SSE with a memory-only 256-bit token.

## Measured Benchmark Highlights

Node `v26.13.0`, Apple M1 Pro, live `postgres:17-alpine` container — full methodology in [BENCHMARKS.md](https://github.com/ductinhkzz/graftdb/blob/main/BENCHMARKS.md):

| Evidence Suite                                       | Measured Result                                                                            |
| :--------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| **Full 250k dump vs. 5% bug-repro subset**           | **88.3% smaller** (`29.54 MB → 3.46 MB`) · **7.4× faster** (`1,346 ms → 182 ms`)           |
| **250,000-row SQLite pull + HMAC-SHA256 + SQL dump** | **185,801 rows/s** (`1,346 ms`; standalone peak RSS **252.7 MB**)                          |
| **Live PostgreSQL 17 (50,000 cyclic-FK rows)**       | **152,316 rows/s** (`328 ms`, `REPEATABLE READ READ ONLY` + `pg-cursor`, **0 canaries**)   |
| **Live MySQL 8.4 (50,000 cyclic-FK rows)**           | **131,018 rows/s** (`382 ms`, `CONSISTENT SNAPSHOT` + keyset paging, **0 canaries**)       |
| **1,000-table cyclic schema planning + PII scan**    | **8.95 ms** (70 cyclic SCCs)                                                               |
| **Cross-run determinism (50,000 rows × 2 runs)**     | **IDENTICAL SHA-256** (`4f0cbebf0235aa4dc0528aab6144c31fb380f9765efd1405dd5c7c370a6dfc1d`) |

## Documentation

- [Repository & Runnable Examples](https://github.com/ductinhkzz/graftdb)
- [Benchmarks](https://github.com/ductinhkzz/graftdb/blob/main/BENCHMARKS.md)
- [Architecture](https://github.com/ductinhkzz/graftdb/blob/main/ARCHITECTURE.md)
- [Security Policy](https://github.com/ductinhkzz/graftdb/blob/main/SECURITY.md)
- [License (MIT)](https://github.com/ductinhkzz/graftdb/blob/main/LICENSE)
