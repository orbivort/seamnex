# Seamnex

[![CI](https://github.com/orbivort/seamnex/actions/workflows/ci.yml/badge.svg)](https://github.com/orbivort/seamnex/actions/workflows/ci.yml)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue.svg)](LICENSE)

**Your apps. Your host. Your proof.**

Seamnex is the self-hosted **business app operations platform** for small and medium-sized businesses
(SMBs) that run open-source business software without a platform team. It makes a curated portfolio of
business apps accountable: what you approve is what runs, access decisions and changes leave
evidence, cross-app workflows keep credentials with the platform, and recovery is verified rather than
assumed.

Staff get one portal. Their operator gets one console and the record to show who got in, what changed
and that the data can be restored — on hardware the company controls, with no vendor control plane or
mandatory SaaS subscription.

It is not a Docker dashboard. Docker is the substrate; Seamnex is the operating layer around the
business apps: pinned deployment, honest sign-in, brokered workflows and tested recovery.

## Who it is for

- **The accountable operator** — one person, an internal IT generalist or a trusted managed service
  provider (MSP), with no platform team, who deploys, upgrades, controls access, backs up and answers
  for the estate.
- **The owner or manager** who signs off on self-hosting and needs more than a running container: who
  can enter, what changed, and whether a restore works.
- **Staff and department leads** who want one portal for the apps they are entitled to use, with clear
  sign-in labels and no ambiguity about what SSO means.

**Best fit today:** an SMB (roughly 10–250 staff) running at least two business-critical apps, with a
named operator, a Linux host, DNS control and an off-host backup target. See the
[production prerequisites](docs/operations/production.md#prerequisites) before committing.

## What Seamnex makes provable

| Question the operator must answer               | Evidence the platform provides                                                                                                                                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is running, and can we undo a bad upgrade? | Deploy from a tagged catalogue with pinned image digests, pre-start policy checks, pre-flight refusals, a pre-upgrade backup and one-step rollback.                                                                                           |
| Who can enter, and what happened?               | Roles and scopes enforced across the control plane and edge; denials and changes recorded in an append-only, hash-chained audit trail with signed daily anchors; scoped break-glass with a named approver; sign-in guarantees stated plainly. |
| Can this backup actually be restored?           | Backups checked for the files they name; exports carry database dumps and volume archives; restore drills and a gated restore path that requires an authenticated operator.                                                                   |
| How do apps exchange data safely?               | Workflows execute on n8n while credentials stay with the platform broker; writes require authority over every target product; runs keep history, retries and visible failures.                                                                |

## What runs on it

Seamnex ships no apps of its own. The catalogue is not in this repository. It lives in
[`orbivort/seamnex-catalog`](https://github.com/orbivort/seamnex-catalog) and arrives as a tag. The
current catalogue declares eight entries across CRM, marketing, ERP, HR, projects and reporting.

| App         | Used for            | Sign-in guarantee                       |
| ----------- | ------------------- | --------------------------------------- |
| Krayin CRM  | CRM and sales       | Sign-in required · Seamnex auto sign-in |
| Atomic CRM  | CRM and sales       | Sign-in required · Seamnex auto sign-in |
| Mautic      | Marketing and leads | Sign-in required · Seamnex auto sign-in |
| ERPNext     | ERP and operations  | Seamnex SSO                             |
| Dolibarr    | ERP and operations  | Sign-in required · Seamnex auto sign-in |
| OrangeHRM   | HR and people       | Sign-in required · Seamnex auto sign-in |
| OpenProject | Projects and work   | Sign-in required · Seamnex auto sign-in |
| Redash      | Reporting and data  | Sign-in required · Seamnex auto sign-in |

Access to every app is guarded at the platform edge. **Sign-in required · Seamnex auto sign-in** means
the app keeps its own login: where the deployment enables the relay, Seamnex signs the user in
automatically with a platform-managed account. This is never labelled or sold as single sign-on; only
an entry whose sign-in is actually federated says **Seamnex SSO**. Where the relay is not enabled, the
tile says **Sign-in required** and the app's own login is used.

## Quick start

These development commands need Node.js 24, pnpm 11.21 through Corepack, and Docker with Compose v2.

```bash
corepack enable pnpm
pnpm install
pnpm mocks:init   # writes a worker that is not committed
```

Then fetch the catalogue — the platform ships none:

```bash
SEAMNEX_API_TOKEN=<R1 token> pnpm catalog:sync --ref catalog-2026.12.0
```

Without a CLI token, use Catalog → "Sync from source" in the console. By default the catalogue comes
from `github.com/orbivort/seamnex-catalog` and images come from public registries, so a clean host needs
outbound HTTPS. On an air-gapped host, place a checkout at `temp/catalog-repo` and project it locally:

```bash
pnpm db:seed
pnpm catalog:project
```

That path is named by `SEAMNEX_CATALOG_REPO_PATH` and must be writable, because the platform also writes
`instances/` there.

Then pick a mode:

| Command          | What runs                                       | Docker |
| ---------------- | ----------------------------------------------- | ------ |
| `pnpm dev:web`   | Portal and console against a mock API           | No     |
| `pnpm dev`       | Datastores, migrations, API, portal and console | Yes    |
| `pnpm dev:stack` | The whole platform in Compose                   | Yes    |

`pnpm dev` and `pnpm dev:stack` both use port 8080, so pick one; add `--profile observability` to
the stack for metrics and logs. Settings live in the root `.env`, written from `.env.example` on
first run; that file documents every key.

For a host real people will use, the documented operator path is:

```bash
pnpm bootstrap
```

It is safe to run twice, and it does not fetch the catalogue. That install is loopback-only; a host
the internet reaches uses `pnpm bootstrap:production`, which publishes 80/443, issues real certificates
and signs in real accounts. The [production runbook](docs/operations/production.md) lists the full
operator prerequisites: Linux, DNS, host access, an `age` identity kept off-host, and the backup
target.

## Documentation

- [`docs/operations/bootstrap.md`](docs/operations/bootstrap.md) — host install, and what it does
  not do.
- [`docs/operations/production.md`](docs/operations/production.md) — the public deployment: one
  origin, ACME, real identities, and the day-2 commands.
- [`docs/operations/catalog-repo-format.md`](docs/operations/catalog-repo-format.md) — catalogue
  layout and rules.
- [`docs/operations/certificates.md`](docs/operations/certificates.md) — the dev CA and the edge's
  certificate modes.
- [`docs/openapi.json`](docs/openapi.json) — the `/api/v1` OpenAPI document.

## Contributing

Bug reports, specifications and review comments are welcome; external code contributions are not
accepted yet. [`CONTRIBUTING.md`](CONTRIBUTING.md) has the workflow and quality gates,
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) the community standard. Report security issues privately
per [`SECURITY.md`](SECURITY.md) — never in a public issue.

## License

Copyright (C) 2026 Orbivort.

Seamnex is licensed under the **GNU General Public License, version 3** (`GPL-3.0-only`); the full
text is in [`LICENSE`](LICENSE). The version is pinned — the "or any later version" option of GPL-3.0
§14 is not granted. Third-party notices are in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
