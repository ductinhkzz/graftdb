# Migrating from Snaplet to GraftDB

Following Snaplet's sunset, teams using Snaplet snapshots, `@snaplet/seed`, or Supabase copy workflows need a deterministic, actively maintained local-first replacement. GraftDB covers those workflows without hosted cloud lock-in.

## Feature Mapping

| Snaplet Workflow                       | GraftDB Equivalent                                                                       |
| :------------------------------------- | :--------------------------------------------------------------------------------------- |
| `snaplet config setup`                 | `graftdb init --db-env GRAFTDB_SOURCE_URL --sample`                                      |
| Supabase `auth` + `public` setup       | `graftdb init --preset supabase --db-env GRAFTDB_SOURCE_URL`                             |
| `snaplet snapshot capture --data-only` | `graftdb pull --config ./graftdb.yaml --format sql`                                      |
| Local SQLite copy for tests / agents   | `graftdb pull --config ./graftdb.yaml --format sqlite --out ./dev.sqlite`                |
| `@snaplet/seed` (Prisma / Drizzle)     | `graftdb pull --format ts-seed --framework prisma` (auto-reads `./prisma/schema.prisma`) |
| `transform` JSONB metadata             | `transformer: json_mask` with `jsonPaths` (`$.email`, `$..phone`, `$.items[*].name`)     |
| Subset filters                         | `where: "status = 'active' AND org_id = 42"` in YAML or CLI `--where`                    |
| CI schema drift check                  | `graftdb diff --config ./graftdb.yaml --db-env STAGING_URL`                              |
| Leak verification gate                 | `graftdb verify --kind <kind> --target <path> --canary-file ./canaries.txt`              |

## 3-Step Migration

### 1. Generate `graftdb.yaml`

For Supabase projects:

```bash
export GRAFTDB_SOURCE_URL="postgres://readonly_user:pass@host:5432/postgres"
npx @ghost-alpha/graftdb init --preset supabase --db-env GRAFTDB_SOURCE_URL --sample --out ./graftdb.yaml
```

This configures `schemas: [public, auth]`, wires a virtual FK from `public.profiles` to `auth.users`, masks `raw_user_meta_data` and `identity_data` via `json_mask`, and sets a deterministic dev bcrypt hash (`constant`) on `auth.users.encrypted_password`.

For standard PostgreSQL, MySQL, or SQLite apps:

```bash
npx @ghost-alpha/graftdb init --db-env GRAFTDB_SOURCE_URL --sample --out ./graftdb.yaml
```

### 2. Translate Custom Transforms to `pii:` Rules

```yaml
pii:
  - table: auth.users
    column: email
    transformer: email
  - table: auth.users
    column: encrypted_password
    transformer: constant
    value: '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'
  - table: auth.users
    column: raw_user_meta_data
    transformer: json_mask
    jsonPaths:
      - path: '$.full_name'
        transformer: full_name
      - path: '$..email'
        transformer: email
```

### 3. Pull, Verify, and Wire CI

```bash
export GRAFTDB_SECRET="your-team-hmac-secret"

# Option A: Drop-in Prisma seed script (auto-detects ./prisma/schema.prisma)
npx @ghost-alpha/graftdb pull --config ./graftdb.yaml --format ts-seed --framework prisma --out ./prisma-seed --progress

# Option B: Portable local SQLite sandbox from PostgreSQL/MySQL
npx @ghost-alpha/graftdb pull --config ./graftdb.yaml --format sqlite --out ./dev.sqlite --progress

# Verify zero PII leaks + drift gate
npx @ghost-alpha/graftdb verify --kind sqlite --target ./dev.sqlite --canary-file ./canaries.txt
npx @ghost-alpha/graftdb diff --config ./graftdb.yaml --db-env GRAFTDB_SOURCE_URL
```
