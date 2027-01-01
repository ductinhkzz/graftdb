# Contributing to GraftDB

Thank you for contributing to GraftDB.

## Setup

1. Install **Node.js >= 22.5.0** and **pnpm**.
2. Clone the repository and install dependencies:
   ```bash
   pnpm install
   ```
3. Run the full verification gate:
   ```bash
   pnpm check
   ```

## Standards

- Follow the module boundaries in [ARCHITECTURE.md](./ARCHITECTURE.md) and [AGENTS.md](./AGENTS.md).
- Keep `@ghost-alpha/graftdb-core` pure (zero I/O, zero `node:*`, zero database drivers).
- Use synthetic test fixtures only — never commit real databases, credentials, or PII.
- Ship unit or integration tests alongside every behavior change.
- Follow Conventional Commits (`feat:`, `fix:`, `refactor:`, `perf:`, `docs:`, `test:`, `chore:`).
- Ensure `pnpm check` passes cleanly with zero warnings before opening a pull request.
