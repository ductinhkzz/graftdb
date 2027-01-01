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

## Releasing

Releases are fully automated via GitHub Actions using **npm Trusted Publishing (OIDC + cryptographic provenance)** — no long-lived `NPM_TOKEN` secret is required.

1. Update [CHANGELOG.md](./CHANGELOG.md) with the new `## [X.Y.Z]` section and commit it to `main`.
2. Bump all workspace manifests, verify `pnpm check`, commit, and tag in one command:
   ```bash
   pnpm run release <patch|minor|major|X.Y.Z>
   git push origin main vX.Y.Z
   ```
   _(Pass `--dry-run` to preview, or `--push` to push `main` and the tag automatically.)_
3. Pushing a `v*.*.*` tag triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml), which verifies tag/manifest parity, runs `pnpm check`, packs and smoke-tests all four tarballs, publishes them idempotently to npm with `--provenance`, and creates/updates the GitHub Release with `SHA256SUMS.txt`.
