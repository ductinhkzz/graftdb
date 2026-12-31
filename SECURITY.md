# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability (such as SQL injection, credential leakage, symlink escape, or read-only bypass), please report it responsibly via GitHub Security Advisories rather than opening a public issue.

## Security Design Invariants

### Database & Config Safety

- **Read-only source access:** Introspection and extraction adapters open source databases in read-only mode (`default_transaction_read_only=on` / `REPEATABLE READ READ ONLY` on PostgreSQL; read-only snapshot transactions on SQLite).
- **No credentials in config files:** `graftdb.yaml` accepts environment variable names only (`sourceEnv`, `targetEnv`, `secretEnv`); inline connection URIs and raw secrets are rejected on both load and atomic save (`0o600`).
- **URL credential redaction:** PostgreSQL URLs redact both userinfo passwords and sensitive query parameters (`password`, `sslpassword`, `sslkey`, `token`, `secret`) before surfacing errors.
- **Target overwrite & loopback guards:** `direct-sqlite` checks canonical `(dev, ino)` identity (catching symlinks) to prevent overwriting the source DB; `direct-postgres` normalizes loopback aliases (`localhost`, `127.0.0.1`, `[::1]`) and blocks remote targets unless `--allow-remote-target` is explicitly passed.
- **Structured Filter AST & identifier quoting:** No raw SQL `WHERE` strings are accepted. Dynamic queries allowlist table/column identifiers against introspected metadata, escape identifiers per dialect, and parameterize all values.

### Local-First Visual Studio (`graftdb studio`)

- **Loopback-only binding:** HTTP server binds strictly to `127.0.0.1`.
- **Memory-only 256-bit session auth:** CSPRNG token is delivered once in the startup URL fragment (`#token=<hex>`), stripped via `history.replaceState`, held strictly in JavaScript memory (never `localStorage`, `sessionStorage`, or cookies), and verified via `crypto.timingSafeEqual` on the `X-GraftDB-Token` header. Query-string token authentication is rejected.
- **DNS rebinding & CSRF defense:** Strict `Host` allowlist (`127.0.0.1:<port>` / `localhost:<port>`), strict `Origin` check on mutating requests, and `Sec-Fetch-Site` validation (`same-origin` / `none`).
- **Browser & transport hardening:** Strict CSP (`default-src 'self'`, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on `/api/*`, and `1 MiB` request body limit (`413`).
- **Symlink & path traversal containment:** `realpathSync` containment guards both static asset serving (`403`) and pull output paths (`400`, walking up to the deepest existing ancestor before `mkdir`). `manifest.json` file entries in `jsonl` verification apply the same traversal guard.

### Zero Telemetry

- GraftDB runs 100% locally and makes zero outbound network requests.
