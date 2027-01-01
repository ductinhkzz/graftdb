# PostgreSQL 17 + Prisma / Multi-Schema Production Example

This standalone Docker Compose example mirrors real SaaS schemas that commonly break toy subsetters:

- Multi-schema (`auth` + `public`) with a virtual FK (`public.profiles.id → auth.users.id`)
- `email_verified_at TIMESTAMPTZ` (verifies type guards prevent string email overwrites)
- Native PostgreSQL `text[]` arrays (`organizations.tags`)
- Nested `JSONB` metadata (`auth.users.raw_user_meta_data` masked via `json_mask`)
- `NUMERIC(12,2)` monetary jitter (`invoices.amount_usd`)
- `GENERATED ALWAYS AS IDENTITY` & partitioned parent table (`audit_events`)
- Cyclic FK (`organizations.primary_contact_id ↔ profiles.id`)

## Run End-to-End

```bash
cd examples/04-postgres-prisma-docker
docker compose up -d

export GRAFTDB_SOURCE_URL="postgres://postgres:graftdb_local_only@127.0.0.1:5439/saas_app"
export GRAFTDB_SECRET="local-example-hmac-secret-v1"

# 1. Run CI PII drift check against the live PostgreSQL 17 schema
npx @ghost-alpha/graftdb diff --config ./graftdb.yaml

# 2. Export a portable local SQLite sandbox with live progress
npx @ghost-alpha/graftdb pull \
  --config ./graftdb.yaml \
  --format sqlite \
  --out ./dev-sandbox.sqlite \
  --progress

# 3. Export a drop-in Prisma seed script mapped via schema.prisma (@map / @@map / @@id)
npx @ghost-alpha/graftdb pull \
  --config ./graftdb.yaml \
  --format ts-seed \
  --framework prisma \
  --prisma-schema ./schema.prisma \
  --out ./prisma-seed \
  --progress

# 4. Verify zero plaintext PII canaries survived
npx @ghost-alpha/graftdb verify \
  --kind sqlite \
  --target ./dev-sandbox.sqlite \
  --canary "canary.founder@acme-prod.example" \
  --canary "alice.private@personal.example" \
  --canary "real_prod_bcrypt_hash_canary_1" \
  --canary "+15550109999"

# 5. Clean up
docker compose down -v
rm -rf ./dev-sandbox.sqlite ./prisma-seed
```
