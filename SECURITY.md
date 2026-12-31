# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability (such as SQL injection, credential leakage, or read-only bypass), please report it responsibly via GitHub Security Advisories rather than opening a public issue.

## Security Design Invariants

- **Read-only source access:** Introspection and extraction adapters open source databases in read-only mode.
- **No credentials in config files:** `graftdb.yaml` accepts environment variable names only (`sourceEnv`, `targetEnv`, `secretEnv`); inline connection URIs and secrets are rejected by schema validation.
- **Structured Filter AST:** No raw SQL `WHERE` strings are accepted in configuration files.
- **Allowlisted & quoted identifiers:** Dynamic inspection queries validate table and column names against introspected schema metadata and escape every identifier.
- **Zero telemetry:** GraftDB runs 100% locally and makes no outbound network requests.
