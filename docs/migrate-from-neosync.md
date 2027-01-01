# Migrating from Neosync to GraftDB

With the Neosync repository archived, teams running Temporal + Kubernetes just to anonymize staging or local databases can simplify to a single stateless CLI/container (`@ghost-alpha/graftdb` / `ghcr.io/ductinhkzz/graftdb`).

## Architecture Comparison

| Concern                            | Neosync (Archived)                           | GraftDB                                                         |
| :--------------------------------- | :------------------------------------------- | :-------------------------------------------------------------- |
| Runtime footprint                  | Control plane + Worker + Temporal + Postgres | Single stateless CLI or Alpine Docker image                     |
| Subsetting                         | Graph subsetter                              | Two-stage pinned-snapshot subsetter + Tarjan/Kahn cycle breaker |
| Referential integrity across joins | FK propagation                               | DSU FK-equivalence HMAC-SHA256 domain keys (`min(maxLength)`)   |
| Determinism across CI runs         | Job-dependent                                | Byte-for-byte identical SHA-256 outputs                         |
| Local dev / AI agent sandbox       | Remote DB target required                    | Cross-dialect `PG/MySQL → SQLite` + built-in `graftdb mcp`      |
| Schema drift & leak gates          | UI review                                    | `graftdb diff` + `graftdb verify` + reusable `action.yml`       |

## Transformer Mapping

| Neosync Transformer                                                 | GraftDB `pii:` Transformer                           |
| :------------------------------------------------------------------ | :--------------------------------------------------- |
| `generate_email` / `transform_email`                                | `email`                                              |
| `generate_first_name` / `generate_last_name` / `generate_full_name` | `first_name` / `last_name` / `full_name`             |
| `generate_e164_phone_number`                                        | `phone`                                              |
| `generate_street_address` / `generate_city` / `generate_zipcode`    | `street_address` / `city` / `postal_code`            |
| `transform_int64` / `transform_float64`                             | `number_jitter`                                      |
| `transform_string` (fixed/redacted)                                 | `redact` or `constant`                               |
| `transform_javascript` (JSON fields)                                | `json_mask` (`$.path`, `$.items[*].field`, `$..key`) |
| `null` / `passthrough`                                              | `nullify` / `preserve`                               |

## Migration Steps

1. **Generate a baseline config** from your source PostgreSQL or MySQL read replica:

   ```bash
   export GRAFTDB_SOURCE_URL="postgres://readonly:pass@replica:5432/app"
   npx @ghost-alpha/graftdb init --db-env GRAFTDB_SOURCE_URL --sample --out ./graftdb.yaml
   ```

2. **Enforce the schema drift gate in CI** so migrations adding PII columns fail PR review:

   ```bash
   npx @ghost-alpha/graftdb diff --config ./graftdb.yaml --db-env GRAFTDB_SOURCE_URL
   ```

3. **Run in your VPC or CI runner** using the official container (`ghcr.io/ductinhkzz/graftdb`)—see [In-VPC / Bastion Anonymizer Pattern](./in-vpc-anonymizer.md)—and verify outputs with `graftdb verify --canary-file ./canaries.txt`.
