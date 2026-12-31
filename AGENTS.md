# Repository Guide (AGENTS.md)

Vendor-neutral architecture and contribution guide for human contributors and coding agents working in this repository.

## Architecture & Dependency Direction

Strict one-way dependencies (zero circular imports):

- `packages/contracts` (`@graftdb/contracts`) — Shared types, Zod schemas, branded IDs, Filter AST, error unions.
- `packages/core` (`@graftdb/core`) — Pure domain logic and consumer-owned ports. **Never import `node:*`, filesystem APIs, database drivers, HTTP servers, or UI frameworks here.**
- `packages/adapters` (`@graftdb/adapters`) — Concrete I/O implementations of core ports (`node:sqlite`, future PostgreSQL/sinks/crypto).
- `apps/cli` (`graftdb`) — Composition root and CLI presentation.

Always import sibling packages through their public package entrypoint (`@graftdb/contracts`, `@graftdb/core`, `@graftdb/adapters`), never deep internal source paths.

## Commands

Requires Node.js >= 22.5.0 and pnpm.

- `pnpm build` — Compile all workspace packages via TypeScript project references (`tsc -b`).
- `pnpm typecheck` — Strict type verification with zero emit.
- `pnpm lint` — Static analysis (`oxlint --deny-warnings`).
- `pnpm format` / `pnpm format:check` — Code formatting (`oxfmt`).
- `pnpm test` — Run all unit and integration tests (`vitest run`).
- `pnpm check` — Full quality gate (`build && typecheck && lint && format:check && test`).

## Strict Engineering Standards

- **Zero bypasses:** Never introduce `@ts-ignore`, `@ts-nocheck`, `as any`, `: any`, unsafe `as unknown as`, blanket lint disables, empty `catch {}`, or `.skip`/`.only` tests. Fix root causes or validate external input as `unknown` with Zod / narrow type guards.
- **Compiler strictness:** Preserve `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, and `noPropertyAccessFromIndexSignature`.
- **Algorithms & bounded memory:** Use `Map`/`Set`/heaps/DSU/iterative traversals over nested linear scans or unbounded recursion. Document non-trivial complexity invariants.
- **Security:** Keep source DB connections read-only, validate all boundary inputs, quote SQL identifiers, parameterize values, and never commit secrets or real PII fixtures (synthetic fixtures only).
- **Commits:** Use Conventional Commits (`feat:`, `fix:`, `refactor:`, `perf:`, `docs:`, `test:`, `chore:`). Run `pnpm check` before committing.
