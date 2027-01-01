# `@ghost-alpha/graftdb-adapters`

SQLite (`node:sqlite`), PostgreSQL (`pg` + `pg-cursor`), and MySQL 8+ / MariaDB (`mysql2/promise`) read-only introspectors, pinned snapshot sessions, streaming export sinks (`sql`, `jsonl`, `ts-seed`, `sqlite`, `postgres`, `mysql`), comment-preserving YAML config writer, disk-backed deferred update spill store, and artifact verifiers for [GraftDB](https://github.com/ductinhkzz/graftdb).

## Install

```bash
npm install @ghost-alpha/graftdb-adapters
```

Requires **Node.js >= 22.5.0**.

For the CLI and local-first Visual Studio, install [`@ghost-alpha/graftdb`](https://www.npmjs.com/package/@ghost-alpha/graftdb) instead:

```bash
npx @ghost-alpha/graftdb --help
```

## Documentation

- [GraftDB Repository](https://github.com/ductinhkzz/graftdb)
- [Security Policy](https://github.com/ductinhkzz/graftdb/blob/main/SECURITY.md)
- [Architecture](https://github.com/ductinhkzz/graftdb/blob/main/ARCHITECTURE.md)
- [License (MIT)](https://github.com/ductinhkzz/graftdb/blob/main/LICENSE)
