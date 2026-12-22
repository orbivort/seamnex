# Contributing to Seamnex

**Applies to:** the whole repository · **Owner:** platform maintainers · **Last reviewed:** 2026-12-21

Contributions are welcome, with one limit: external code is not accepted yet
(§ [Licensing](#licensing)). This document covers what CI and review enforce: proposing work, branch
and commit conventions, pull-request content, coding standards and releases. Setup and day-to-day
commands live in [`README.md`](README.md).

If something here is wrong or stale, open an issue; a documentation defect is fixed like any other.

## Before you start

| Topic                  | Where                                                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Code of conduct        | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — applies to issues, pull requests, reviews and every project space.   |
| Security reports       | [`SECURITY.md`](SECURITY.md) — **never** a public issue. A public report exposes every self-hosted install.       |
| Licence                | [`LICENSE`](LICENSE) — GPL-3.0-only, and pinning is deliberate: the GPL-3.0 §14 "or later" option is not granted. |
| Third-party components | [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) — read before adding a dependency.                             |

**Open an issue before code is written.** With outside code closed, the useful contribution today is an
issue: a defect with reproduction steps, a specification, or a scoped change proposal. Scope agreed
in an issue is cheaper than a pull request that licensing rules out.

## Licensing

Seamnex is distributed under `GPL-3.0-only` — version 3 only, not "or any later version": the GPL-3.0
§14 option to relicense under a later version is deliberately withheld. Every dependency inherits its
own terms, so read [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) before touching a `package.json`.

**No inbound grant.** External code contributions are not accepted at present. There is no CLA and none
is planned, so a patch from outside the project cannot be merged. The useful contribution is an issue
(§ [Before you start](#before-you-start)). Copyright stays with Orbivort.

## Set up and run

Prerequisites, installation and the full command list are in [`README.md`](README.md). The short
version:

```bash
corepack enable pnpm
pnpm install          # required before any test, dev server or build
pnpm mocks:init       # generates the untracked MSW worker; required on a clean clone
pnpm dev:web          # both SPAs; the fastest inner loop
```

- **One env file.** The repository-root `.env`, written from [`.env.example`](.env.example) on first
  run. An `.env` inside an app is never read.
- **Mock or live.** Both are first-class. `.env.example` sets `VITE_API_MODE=live` (against
  `apps/api`); set `mock` for the deterministic in-browser MSW platform. Production builds are always
  live and `--mode demo` builds are always mock.
- **Ports.** Portal `:5173` and console `:5174` over **HTTPS** (a leaf from the development CA in
  `temp/certs`; trust `temp/certs/dev-ca.crt` once, see `packages/config/vite/dev-cert.ts`), API `:8080`
  plain HTTP behind the Vite proxy. If a native PostgreSQL holds `5432`, move the container with
  `SEAMNEX_PG_HOST_PORT` and update `DATABASE_URL`.
- **Cross-platform.** Scripts are plain Node and run on Linux, macOS and Windows in CI; bash-only
  syntax is a defect.

### Where code goes

```text
apps/       portal (end users) · console (operators) · api (control plane)
packages/   domain (contract, state machines) · db (SQL) · mocks · api-client · shell · ui · utils · config
docker/     development and production stacks, web image, Traefik, observability, ACME test fixture
platform/   Keycloak realm
scripts/    cross-platform Node scripts
docs/       operations runbooks and OpenAPI document
```

Imports flow one way: `domain` → `mocks` / `api-client` → `apps`, with `utils`, `ui` and `shell`
shared beneath them. Lint enforces the rules from `packages/config/module-boundaries.json`, and every
package is consumed through its public entry point.

## Quality gates

Run the gates your change can affect before asking for review. CI runs the same commands.

| Command                 | Checks                                                              |
| ----------------------- | ------------------------------------------------------------------- |
| `pnpm typecheck`        | `tsc --noEmit` for every package and app                            |
| `pnpm lint`             | ESLint flat config, including module boundaries and `scripts/`      |
| `pnpm stylelint`        | Stylelint on every CSS file                                         |
| `pnpm format:check`     | Prettier; fix with `pnpm format`, never by hand                     |
| `pnpm test`             | Vitest: unit, jsdom app, API and database suites                    |
| `pnpm test:coverage`    | The same suites with the 90 % per-file floor on all four metrics    |
| `pnpm test:integration` | `@seamnex/db` then `@seamnex/api` against real PostgreSQL and Redis |
| `pnpm build`            | Typecheck, then production builds; fails if mock code ships         |

Change-specific gates:

| Command                     | Run when                                                                |
| --------------------------- | ----------------------------------------------------------------------- |
| `pnpm check:migrations`     | a migration was added or renumbered                                     |
| `pnpm check:catalog`        | catalogue schema, projection or checkout changed (needs a checkout)     |
| `pnpm check:route-policy`   | a route was added or changed                                            |
| `pnpm check:bundle`         | first-load size changed (after `pnpm build`)                            |
| `pnpm check:version`        | manifests or release identity changed                                   |
| `pnpm check:license`        | any licence declaration or distributed artefact                         |
| `pnpm check:images:offline` | `docker/images.json`, a scanner default or the generated module changed |
| `pnpm check:images`         | a container image reference changed (needs network)                     |
| `pnpm check:compose`        | a Compose file changed                                                  |
| `pnpm check:s3`             | backup or S3 code changed                                               |
| `pnpm check:brand-icon`     | tab or boot icon changed                                                |
| `pnpm check:test-tasks`     | package or test scripts changed                                         |
| `pnpm check:no-shim`        | identity or authentication code changed                                 |

Notes:

- Integration suites skip with a message when PostgreSQL or Redis is unreachable; a skip is not a pass.
  Run `pnpm dev:stack` first if you changed `packages/db` or an API repository. Set
  `SEAMNEX_REQUIRE_DATABASE_TESTS=1` to make skips fail.
- Scope turbo while iterating: `pnpm exec turbo run lint --filter @seamnex/console`. Run the full
  command before opening the pull request.
- The OpenAPI document is generated, never edited by hand. Regenerate and commit `docs/openapi.json`
  with the contract change:

  ```bash
  UPDATE_OPENAPI=1 pnpm --filter @seamnex/domain test              # bash
  ```

  ```powershell
  $env:UPDATE_OPENAPI='1'; pnpm --filter @seamnex/domain test      # PowerShell
  ```

## Reporting a bug

Use the **Bug report** form (`.github/ISSUE_TEMPLATE/bug_report.yml`) and fill in every required
field. A reproducible report contains:

- the affected component and the commit (`git rev-parse --short HEAD`) or release tag;
- the API mode, `mock` or `live`;
- the shortest reliable reproduction, including URL parameters that change behaviour (`?role=`,
  `?scenario=`, `?latency=`), the identity used and any prerequisite state;
- expected and actual behaviour stated separately;
- evidence — logs, screenshots or an HTTP transcript, with secrets and personal data redacted;
- impact: who is blocked and how badly.

Never report a vulnerability publicly ([`SECURITY.md`](SECURITY.md)); never paste production data,
records, tokens or live credentials. One defect per issue; search open and closed issues first.
Reports without a reproduction are labelled `needs-info` and closed after 30 days of silence.

## Proposing a feature

Use the **Feature request** form (`.github/ISSUE_TEMPLATE/feature_request.yml`), state the problem
before the solution, and make acceptance criteria testable. Anything changing the wire contract, the
database schema, the authorisation matrix or a deployment default needs an issue and a design note
before implementation, and usually an ADR.

Proposals are assessed on requirement fit, architecture fit, testability and maintenance cost. A
declined proposal states the reason.

## Branches and commits

Work on a branch, never directly on `main`:

```text
<type>/<short-kebab-slug>
<type>/<issue-number>-<short-kebab-slug>     # when an issue exists
```

Commits follow [Conventional Commits](https://www.conventionalcommits.org/). The type drives release
notes, and the subject survives into `main` because pull requests are squash-merged.

| Type       | Use for                                         |
| ---------- | ----------------------------------------------- |
| `feat`     | A user-visible capability                       |
| `fix`      | A defect fix                                    |
| `docs`     | Documentation, ADRs, runbooks                   |
| `refactor` | Restructuring with no behaviour change          |
| `perf`     | A performance improvement, with its measurement |
| `test`     | Tests only, no production change                |
| `build`    | Build system, bundling, packaging, container    |
| `ci`       | Workflows, release automation, CI configuration |
| `chore`    | Housekeeping and dependency bumps               |
| `style`    | Formatting only, no code change                 |
| `revert`   | Reverting a commit; name the hash in the body   |

Branches reuse the vocabulary (`feat/console-drift-badge`, `fix/142-instance-busy-409`): lowercase
letters, digits and hyphens only; no personal names; one concern per branch; rebase on `main` rather
than merging it in. Delete the branch after merge.

```text
<type>(<scope>): <subject>

<body>

<footer>
```

- **Scope** is a workspace name (`portal`, `console`, `api`, `domain`, `db`, `mocks`, `api-client`,
  `shell`, `ui`, `utils`, `config`) or an area (`docker`, `scripts`, `docs`, `deps`, `release`). Omit it
  only for a repository-wide change.
- **Subject** — imperative mood, lowercase after the colon, no trailing full stop, 72 characters or
  fewer. Describe the effect: `fix(api): reject an empty Idempotency-Key`, not `changes to the request
pipeline`.
- **Body** — why it changed and what was wrong before; wrap at 72 columns after a blank line. Name a
  rejected trade-off or a deliberate follow-up.
- **Footer** — `Closes #142` or `Refs #143`; `Refs: ADR-BE-18` when a decision is recorded.

Mark a breaking change with `!` and a footer stating the migration path:

```text
feat(domain)!: require a policy key on every mounted route

BREAKING CHANGE: a route without a policy key now fails at boot instead of
at first request. Add the key in packages/domain/src/contract.ts.
```

History carries a few legacy types (`doc:`, `config:`). Use the table for new commits; do not rewrite
history to normalise old ones.

## Pull requests

Maintainers only, while § [Licensing](#licensing) keeps outside code closed. Fill in the template
(`.github/pull_request_template.md`) rather than replacing it with free text.

**Before opening:** rebase on `main`; confirm `pnpm install --frozen-lockfile` is clean; run the affected
gates plus `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm format:check`; regenerate
`docs/openapi.json` if the contract changed; remove debugging output, commented-out code and anything
under `temp/`.

**Open a draft** while direction is still open. **The description carries** what changed and why (linked
with `Closes #<number>`), the exact commands ran plus the manual path for untested surfaces, before and
after evidence at desktop and 390 px for visual changes, risk and rollback for auth, the PDP, secrets,
migrations, backups or release automation, and excluded follow-ups.

**Size.** Aim for roughly 400 lines. Land a larger change as a green sequence (migration, repository,
endpoint, screen); a mechanical change is its own pull request.

**While in review**, push follow-up commits — the merge squashes anyway. Do not force-push a branch
under active review without saying so.

## Coding standards

The build enforces most of this; the rest is judgement.

### TypeScript

- Strict mode everywhere: no `as any`, no widened config, no `@ts-expect-error` without a note saying
  what removes it.
- Parse untrusted input at the boundary (Zod); do not assert it in the middle.
- Model states as unions and state machines; instance, break-glass and workflow transitions live in
  `packages/domain`.
- No dependency without a reason. Shared versions live in the workspace `catalog:`; add with
  `pnpm --filter <pkg> add <name>` and never hand-write a range into a manifest.

### React and the SPAs

- Function components and hooks only. Use TanStack Query hooks from `@seamnex/api-client`, one query
  key factory, no ad-hoc `fetch` in a component.
- Every screen renders loading, empty, error, forbidden and success states. Failures normalise into a
  `ProblemDetail` so they can be rendered.
- Do not copy server state into `useState`; invalidate through the query key.
- Test what the user sees. A new screen brings an integration test against its own MSW server, failure
  path included.
- Routes stay lazy-loaded. Console screens are declared in `apps/console/src/routes.ts`; update the
  traceability metadata in `packages/domain/src/routes.ts` with their requirement references.

### API (`apps/api`, NestJS on Fastify)

- Declare operations in `packages/domain/src/contract.ts`; never add a bare Fastify route.
- Authorisation is decided by the PDP. Every mounted route carries a policy key; `pnpm check:route-policy`
  fails otherwise.
- State-changing writes go through `withAuditedMutation`: the audit row is appended in the same
  transaction, and a failing append refuses the change.
- Failures are `application/problem+json` with `type`, `title`, `status`, `detail`, `code` and
  `fieldErrors`. Long operations return `202` with a job id.
- Never log a secret, token, password, session cookie or personal-data field. Repositories own SQL; a
  module does not query another module's table.

### Database and migrations

- Plain SQL pairs: `NNNN_name.up.sql` and `NNNN_name.down.sql`. A missing down file or a numbering gap
  fails `pnpm check:migrations`.
- Never edit an applied migration; add a new one.
- Invariants belong in the database (constraint, trigger, partial unique index) and are proven by a
  write that must fail in `packages/db/test/integration/invariants.test.ts`. An invariant enforced only
  in application code is not an invariant.

### Contract, mocks and scripts

- `packages/domain/src/contract.ts` is the single source; `docs/openapi.json` is generated from it and
  committed with it. A wire change is a review event — say which operations changed shape and why.
- A `ui` operation keeps a hook consumer; a test fails when the last one disappears. Declare
  `conditional` only where concurrency applies and `204` only for an operation with no body.
- Mocks are deterministic: no `Math.random()`, no `Date.now()` inside a fixture. Timestamps are offsets
  from the single load-time clock. A contract change lands in the mock handlers in the same pull
  request; a new scenario is reset-clean.
- Scripts are cross-platform Node, fail loudly with a non-zero exit code, and write local artefacts to
  `temp/`.

### Styling and accessibility

- Tailwind tokens and primitives in `packages/ui` come first; a one-off colour, spacing value or font
  size is a design-system defect.
- Labelled inputs with `aria-describedby`/`aria-errormessage`, visible 2 px focus rings, 24×24 minimum
  targets, status by icon and text rather than colour alone, `aria-live` for job progress,
  `prefers-reduced-motion` respected. Tables use `aria-current`.
- The portal stays usable at 390 px, and the console rail becomes a focus-trapped sheet below 1024 px.

### Documentation

- A behaviour change updates the document that describes it — README, ADRs, runbooks and `.env.example`
  all count as code. Record architectural decisions as ADRs and reference their ids.
- Write for the next reader, who has the repository but not the conversation; prefer a number to an
  adjective.

## Review and merge

- **Automated gates first.** CI runs the quality gates, the Linux/Windows/macOS matrix, schema and audit
  suites, contract parity, and the image build with a Trivy scan. A red required job gets feedback, not
  a merge review.
- **Contribution policy before quality.** A pull request from anyone other than the project owner is
  closed with a pointer to § [Licensing](#licensing) and is not reviewed.
- **Approvals.** One for an ordinary change; two when it touches authentication, the PDP, secrets or
  cryptography, migrations, the audit chain, backup and restore, or the release workflow.
- **First response target: 5 business days.** Review is best-effort; silence is not a rejection.
- **Answer with commits and explanations.** Resolve a thread only when the change or explanation has
  landed. Squash-and-merge turns the pull-request title into the commit subject, so it must be a valid
  Conventional Commit. Delete the branch after merge.
- **Stale pull requests** with no activity for 60 days are closed with a note; rebasing or reopening is
  welcome.

**Definition of done:** a test that fails without the change (or a stated reason plus manual evidence);
every gate green; documentation, `.env.example`, contract and ADRs updated where required; no secret or
personal data in the diff, fixtures or logs; revertable in one commit.

## Releases

Maintainers release; a release is a tag written by the pipeline, never by hand. Contributors do not
bump versions, edit `CHANGELOG.md` or tag anything. The release body is the `## [X.Y.Z]` section of
`CHANGELOG.md`, published with a generated footer (download verification, licence, full-changelog
link); only when no section exists are notes generated from commits since the previous tag.

The tag is the version, and the repository keeps one copy: every manifest, `CONTRACT_DOCUMENT_VERSION`
and the committed `docs/openapi.json` carry the last released version (`0.0.0` before the first
release). `pnpm check:version` fails when the copies disagree, or when a release's `CHANGELOG.md`
section is missing. `scripts/bump-version.mjs X.Y.Z` is the only writer of that copy.

- **Prepare** — run the `release-prepare` workflow from `main` with the version. It opens a
  `release/vX.Y.Z` pull request that updates the manifests, contract constant, regenerated
  `docs/openapi.json` and `CHANGELOG.md` (moving links to `vX.Y.Z`). The version must sort above the
  current one.
- **Merge** — one approval and green gates. Either the release app credential lets the pull request
  start its own `ci.yml`, or `ci.yml` is dispatched on the branch, because a pull request opened with
  `GITHUB_TOKEN` starts neither.
- **Release** — automatic, only for the preparation pull request. Merging it triggers
  `release-auto.yml` only because its branch is `release/vX.Y.Z`; a normal code merge into `main`,
  even one that touched `package.json`, is bypassed. The workflow reads the version with
  `scripts/check-version.mjs --print`, reuses the green `ci.yml` run for that commit (running the
  gates itself when none exists), packages artefacts, builds and pushes both container images to
  GHCR, tags the commit and publishes the release from the `CHANGELOG.md` section.
- **Retry or rehearse** — `release-dispatch.yml` runs the same `release.yml` pipeline: give it a
  version or leave it blank for the tree's version, and set `dry_run` to build without tagging.
  Pushing a `vX.Y.Z` tag runs that pipeline too. Nothing tags by hand.

The container images live at `ghcr.io/orbivort/seamnex` — `seamnex-api` and `seamnex-web` — tagged with
the version, plus the minor line and `latest` on stable releases, for `linux/amd64` and `linux/arm64`
(ADR-BE-47). The release page names them and publishes a `README.md` beside the archives. The release
reads `SEAMNEX_PORTAL_URL` from a repository variable
(`gh variable set SEAMNEX_PORTAL_URL --body 'https://app.<domain>/portal/'`) because
`VITE_PORTAL_URL` is compiled into the console bundle. When the variable is unset, the release warns
and uses the reserved placeholder `https://app.example.com/portal/`, so set the variable before
publishing an image a real host will run. A deployment whose portal answers at another name builds
its own web image; the API image is portable.

"Breaking" is a property of a self-hosted deployment:

| Change   | Bump                        | Examples                                                                                                                   |
| -------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Breaking | MAJOR (MINOR while `0.y.z`) | operation removed or reshaped; a new required variable; a secret or AAD format change; a migration whose `down` loses data |
| Feature  | MINOR                       | new operation, screen, role, deploy target or capability — backward compatible                                             |
| Fix      | PATCH                       | defect, refactor, dependency bump, documentation, performance, accessibility                                               |

A published tag is never moved, deleted or reused; a defective release is followed by `vX.Y.(Z+1)`.
Pre-releases are `vX.Y.Z-rc.N` and publish as pre-releases. Before `1.0.0` a MINOR may break;
`v1.0.0` declares `/api/v1` and the operator-facing configuration stable.

## Questions

- **Using the platform** — open an issue with the question label.
- **Contributing** — ask in the issue or pull request where the work is happening.
- **A security concern** — [`SECURITY.md`](SECURITY.md), privately.
- **A conduct concern** — [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), privately.

If this document and the build disagree, the build is right — report it as a documentation bug.
