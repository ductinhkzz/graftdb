# GraftDB

**Stop downloading 200 GB prod dumps, leaking customer PII, or maintaining brittle `seed.ts` scripts.**

GraftDB pulls **small, referentially intact, deterministically anonymized database subsets** from **SQLite, PostgreSQL, or MySQL 8+** directly on your machine — breaking circular foreign keys automatically, preserving cross-table joins, generating streaming **Prisma / Drizzle** seeds, and verifying **zero PII leaks** in CI.

[![CI](https://github.com/ductinhkzz/graftdb/actions/workflows/ci.yml/badge.svg)](https://github.com/ductinhkzz/graftdb/actions/workflows/ci.yml)
[![Live Studio Demo](https://img.shields.io/badge/Live%20Demo-GraftDB%20Studio-10b981?logo=githubpages&logoColor=white)](https://ductinhkzz.github.io/graftdb/)
[![npm version](https://img.shields.io/npm/v/%40ghost-alpha%2Fgraftdb.svg?color=cb3837&logo=npm)](https://www.npmjs.com/package/@ghost-alpha/graftdb)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20.11](https://img.shields.io/badge/node-%3E%3D20.11-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7.1%20strict-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Knip: Zero Dead Code](https://img.shields.io/badge/knip-zero%20dead%20code-f59e0b.svg)](./knip.json)

![GraftDB Studio — interactive FK DAG, cyclic edge resolution, and live side-by-side PII preview](./docs/assets/studio-preview.png)

**[Try the Interactive GraftDB Studio Demo in your browser →](https://ductinhkzz.github.io/graftdb/)** _(no install, zero backend — explore cyclic FK resolution, live PII preview & deterministic pulls across PostgreSQL, MySQL 8+ & SQLite)_

---

## Why Developers Switch to GraftDB

| Capability                                    | Snaplet _(Sunset)_ | Neosync _(Archived)_ | Greenmask _(Go)_ | `pg_anon` _(PG ext)_ |  Cloud Branching _(Neon/Supabase)_   |           **GraftDB**           |
| :-------------------------------------------- | :----------------: | :------------------: | :--------------: | :------------------: | :----------------------------------: | :-----------------------------: |
| **Maintenance status**                        |     Shut down      |  Read-only archive   |      Active      |        Active        |            Active (SaaS)             |  **Active (MIT, local-first)**  |
| **Databases**                                 |         PG         |  PG / MySQL / Mongo  | PG (MySQL beta)  |       PG only        |           Vendor-locked PG           |  **PG 17 · MySQL 8+ · SQLite**  |
| **No superuser / no infra server**            |     Cloud/CLI      | No (Docker/Temporal) |  Yes (1 binary)  |  No (ext/superuser)  |              Cloud only              |   **Yes (1 read-only conn)**    |
| **FK-intact subsetting + auto cycle break**   |        Yes         |       Partial        |  Yes (PG dump)   |          No          | Anonymized branches (PG/Neon-locked) | **Yes (2-phase NULL → UPDATE)** |
| **Cross-dialect PG/MySQL → SQLite sandbox**   |         No         |          No          |        No        |          No          |                  No                  |   **Yes (`--format sqlite`)**   |
| **JSON/JSONB nested path masking**            |      Partial       |         Yes          |       Yes        |         Yes          |                  No                  |      **Yes (`json_mask`)**      |
| **Visual DAG + client-side schema import**    |     Web (dead)     |  Web (heavy stack)   |        No        |          No          |            Schema viewer             |  **Yes (Zero-backend Studio)**  |
| **Auto-wired Prisma / Drizzle seeds**         |      Partial       |          No          |        No        |          No          |                  No                  |   **Yes (`--prisma-schema`)**   |
| **AI agent safe MCP server (verified 0-PII)** |         No         |          No          |        No        |          No          |            Unmasked risk             |     **Yes (`graftdb mcp`)**     |
| **CI canary + SHA-256 leak gate**             |         No         |       Partial        |     Partial      |          No          |                  No                  |   **Yes (`graftdb verify`)**    |

> **Honest note:** If you exclusively run PostgreSQL and want a single Go binary wrapping `pg_dump`/`pg_restore`, [Greenmask](https://github.com/GreenmaskIO/greenmask) is an excellent tool. GraftDB focuses on the **multi-dialect (PG + MySQL 8+ + SQLite), local-first JS/TS & AI-agent workflow**: visual cyclic-FK Studio, zero-glue Prisma/Drizzle seeds, Supabase `auth`+`public` preset, portable PG/MySQL → SQLite sandboxes, and a verified PII-free MCP server.

---

## Real-World Use Cases (Try Them Instantly — Zero Clone Required)

Run the built-in offline demo with cyclic FKs (`organizations ↔ users`) and synthetic SaaS PII right now:

```bash
# Instant end-to-end pull + anonymize + verify demo (no repo clone, no DB setup)
npx @ghost-alpha/graftdb demo

# Launch interactive Visual Studio on the built-in demo DB
npx @ghost-alpha/graftdb studio
```

You can also clone the repo to run the three standalone recipe scripts:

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
  uses: ductinhkzz/graftdb@v0.4.0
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

### 3. Give AI Coding Agents a Verified PII-Free Database (`graftdb mcp`)

> **Pain:** Letting MCP tools or coding agents query staging/prod risks leaking real customer emails, names, phones, and nested JSONB PII into prompts.

```bash
# Connect Claude Code / Cursor / Codex to a verified PII-free local SQLite sandbox
claude mcp add graftdb -- npx @ghost-alpha/graftdb mcp --config ./graftdb.yaml

# Or try the MCP server immediately with zero setup
npx @ghost-alpha/graftdb mcp --demo
```

- Exposes `graftdb_schema_graph` (metadata only), `graftdb_refresh_sandbox` (pulls from **PostgreSQL, MySQL, or SQLite** into a local SQLite sandbox and **refuses to expose it unless FK + unique + canary verification passes**), and `graftdb_query_sandbox` (strictly read-only SQLite authorizer blocking writes, `ATTACH`, and multi-statements).
- Also available directly as a CLI recipe:

```bash
pnpm run demo:ai-sandbox
```

### 4. Zero-Secret PR PII Drift Gate, Drizzle & Supabase Trigger-Safe Seeds

```bash
# Zero-secret CI PR gate against Prisma schema (single file or multi-file dir) or SQL migrations
npx @ghost-alpha/graftdb diff --config ./graftdb.yaml --schema-file ./prisma/schema.prisma --format markdown

# Auto-configure public + auth schemas, virtual FK (profiles -> auth.users), JSONB masking, and onConflict: do-nothing
npx @ghost-alpha/graftdb init --db-env DATABASE_URL --preset supabase --out ./graftdb.yaml

# Export a self-contained PostgreSQL or MySQL SQL dump (schemas, enums, tables, PKs, UNIQUEs, FKs)
npx @ghost-alpha/graftdb pull --config ./graftdb.yaml --format sql --include-ddl --on-conflict do-nothing --out ./seed.sql

# Export a 2 MB PII-free SQLite sandbox directly from PostgreSQL or MySQL with rich --where filters
npx @ghost-alpha/graftdb pull --config ./graftdb.yaml --format sqlite --where "email ILIKE '%@acme.com' AND status NOT IN ('draft')" --skip-pkless --out ./sandbox.sqlite --truncate

# Drop-in Prisma seeds (single or multi-file prisma/schema/) & zero-glue Drizzle seeds
npx @ghost-alpha/graftdb pull --config ./graftdb.yaml --format ts-seed --framework prisma --out ./prisma-seed
npx @ghost-alpha/graftdb pull --config ./graftdb.yaml --format ts-seed --framework drizzle --out ./drizzle-seed
# In your seed script: await seedDrizzleClient(db, schema, { skipDuplicates: true });
```

Use the GitHub Action in zero-secret PR mode:

```yaml
- name: Gate PR migrations for unmasked PII
  uses: ductinhkzz/graftdb@v0.4.0
  with:
    command: diff
    config: ./graftdb.yaml
    schema-file: ./prisma/schema.prisma
```

### 5. Visually Inspect Cycles, Targets & Live PII Rules (`graftdb studio`)

> **Pain:** Editing giant YAML configs blind when debugging a 200-table schema with hidden cycles and PII columns.

```bash
npx @ghost-alpha/graftdb studio
```

- Auto-loads `./graftdb.yaml`, `.env` (`DATABASE_URL`), or launches the built-in synthetic demo DB.
- Binds strictly to `127.0.0.1`, exchanges `#token=` into an `HttpOnly; SameSite=Strict` session cookie for seamless reloads, renders the topological FK DAG, highlights cyclic SCCs & deferred edges, previews real **Raw vs Anonymized** rows side by side, and saves comment-preserving `graftdb.yaml`.
- In the hosted browser demo, click **Paste Schema** to drop in your own `schema.prisma` or `CREATE TABLE` SQL DDL and analyze FK cycles & PII risks **100% client-side**.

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

Requires **Node.js >= 20.11.0** for PostgreSQL/MySQL and static schema checks (local SQLite engine requires **Node.js >= 22.13.0** for built-in `node:sqlite`). Contributors running local repo demos can run `pnpm install && pnpm check`.

```bash
# 0. Generate a starter secret-free graftdb.yaml from SQLite, PostgreSQL, or MySQL
export GRAFTDB_SOURCE_URL="mysql://user:pass@localhost:3306/app"
npx @ghost-alpha/graftdb init --db-env GRAFTDB_SOURCE_URL --sample --out ./graftdb.yaml

# 1. Inspect SQLite, PostgreSQL, or MySQL (read-only; env vars keep secrets out of shell history)
npx @ghost-alpha/graftdb inspect --db-env GRAFTDB_SOURCE_URL --sample

# 1b. Gate PRs in CI when migrations add uncovered PII columns or leave stale rules
npx @ghost-alpha/graftdb diff --config ./graftdb.yaml --db-env GRAFTDB_SOURCE_URL

# 2. Pull a subset (sql | jsonl | ts-seed | sqlite | postgres | mysql) with --where, --truncate & --progress
export GRAFTDB_SECRET="replace-with-local-dev-secret"
npx @ghost-alpha/graftdb pull --db ./app.sqlite --out ./seed.sql --format sql --target orders:50 --where "status = 'failed'" --include-ddl --progress

# 3. Verify RI, unique constraints, PII canaries & SHA-256 determinism
npx @ghost-alpha/graftdb verify --kind sql --target ./seed.sql --canary-file ./canaries.txt

# 4. Open local-first Visual Studio (127.0.0.1 only; auto-detects ./graftdb.yaml, .env, or demo DB)
npx @ghost-alpha/graftdb studio
```

### Guides, Docker & Production Examples

- **Docker / In-VPC Runner (`ghcr.io/ductinhkzz/graftdb`):** [In-VPC / Bastion Anonymizer Pattern](./docs/in-vpc-anonymizer.md)
- **Migration Guides:** [Migrating from Snaplet](./docs/migrate-from-snaplet.md) · [Migrating from Neosync](./docs/migrate-from-neosync.md)
- **Production PostgreSQL 17 + Prisma Example:** [examples/04-postgres-prisma-docker](./examples/04-postgres-prisma-docker/README.md) (multi-schema `auth`+`public`, `JSONB`, `text[]`, `NUMERIC`, `GENERATED ALWAYS AS IDENTITY`, partitioned table, cyclic FK)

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
