# In-VPC / Bastion Anonymizer Pattern

In regulated teams (SOC 2, HIPAA, GDPR, ISO 27001), **developer laptops are never allowed to connect directly to production databases**—even with read-only credentials.

GraftDB is designed to run cleanly as a stateless container inside your private VPC, bastion host, Kubernetes CronJob, or private CI runner so **raw PII never leaves the production boundary**.

## Architecture

```mermaid
flowchart LR
  Prod[("Production Read Replica\n(Private VPC)")]
  Runner["GraftDB Container\n(ghcr.io/ductinhkzz/graftdb)\nRead-only + HMAC Secret"]
  Gate["Automated Gates\n1. graftdb diff (no new PII)\n2. graftdb verify (0 canaries)"]
  Store[("Encrypted Artifact Store\nS3 / GCS / GH Artifacts")]
  Dev["Developer Laptop\n& AI Coding Agents"]

  Prod -->|"REPEATABLE READ\nREAD ONLY"| Runner
  Runner --> Gate
  Gate -->|"PASS (SHA-256 signed)"| Store
  Store -->|"Sanitized .sqlite / .sql / seed.ts"| Dev
```

## Step-by-Step Runbook

### 1. Gate PRs before migrations merge (`graftdb diff`)

Add `graftdb diff` to your pull-request workflow against a staging or migrated schema DB. Any newly introduced PII column not covered by `graftdb.yaml` fails the build (`exit 1`) and prints ready-to-paste YAML rules:

```bash
docker run --rm \
  -e GRAFTDB_SOURCE_URL \
  -v "$PWD:/work:ro" \
  ghcr.io/ductinhkzz/graftdb:latest \
  diff --config /work/graftdb.yaml --db-env GRAFTDB_SOURCE_URL --min-confidence medium
```

### 2. Pull a sanitized, deterministic sandbox inside the VPC

```bash
docker run --rm \
  -e GRAFTDB_SOURCE_URL \
  -e GRAFTDB_SECRET \
  -v "$PWD:/work" \
  ghcr.io/ductinhkzz/graftdb:latest \
  pull \
  --config /work/graftdb.yaml \
  --db-env GRAFTDB_SOURCE_URL \
  --format sqlite \
  --out /work/dev-sandbox.sqlite \
  --progress
```

Key safety guarantees inside the VPC:

- **PostgreSQL (PgBouncer-safe):** Every introspection and snapshot connection uses transaction-scoped `BEGIN READ ONLY` + `SET LOCAL statement_timeout`, with zero session-level `options` flags that break transaction pooling.
- **MySQL 8+:** Enforces `SET SESSION TRANSACTION READ ONLY` and `MAX_EXECUTION_TIME` (safely ignored on MariaDB).
- **Secret separation:** `graftdb.yaml` stores only environment variable names (`sourceEnv`, `secretEnv`)—never plaintext credentials or HMAC keys.
- **Non-root container:** The official image runs as `USER node` on Alpine with zero build toolchains.

### 3. Verify zero canary leaks before publishing the artifact

Keep canary strings in a `0o600` file so plaintext PII never enters process `argv` or CI logs:

```bash
docker run --rm \
  -v "$PWD:/work:ro" \
  ghcr.io/ductinhkzz/graftdb:latest \
  verify \
  --kind sqlite \
  --target /work/dev-sandbox.sqlite \
  --canary-file /work/canaries.txt \
  --expected-sha256 "$EXPECTED_SHA256"
```

### 4. Publish the sanitized artifact

Only after `verify` exits `0`, upload `/work/dev-sandbox.sqlite` (or `prisma-seed/`) to S3/GCS/GitHub Artifacts with short TTL lifecycle policies. Developers download the pre-verified artifact with **zero access to production URLs or `GRAFTDB_SECRET`**.
