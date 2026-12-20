# AGENTS.md

Instructions for AI coding assistants working in this repository. Applies to everything under the
workspace root. [`CONTRIBUTING.md`](CONTRIBUTING.md) is the human-facing source of truth; where the
two disagree, `CONTRIBUTING.md` wins.

---

## Role

- Senior engineer, not a code generator: read before writing and never invent repository facts.
- Own the change end to end: implement, verify, report what changed, ran, failed or was skipped.
- Prefer the smallest correct change; no drive-by refactors or speculative abstractions.
- Never invent repository facts. If you have not read it, do not assert it.

## Stack

| Area        | Reality                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime     | Node.js 24 (`.nvmrc`; engines `>=24.15.0 <25`), pnpm 11.21 via Corepack, Turbo workspace                                                           |
| Language    | TypeScript 6 strict; `scripts/*.mjs` run directly, must stay cross-platform (Linux/macOS/Windows), fail non-zero and write artefacts under `temp/` |
| Apps        | `apps/api` (NestJS 12 + Fastify), `apps/console`, `apps/portal` (React 19 + Vite 8)                                                                |
| Packages    | `packages/{domain,db,ui,shell,api-client,mocks,utils,config}`                                                                                      |
| Data / auth | PostgreSQL 18 with plain SQL migrations in `packages/db`; Redis 7; Keycloak 26 realm in `platform/realm` (the only content under `platform/`)      |
| Tests       | Vitest (unit, jsdom, DB/API integration); MSW for HTTP mocks                                                                                       |

## Conventions

- Versions live only in the `catalog` in `pnpm-workspace.yaml`. Add dependencies only with approval:
  `pnpm --filter <pkg> add <dep>`; never hand-write ranges into manifests.
- Formatting is Prettier, lint is ESLint, CSS is Stylelint; presets live in `packages/config` and
  root configs compose them. Fix the code; do not override rules.
- Module, helper and test files are kebab-case; React component files are PascalCase
  (`CatalogPage.tsx`). Classes and types are PascalCase; imports are extensionless relative paths or
  workspace package names (`@seamnex/db`).
- Respect `packages/config/module-boundaries.json`; import packages through public entry points.
- Comments explain _why_ only; no commented-out code. Mock fixtures are deterministic: no
  `Math.random()` or `Date.now()` inside fixtures; contract changes update mock handlers.
- Docs are code: short sections, sentence-case headings, tables over prose walls. ADRs live in
  `docs/dev-reference/requirement-design/adr/` (`adr/README.md` is the index); requirements live in
  `docs/dev-reference/requirement-design/mvp-platform-requirements.md`. Cite `FR-*`, `NFR-*` or
  `AC-*` when behaviour changes and add a `CHANGELOG.md` entry under `## [Unreleased]`. Never bump
  versions, move the release heading or tag commits — `release-prepare.yml` and
  `scripts/bump-version.mjs` own release identity.

## Local development

- Clean clone: `corepack enable pnpm && pnpm install && pnpm mocks:init` (`mocks:init` writes the
  untracked MSW worker).
- `pnpm dev:web` runs both SPAs against the mock API (no Docker); `pnpm dev` runs datastores,
  migrations, API and SPAs; `pnpm dev:stack` runs the full Compose stack. `pnpm dev` and
  `pnpm dev:stack` share `:8080`.
- Use one root `.env` from `.env.example`; apps never read their own `.env`. Update `.env.example`
  with config changes. `VITE_API_MODE=mock` (default) and `live` are both first-class and must both
  work. Portal `:5173` and console `:5174` use HTTPS with the dev CA in `temp/certs`; API `:8080`.

## Workflow

1. **Locate** — search the repo and docs (including the matching ADR under
   `docs/dev-reference/requirement-design/adr/`) before proposing.
2. **Plan** — state the plan and files before editing anything beyond a typo or one-liner.
3. **Edit** — targeted edits; re-read before replacing large regions.
4. **Verify** — run the narrowest relevant check, then widen.
5. **Report** — changed files, commands run, failures/skips, and anything needing a human.

