# GraftDB

**Stop downloading 200 GB prod dumps, leaking customer PII, or maintaining brittle `seed.ts` scripts.**

GraftDB pulls **small, referentially intact, deterministically anonymized database subsets** from **SQLite, PostgreSQL, or MySQL 8+** directly on your machine — breaking circular foreign keys automatically, preserving cross-table joins, generating streaming **Prisma / Drizzle** seeds, and verifying **zero PII leaks** in CI.

[![CI](https://github.com/ductinhkzz/graftdb/actions/workflows/ci.yml/badge.svg)](https://github.com/ductinhkzz/graftdb/actions/workflows/ci.yml)
[![Live Studio Demo](https://img.shields.io/badge/Live%20Demo-GraftDB%20Studio-10b981?logo=githubpages&logoColor=white)](https://ductinhkzz.github.io/graftdb/)
[![npm version](https://img.shields.io/npm/v/%40ghost-alpha%2Fgraftdb.svg?color=cb3837&logo=npm)](https://www.npmjs.com/package/@ghost-alpha/graftdb)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7.1%20strict-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Knip: Zero Dead Code](https://img.shields.io/badge/knip-zero%20dead%20code-f59e0b.svg)](./knip.json)

![GraftDB Studio — interactive FK DAG, cyclic edge resolution, and live side-by-side PII preview](./docs/assets/studio-preview.png)

**[Try the Interactive GraftDB Studio Demo in your browser →](https://ductinhkzz.github.io/graftdb/)** _(no install, zero backend — explore cyclic FK resolution, live PII preview & deterministic pulls across PostgreSQL, MySQL 8+ & SQLite)_

---

## Why Developers Switch to GraftDB

| Capability                                           | `pg_dump` + manual script | Hand-written `seed.ts` | Cloud DB branching SaaS |           **GraftDB**           |
| :--------------------------------------------------- | :-----------------------: | :--------------------: | :---------------------: | :-----------------------------: |
| **100% local-first (zero cloud upload)**             |            Yes            |          Yes           |           No            |             **Yes**             |
| **No superuser / `DISABLE TRIGGER ALL` needed**      |            No             |          Yes           |         Depends         |             **Yes**             |
| **Auto-breaks circular FKs (`orgs ↔ users`)**        |            No             |         Manual         |           N/A           | **Yes (2-phase NULL → UPDATE)** |
| **Deterministic PII preserving FK joins & `UNIQUE`** |        Custom code        |       Fake data        |      Extra config       |   **Yes (DSU + HMAC-SHA256)**   |
| **Zero-drift Prisma / Drizzle streaming seeds**      |            No             |     Manual (rots)      |           No            |  **Yes (`--format ts-seed`)**   |
| **Built-in CI leak gate (canary + SHA-256 check)**   |            No             |           No           |          Rare           |   **Yes (`graftdb verify`)**    |
| **Visual graph + live Raw vs Anonymized preview**    |            No             |           No           |       Web console       |   **Yes (`graftdb studio`)**    |

---

## Real-World Use Cases (Try Them in 5 Seconds)

All three recipes run completely offline using built-in synthetic fixtures — clone, build, and execute right now:

### 1. Reproduce a Production Customer Bug in Seconds (Without PII)

> **Pain:** Tenant #7 hits a billing bug (`status = 'failed'`). You can't dump 20 tenants with real emails and phone numbers to your laptop.

```bash
pnpm run demo:bug-repro
```

- **Measured result:** Shrinks a 20-tenant SaaS DB (`1,620 rows / 64.0 KB`) to **only tenant #7's failed orders + full FK closure (`13 rows / 2.3 KB` — 96.4% smaller)** in **9 ms**.
- Breaks `organizations ↔ users` cycle cleanly (`PRAGMA foreign_key_check = 0 violations`), anonymizes `vip.user31@tenant7.example` → `jacob.robinson.7056d28169@fixture.test`, and passes `0/1 PII canaries`.

### 2. Zero-Maintenance Prisma / Drizzle CI Seeds + Automated Leak Gate

> **Pain:** Hand-written `prisma/seed.ts` scripts break after every migration and create flaky E2E tests.

```bash
pnpm run demo:ci-seed
```

- **Measured result:** Generates a streaming `seed.ts` + `data/*.jsonl` + `manifest.json` across two independent runs with **identical SHA-256 (`7025eebfea95069f…`)** — byte-for-byte deterministic CI seeds, zero PII leaks.
- Wire straight into GitHub Actions using the reusable [`action.yml`](./action.yml) to block PII regressions on every PR:

```yaml
- name: Generate deterministic seed & verify zero PII leaks
  uses: ductinhkzz/graftdb@v0.2.0
  env:
    GRAFTDB_SOURCE_URL: ${{ secrets.STAGING_READONLY_URL }}
    GRAFTDB_SECRET: ${{ secrets.GRAFTDB_SEED_KEY }}
  with:
    config: ./graftdb.yaml
    format: ts-seed
    framework: prisma
    out: ./prisma-seed
    canaries: |
      known.qa@internal.example
```

### 3. Give AI Coding Agents a PII-Free Local Database Sandbox

> **Pain:** Letting MCP tools or coding agents query staging/prod risks leaking real customer emails, names, phones, and IPs into prompts.

```bash
pnpm run demo:ai-sandbox
```

- **Measured result:** Produces a standalone SQLite sandbox certified safe by `graftdb verify --kind sqlite` (`0` FK violations, `0` duplicate unique keys, **`0/1` PII canaries**).

### 4. Visually Inspect Cycles, Targets & Live PII Rules (`graftdb studio`)

> **Pain:** Editing giant YAML configs blind when debugging a 200-table schema with hidden cycles and PII columns.

```bash
npx @ghost-alpha/graftdb studio --db ./app.sqlite --config ./graftdb.yaml
```

- Binds strictly to `127.0.0.1`, uses a memory-only 256-bit `#token=` → `X-GraftDB-Token` header (`timingSafeEqual`), renders the topological FK DAG, highlights cyclic SCCs & deferred edges, previews real **Raw vs Anonymized** rows side by side, and saves comment-preserving `graftdb.yaml`.

---

## Measured Benchmark Evidence

Full methodology, scaling curves (`50 → 1,000` tables, `10k → 250k` rows), and reproduction commands in **[BENCHMARKS.md](./BENCHMARKS.md)** (Node `v26.13.0`, Apple M1 Pro, real `postgres:17-alpine` container):

| Evidence Suite                                       | Measured Result                                                                            |
| :--------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| **Full 250k dump vs. 5% bug-repro subset**           | **88.3% smaller** (`29.54 MB → 3.46 MB`) · **7.4× faster** (`1,346 ms → 182 ms`)           |
| **250,000-row SQLite pull + HMAC-SHA256 + SQL dump** | **185,801 rows/s** (`1,346 ms`; standalone peak RSS **252.7 MB**)                          |
| **Live PostgreSQL 17 (50,000 cyclic-FK rows)**       | **152,316 rows/s** (`328 ms`, `REPEATABLE READ READ ONLY` + `pg-cursor`, **0 canaries**)   |
| **Live MySQL 8.4 (50,000 cyclic-FK rows)**           | **131,018 rows/s** (`382 ms`, `CONSISTENT SNAPSHOT` + keyset paging, **0 canaries**)       |
| **1,000-table cyclic schema planning + PII scan**    | **8.95 ms** (70 cyclic SCCs, iterative Tarjan + MinHeap Kahn + DSU)                        |
| **Cross-run determinism (50,000 rows × 2 runs)**     | **IDENTICAL SHA-256** (`4f0cbebf0235aa4dc0528aab6144c31fb380f9765efd1405dd5c7c370a6dfc1d`) |

---

## Quickstart (5 Commands)

Requires **Node.js >= 22.5.0** (contributors running local repo demos can run `pnpm install && pnpm check`).

```bash
# 0. Generate a starter secret-free graftdb.yaml from SQLite, PostgreSQL, or MySQL
export GRAFTDB_SOURCE_URL="mysql://user:pass@localhost:3306/app"
npx @ghost-alpha/graftdb init --db-env GRAFTDB_SOURCE_URL --sample --out ./graftdb.yaml

# 1. Inspect SQLite, PostgreSQL, or MySQL (read-only; env vars keep secrets out of shell history)
npx @ghost-alpha/graftdb inspect --db-env GRAFTDB_SOURCE_URL --sample

# 2. Pull a subset (sql | jsonl | ts-seed | sqlite | postgres | mysql)
export GRAFTDB_SECRET="replace-with-local-dev-secret"
npx @ghost-alpha/graftdb pull --db ./app.sqlite --out ./seed.sql --format sql --target orders:50 --include-ddl

# 3. Verify RI, unique constraints, PII canaries & SHA-256 determinism
npx @ghost-alpha/graftdb verify --kind sql --target ./seed.sql --canary "real.user@example.test"

# 4. Open local-first Visual Studio (127.0.0.1 only)
npx @ghost-alpha/graftdb studio --db ./app.sqlite --config ./graftdb.yaml
```

---

## Architecture & Engineering Standards

```mermaid
flowchart LR
  C["@ghost-alpha/graftdb-contracts<br/>(Zod, Schema IR, Filter AST)"]
  CORE["@ghost-alpha/graftdb-core<br/>(Pure Engine: Tarjan, Kahn, DSU,<br/>Two-Stage Subsetter, HMAC PII)"]
  ADAPT["@ghost-alpha/graftdb-adapters<br/>(SQLite, PostgreSQL, MySQL 8+, Sinks,<br/>Verifiers, YAML Config, Spill)"]
  CLI["apps/cli (@ghost-alpha/graftdb)<br/>(init | inspect | pull | verify | studio)"]
  UI["apps/studio (@ghost-alpha/graftdb-studio)<br/>(React 19, Tailwind v4, shadcn v4,<br/>@xyflow/react SPA)"]

  C --> CORE
  CORE --> ADAPT
  ADAPT --> CLI
  C --> UI
  UI <-->|"Loopback HTTP/SSE + X-GraftDB-Token"| CLI
```

- **Zero-Bypass Strict Toolchain:** TypeScript 7 (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), `oxlint --deny-warnings`, `oxfmt`, and **`knip`** (`includeEntryExports: true`, zero ignore lists).
- **Zero UI Runtime Bloat in CLI:** `apps/cli` has zero React/Vite runtime dependencies and serves prebuilt static assets from `apps/cli/dist/studio-ui`.
- **Monorepo Layout:** `packages/{contracts,core,adapters}`, `apps/{cli,studio}`, `examples/`, `docs/adr/`, `BENCHMARKS.md`, `ARCHITECTURE.md`, `SECURITY.md`, `CHANGELOG.md`, `graftdb.example.yaml`.

## License

MIT © Ghost Alpha