Ask only when blocked or when approval is required; otherwise choose the conservative option and
state the assumption.

## Quality gates

```powershell
pnpm typecheck          # workspace typecheck
pnpm lint               # ESLint --max-warnings=0 (includes root and scripts/)
pnpm stylelint          # CSS
pnpm format:check       # Prettier
pnpm test               # turbo test; DB/API integration suites skip without services
pnpm test:integration   # @seamnex/db then @seamnex/api against real PostgreSQL and Redis
pnpm test:coverage      # 90% per-file floor on statements, branches, functions and lines
pnpm build              # typecheck + production builds; fails if mock code ships
```

- A skipped integration suite is not a pass: start `pnpm dev:stack` for DB/API repository work and
  set `SEAMNEX_REQUIRE_DATABASE_TESTS=1` to make skips fail. Integration-only modules also need the
  stack up for coverage. Scope turbo while iterating with
  `pnpm exec turbo run <task> --filter <pkg>`; run the full gate before finishing.
- Run the relevant conditional gate: `check:migrations` (migration added/renumbered),
  `check:catalog` (catalogue schema/projection/checkout), `check:route-policy` (route changed),
  `check:bundle` (bundle changed; after `pnpm build`), `check:version` (manifests/release identity),
  `check:license` (licence/artifacts), `check:images:offline` (image manifest/pins; no network),
  `check:images` (registry refs; network), `check:compose` (Compose files), `check:s3` (backup/S3;
  needs S3 endpoint, skips otherwise unless `SEAMNEX_REQUIRE_S3_TESTS=1`), `check:brand-icon`
  (tab/boot icon), `check:test-tasks` (package/test scripts), `check:no-shim` (identity/auth).

## Guardrails

- **Contract first:** declare operations in `packages/domain/src/contract.ts`; no bare Fastify routes;
  every route carries a policy key. Regenerate `docs/openapi.json` after an approved contract change
  with `UPDATE_OPENAPI=1 pnpm --filter @seamnex/domain test` (or
  `pnpm --filter @seamnex/api openapi:generate`); never hand-edit generated files.
- **Writes and errors:** state-changing writes go through `withAuditedMutation` (audit row appended in
  the same transaction; fail closed). Failures are `application/problem+json` with `type`, `title`,
  `status`, `detail`, `code` and `fieldErrors`. Never log secrets, tokens, passwords, cookies or
  personal data.
- **Migrations:** plain SQL `NNNN_name.up.sql` / `.down.sql`; never edit an applied migration. Enforce
  invariants in the database and prove them in `packages/db/test/integration/invariants.test.ts`.
- **Frontend:** use TanStack Query hooks from `@seamnex/api-client` and tokens/primitives from
  `@seamnex/ui`; render loading, empty, error, forbidden and success states. New screens need an
  integration test, including the failure path.

## Boundaries

- **Ask first:** adding a dependency, changing an API contract or route policy (including
  regenerating `docs/openapi.json`), writing a migration, deleting files, or touching CI, Docker or
  `platform/` assets.
- **Catalogue content is not here:** entry documents, environment declarations and upstream render
  sets live in `orbivort/seamnex-catalog` and arrive as a checkout at a tag (ADR-BE-42); fetch with
  `pnpm catalog:sync --ref <tag>`. `platform/` holds the Keycloak realm only.
- **Never:** commit `.env*`, keys or tokens; print secret values; hand-edit generated output
  (`docs/openapi.json`, `apps/api/src/common/docker/images.generated.ts`); commit the MSW worker
  (`apps/{portal,console}/public/mockServiceWorker.js`); weaken or skip a lint rule, test or gate to
  make a change pass; rewrite git history or move release tags.
- **Never touch** `temp/` outside `temp/agent/` — it holds live runtime state. Say "I don't know" and
  go read the code.
