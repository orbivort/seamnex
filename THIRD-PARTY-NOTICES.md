# Third-Party Notices

**Last reviewed:** 2026-12-21 · **Applies to:** the pnpm workspace at the pins recorded below · **Maintained by:** platform maintainers

## 1. Scope

This project — `apps/portal`, `apps/console`, `apps/api` and the `packages/*` libraries — is built on
open-source software written by others. This document records the components it ships or starts, the
licence each is made available under, and the obligations those licences carry. It is an inventory,
not legal advice, and it does not reproduce licence texts (§8 names where they live).

| Category                 | Covered                           | Source of truth                                     |
| ------------------------ | --------------------------------- | --------------------------------------------------- |
| Runtime npm dependencies | 26 packages (§3)                  | `catalog:` in `pnpm-workspace.yaml`                 |
| Development tooling      | 26 packages, not distributed (§4) | `catalog:` in `pnpm-workspace.yaml`                 |
| Container images         | §5                                | `docker/images.json`, compose files and Dockerfiles |
| Vendored webfonts        | 3 families (§6)                   | `packages/ui/src/assets/fonts/`                     |

Versions are exact pins, licences are SPDX identifiers and copyright statements are abbreviated from
each package's own `LICENSE`.

**Not covered:**

- **First-party code.** Seamnex is licensed under GNU GPL v3 only — `GPL-3.0-only` (see
  [`LICENSE`](LICENSE)). The GPL-3.0 §14 "or any later version" option is not granted. Nothing here
  grants rights to first-party code or narrows the GPL's terms.
- **Transitive dependencies.** A transitive package is governed by the licence of the package that
  declares it. Generate the resolved tree with `pnpm licenses list --prod --json` or
  `pnpm licenses list --json`.
- **The catalogue's own inventory.** Images a catalogue tag deploys and files this project adds to
  them are inventoried by the mirror's `THIRD-PARTY-NOTICES.md`, recorded at the tag in §5.1.

Keep this inventory in step with every dependency or image change: update the pin in
`pnpm-workspace.yaml` or `docker/images.json` and the matching row here in the same commit.

## 2. Components by licence

| Licence                         | npm packages                                                                                             | Images and fonts                                                                                                                              |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| MIT                             | 18 runtime packages (§3)                                                                                 | `axllent/mailpit`, `traefik`, `alpine` (§5.2) — Alpine's own files; the userland it ships is predominantly `GPL-2.0` (BusyBox) and MIT (musl) |
| Apache-2.0                      | `@aws-sdk/client-s3`, `class-variance-authority`, `dockerode`, `prom-client`, `reflect-metadata`, `rxjs` | 12 images (§5, §5.2)                                                                                                                          |
| ISC                             | `lucide-react`, `yaml`                                                                                   | —                                                                                                                                             |
| SIL OFL-1.1                     | —                                                                                                        | The three font families in §6                                                                                                                 |
| PostgreSQL Licence              | —                                                                                                        | `postgres`                                                                                                                                    |
| BSD-2-Clause                    | —                                                                                                        | `nginx`                                                                                                                                       |
| BSD-3-Clause / RSALv2 or SSPLv1 | —                                                                                                        | `redis` — depends on the resolved patch (§5)                                                                                                  |
| Sustainable Use Licence         | —                                                                                                        | `n8nio/n8n`                                                                                                                                   |
| GPL-2.0                         | —                                                                                                        | `busybox` (§5.2), and the BusyBox userland inside `alpine`                                                                                    |

## 3. Runtime dependencies

These packages are part of what runs: the control plane, the two single-page applications and the
shared libraries compiled into their bundles. Their licences must be honoured in any deployment or
redistribution of the platform.

### 3.1 Control plane and data layer

Declared by `apps/api`, `packages/db` and `packages/domain`.

| Component                  | Version  | Licence    | Copyright                                                   | Used for                                                                                                       | Source                                                                    |
| -------------------------- | -------- | ---------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `@aws-sdk/client-s3`       | 3.1168.0 | Apache-2.0 | Amazon.com, Inc. or its affiliates                          | Presigned URLs and object I/O for the off-host backup target (VersityGW in the dev stack)                      | [aws/aws-sdk-js-v3](https://github.com/aws/aws-sdk-js-v3)                 |
| `@nestjs/common`           | 12.5.0   | MIT        | Kamil Myśliwiec                                             | Modules, dependency-injection decorators, pipes and guards shared by the nine API process roles                | [nestjs/nest](https://github.com/nestjs/nest)                             |
| `@nestjs/core`             | 12.5.0   | MIT        | Kamil Myśliwiec                                             | Application container, lifecycle hooks and role bootstrap                                                      | [nestjs/nest](https://github.com/nestjs/nest)                             |
| `@nestjs/platform-fastify` | 12.5.0   | MIT        | Kamil Myśliwiec                                             | HTTP adapter that binds the 116-operation contract to Fastify                                                  | [nestjs/nest](https://github.com/nestjs/nest)                             |
| `bullmq`                   | 6.7.6    | MIT        | Taskforce.sh Inc.                                           | Deployment job queue: enqueue, retry, delayed work and progress over Redis                                     | [taskforcesh/bullmq](https://github.com/taskforcesh/bullmq)               |
| `dockerode`                | 5.0.1    | Apache-2.0 | dockerode contributors                                      | Docker Engine API client for product containers, images, networks and logs, reached through the socket proxy   | [apocas/dockerode](https://github.com/apocas/dockerode)                   |
| `fastify`                  | 5.12.8   | MIT        | Fastify team and contributors                               | HTTP server beneath NestJS: routing, schema validation, SSE for job progress                                   | [fastify/fastify](https://github.com/fastify/fastify)                     |
| `ioredis`                  | 6.0.0    | MIT        | Zihua Li and contributors                                   | Redis client: BullMQ backend, session store and rate-limit counters                                            | [redis/ioredis](https://github.com/redis/ioredis)                         |
| `pg`                       | 8.23.1   | MIT        | Brian Carlson                                               | PostgreSQL client and connection pooling for the schema-v1 data layer                                          | [brianc/node-postgres](https://github.com/brianc/node-postgres)           |
| `pino`                     | 10.4.0   | MIT        | Matteo Collina and contributors                             | Structured JSON logging with request correlation                                                               | [pinojs/pino](https://github.com/pinojs/pino)                             |
| `prom-client`              | 15.1.3   | Apache-2.0 | Simon Nyberg                                                | Prometheus metrics exposed on the `/metrics` endpoint                                                          | [siimon/prom-client](https://github.com/siimon/prom-client)               |
| `reflect-metadata`         | 0.2.2    | Apache-2.0 | Ron Buckton                                                 | Decorator metadata required by the NestJS DI container                                                         | [rbuckton/reflect-metadata](https://github.com/rbuckton/reflect-metadata) |
| `rxjs`                     | 7.8.2    | Apache-2.0 | Google LLC, Netflix, Inc., Microsoft Corp. and contributors | Observables used by NestJS internals and stream handling                                                       | [ReactiveX/rxjs](https://github.com/ReactiveX/rxjs)                       |
| `tsx`                      | 4.23.15  | MIT        | Hiroki Osame                                                | Executes TypeScript sources directly in the container and under `pnpm dev`, so there is no separate build step | [privatenumber/tsx](https://github.com/privatenumber/tsx)                 |
| `yaml`                     | 2.9.1    | ISC        | Eemeli Aro                                                  | Parses and writes catalog entries and per-instance manifests                                                   | [eemeli/yaml](https://github.com/eemeli/yaml)                             |
| `zod`                      | 4.6.7    | MIT        | Colin McDonnell                                             | Runtime validation of environment variables, request payloads and domain contracts                             | [colinhacks/zod](https://github.com/colinhacks/zod)                       |

### 3.2 Web clients and shared packages

Declared by `apps/portal`, `apps/console`, `packages/ui`, `packages/shell`, `packages/api-client`,
`packages/utils` and `packages/mocks`.

| Component                  | Version | Licence    | Copyright                                                                 | Used for                                                                                                                   | Source                                                              |
| -------------------------- | ------- | ---------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `@tanstack/react-query`    | 5.107.1 | MIT        | Tanner Linsley                                                            | Server-state cache, mutations and polling behind the hooks in `packages/api-client` (declared there and in `apps/console`) | [TanStack/query](https://github.com/TanStack/query)                 |
| `class-variance-authority` | 0.7.1   | Apache-2.0 | Joe Bell                                                                  | Typed variant definitions for the UI primitives (button, badge, field)                                                     | [joe-bell/cva](https://github.com/joe-bell/cva)                     |
| `clsx`                     | 2.1.1   | MIT        | Luke Edwards                                                              | Conditional class-name composition inside `cn()` in `packages/utils`                                                       | [lukeed/clsx](https://github.com/lukeed/clsx)                       |
| `lucide-react`             | 1.72.0  | ISC        | Lucide contributors; portions held by Cole Bemis as part of Feather (MIT) | The icon set used across `packages/ui`, `packages/shell` and both applications                                             | [lucide-icons/lucide](https://github.com/lucide-icons/lucide)       |
| `msw`                      | 3.0.5   | MIT        | Artem Zakharchenko                                                        | Mock API worker for `VITE_API_MODE=mock` and the demo builds; the test server in `@seamnex/mocks`                          | [mswjs/msw](https://github.com/mswjs/msw)                           |
| `radix-ui`                 | 1.8.1   | MIT        | Radix UI contributors                                                     | Accessible primitives (dialog, tabs, tooltip, select, switch) layered under the design system                              | [radix-ui/primitives](https://github.com/radix-ui/primitives)       |
| `react`                    | 19.3.1  | MIT        | Meta Platforms, Inc. and affiliates                                       | UI runtime for the portal and the console                                                                                  | [facebook/react](https://github.com/facebook/react)                 |
| `react-dom`                | 19.3.1  | MIT        | Meta Platforms, Inc. and affiliates                                       | DOM renderer for both single-page applications                                                                             | [facebook/react](https://github.com/facebook/react)                 |
| `react-router`             | 8.5.1   | MIT        | Remix Software Inc.                                                       | Routing, data loading and navigation guards in both applications                                                           | [remix-run/react-router](https://github.com/remix-run/react-router) |
| `tailwind-merge`           | 3.7.0   | MIT        | Dany Castillo                                                             | Resolves conflicting Tailwind utilities inside `cn()` in `packages/utils`                                                  | [dcastil/tailwind-merge](https://github.com/dcastil/tailwind-merge) |

> `msw` is a runtime dependency of `@seamnex/mocks` because the mock API is a real code path in
> mock-mode builds. It is never imported by the control plane, and the production API image does not
> contain it.

## 4. Development dependencies

The 26 build, lint, test and type-definition packages pinned in the `catalog:` of
`pnpm-workspace.yaml` are development-only. They are not part of any deployed artefact and their
licences do not attach to the platform's runtime behaviour, but they remain subject to the policy in
§7. List the resolved set with `pnpm licenses list --json`.

## 5. Container images

The tables below are the image inventory. Rows are the references the dev stack starts, the images
the control plane pulls (§5.2) and the production web base. `docker/images.json` is the authoritative
pin manifest and holds the digests; a reference with a digest holds one manifest index, so the
version shown is the version that runs.

Four references carry a tag without a digest: `postgres:18` follows the 18 line deliberately,
`tecnativa/docker-socket-proxy:3.4` has no published digest to name, and `busybox:1.38.0` and
`quay.io/keycloak/keycloak:26.8.2` carry the release tag after their pinned digests failed manifest
verification.

| Image                           | Version       | Licence                                                       | Maintainer                          | Role in this project                                                                                                                                                                                                                                  | Source                                                                            |
| ------------------------------- | ------------- | ------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `adorsys/keycloak-config-cli`   | 6.6.0-26.8.1  | Apache-2.0                                                    | adorsys                             | Applies `platform/realm/*.json` so the realm is reviewed code rather than a console click. Its suffix names the Keycloak release it was built against — 26.8.1, one patch behind the server below, which the CLI's major-only start-up check accepts. | [adorsys/keycloak-config-cli](https://github.com/adorsys/keycloak-config-cli)     |
| `axllent/mailpit`               | v1.32.0       | MIT                                                           | Ralph Slooten (axllent)             | Mail catcher for outbound-email flows during development                                                                                                                                                                                              | [axllent/mailpit](https://github.com/axllent/mailpit)                             |
| `coredns/coredns`               | 1.15.0        | Apache-2.0                                                    | The CoreDNS Authors                 | Answers the `seamnex.localhost` zone for the clients that do not apply RFC 6761 themselves (Node, `curl`, Playwright), bound to loopback and only the zone                                                                                            | [coredns/coredns](https://github.com/coredns/coredns)                             |
| `grafana/alloy`                 | v1.22.0       | Apache-2.0                                                    | Grafana Labs                        | Log collector forwarding Docker's log stream to VictoriaLogs (observability profile)                                                                                                                                                                  | [grafana/alloy](https://github.com/grafana/alloy)                                 |
| `moby/buildkit`                 | v0.34.2       | Apache-2.0                                                    | Docker, Inc. and the Moby project   | The builder a product's `build` stage talks to, over its own gRPC endpoint: the socket proxy refuses a hijacked build session before a Dockerfile is read (ADR-BE-40 §7). Privileged, and never given the Engine socket                               | [moby/buildkit](https://github.com/moby/buildkit)                                 |
| `n8nio/n8n`                     | 1.123.87      | Sustainable Use Licence                                       | n8n GmbH                            | Workflow runtime; runs in queue mode with two workers                                                                                                                                                                                                 | [n8n-io/n8n](https://github.com/n8n-io/n8n)                                       |
| `nginx`                         | 1.29-alpine   | BSD-2-Clause                                                  | F5, Inc. and the nginx contributors | Serves the console and portal bundles in the production stack: one origin, `/` for the console and `/portal/` for the portal, so the API's same-origin cookies and CSRF check stay true (ADR-BE-46)                                                   | [nginx/nginx](https://github.com/nginx/nginx)                                     |
| `postgres`                      | 18            | PostgreSQL Licence                                            | PostgreSQL Global Development Group | Primary datastore: platform, Keycloak and n8n databases in one cluster with separate roles                                                                                                                                                            | [docker-library/postgres](https://github.com/docker-library/postgres)             |
| `prom/alertmanager`             | v0.35.1       | Apache-2.0                                                    | Prometheus authors                  | Routes alerts raised by `docker/observability/alerts.yml`                                                                                                                                                                                             | [prometheus/alertmanager](https://github.com/prometheus/alertmanager)             |
| `prom/node-exporter`            | v1.13.1       | Apache-2.0                                                    | Prometheus authors                  | Host CPU, memory and disk metrics for the admission verdict                                                                                                                                                                                           | [prometheus/node_exporter](https://github.com/prometheus/node_exporter)           |
| `prom/prometheus`               | v3.16.0       | Apache-2.0                                                    | Prometheus authors                  | Metric store scraped from the API's `/metrics`                                                                                                                                                                                                        | [prometheus/prometheus](https://github.com/prometheus/prometheus)                 |
| `quay.io/keycloak/keycloak`     | 26.8.2        | Apache-2.0                                                    | Red Hat                             | Identity provider: OIDC issuer, realm `seamnex`, group-to-entitlement source                                                                                                                                                                          | [keycloak/keycloak](https://github.com/keycloak/keycloak)                         |
| `redis`                         | 7.4.12-alpine | RSALv2 or SSPLv1 (7.4 and later); BSD-3-Clause only up to 7.2 | Redis Ltd.                          | BullMQ broker, session store and rate-limit counters                                                                                                                                                                                                  | [redis/redis](https://github.com/redis/redis)                                     |
| `tecnativa/docker-socket-proxy` | 3.4           | Apache-2.0                                                    | Tecnativa                           | The only container that sees the Docker socket; exposes an allow-listed Engine API to the control plane                                                                                                                                               | [Tecnativa/docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) |
| `traefik`                       | v3.7.20       | MIT                                                           | Traefik Labs                        | Edge router: one entry point, per-product routers, forward-auth middleware                                                                                                                                                                            | [traefik/traefik](https://github.com/traefik/traefik)                             |
| `versity/versitygw`             | v1.10.0       | Apache-2.0                                                    | Versity                             | S3-compatible target for backups in the dev stack (replaced MinIO, see ADR-BE-11)                                                                                                                                                                     | [versity/versitygw](https://github.com/versity/versitygw)                         |
| `victoriametrics/victoria-logs` | v1.56.0       | Apache-2.0                                                    | VictoriaMetrics                     | Per-instance log store queried by the platform API through LogsQL (observability profile, ADR-BE-48)                                                                                                                                                  | [VictoriaMetrics/VictoriaLogs](https://github.com/VictoriaMetrics/VictoriaLogs)   |

**Notes**

- `redis:7.4.12-alpine` is source-available (RSALv2 or SSPLv1; Redis moved from BSD-3-Clause at 7.4)
  and is permitted only as an unmodified service the platform calls over HTTP (§7). Treat a Redis
  bump as a licence review, not a routine tag change; the same tag is used by catalogue render sets,
  covered by the mirror's notices (§5.1).
- `n8nio/n8n` is not OSI-approved. It is optional (workflow features only), runs as a separate
  service called over HTTP and is never linked into first-party code (§7).
- `apps/api/Dockerfile` builds `FROM node:24.22.1-alpine@sha256:06d7adf3…` — Node.js (MIT, plus the
  licences of its bundled dependencies) on Alpine Linux (mixed, predominantly MIT and BSD-2-Clause).
  The tag names the patch `.nvmrc` pins, and the digest is the manifest index for every architecture.
- The observability profile's collector and store (`grafana/alloy`, `victoriametrics/victoria-logs`)
  are Apache-2.0 and require only notice preservation (ADR-BE-48).

### 5.1 Images the catalogue deploys — the platform's half

The images a catalogue deployment runs are decided by the tag the platform serves. Their inventory
lives in the mirror's `THIRD-PARTY-NOTICES.md`, which travels with the content at
`<SEAMNEX_CATALOG_REPO_PATH>/THIRD-PARTY-NOTICES.md`.

**Reviewed against tag `catalog-2026.12.0`** — the default in `.env.example` and the CI checkout.
Move this line in the same commit as `SEAMNEX_CATALOG_SOURCE_REF`. A tag whose notices file is
missing is not releasable; this document keeps no fallback inventory.

### 5.2 Images the control plane pulls (`alpine`, `aquasec/trivy`, `busybox`)

The control plane starts three containers no compose file declares: a scanner, a probe and an archive
helper. `alpine` and `aquasec/trivy` are pinned `tag@sha256:…` in `docker/images.json` and consumed
through `apps/api/src/common/docker/images.generated.ts`; `busybox:1.38.0` is tag-only and a re-push
of that tag is not caught. `SEAMNEX_SCANNER_IMAGE` defaults to the trivy row in
`apps/api/src/config/config.ts` and can be overridden by `.env`. The `pg_dump`/`pg_restore` helper
uses the `postgres` pin from §5.

| Image           | Version | Licence                                                                                             | Maintainer               | Role in this project                                                                                                                                                                           | Source                                                                    |
| --------------- | ------- | --------------------------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `alpine`        | 3.24.4  | MIT for Alpine's own files; the userland it ships is predominantly GPL-2.0 (BusyBox) and MIT (musl) | Alpine Linux maintainers | Archive and measurement helper: `pg_dump`/`tar` for the backup runner and the export action, `du` for volume measurement (`backup-runner.service.ts`, `export-archive.ts`, `docker.client.ts`) | [alpinelinux/docker-alpine](https://github.com/alpinelinux/docker-alpine) |
| `aquasec/trivy` | 0.76.2  | Apache-2.0                                                                                          | Aqua Security            | The scanner `SEAMNEX_SCANNER_IMAGE` names: a sibling `docker run` for every `scan` step (NFR-4.6), reading the advisory database from `SEAMNEX_SCAN_CACHE_DIR`                                 | [aquasec/trivy](https://github.com/aquasecurity/trivy)                    |
| `busybox`       | 1.38.0  | GPL-2.0                                                                                             | The BusyBox project      | Probe and HTTP-call container for the sign-in, IdP and reachability checks (`common/exec/http-probe.ts`, `idp-probe.ts`, `sign-in-probe.ts`, `http-call.ts`)                                   | [busybox.net](https://busybox.net)                                        |

- `busybox` (GPL-2.0) and the BusyBox userland in `alpine` run in separate helper containers; they are
  neither linked into the platform nor conveyed with it, so no GPLv2 obligation attaches to
  first-party code.
- None of the three is a compose tag: they are `controlPlane` entries in `docker/images.json`, so a
  bump is a manifest edit, `pnpm images:generate`, and a row edit in the same commit.
- `ghcr.io/aquasec/trivy-db` is the scanner's advisory database, defaulted by
  `SEAMNEX_SCAN_DB_REPOSITORY` and refreshed by `pnpm scan:db:update`. It is data, not a software
  component.

## 6. Vendored webfonts

Typography is self-hosted so the interface does not contact a third-party font service and works
without internet access. The subsets live in `packages/ui/src/assets/fonts/`.

| Font                  | Version | Files                                                                        | Licence                   | Copyright                                         | Used for                                  |
| --------------------- | ------- | ---------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------- | ----------------------------------------- |
| Barlow Semi Condensed | 1.408   | `barlow-semi-condensed-{500,600,700}.woff2`, `barlow-semi-condensed-OFL.txt` | SIL Open Font Licence 1.1 | Copyright 2017 The Barlow Project Authors         | Headings (industrial grotesque)           |
| JetBrains Mono        | 2.211   | `jetbrains-mono-{400,500}.woff2`, `jetbrains-mono-OFL.txt`                   | SIL Open Font Licence 1.1 | Copyright 2020 The JetBrains Mono Project Authors | Identifiers, digests and tabular numerals |
| Source Sans 3         | 3.052   | `source-sans-3-{400,500,600}.woff2`, `source-sans-3-OFL.txt`                 | SIL Open Font Licence 1.1 | Copyright 2010-2024 Adobe                         | Prose and interface text                  |

- Upstream: [jpt/barlow](https://github.com/jpt/barlow) ·
  [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono) ·
  [adobe-fonts/source-sans](https://github.com/adobe-fonts/source-sans). The OFL text is at
  [openfontlicense.org](https://openfontlicense.org/).
- Each family's `*-OFL.txt` carries its copyright notice and the SIL OFL 1.1 text. The shared Vite
  config emits them to `dist/licenses/` in both SPAs, so the web image and the release tarballs carry
  them alongside the font files; `pnpm check:license` fails if a family loses its text. The version
  is the one embedded in the fonts' `name` table and matches the upstream release.

## 7. Licence policy and obligations

This table is the criterion applied to a new dependency before it is merged, and the source of the
obligations release artefacts must satisfy.

| Licence family                                      | Status for a new dependency           | Obligation carried here                                                                                                                                                           |
| --------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MIT, ISC, BSD-2-Clause, BSD-3-Clause, 0BSD          | **Allowed**                           | Preserve the copyright notice and permission text with any copy of the code.                                                                                                      |
| Apache-2.0                                          | **Allowed**                           | As above, plus preserve a `NOTICE` file where the package ships one and state any modification of the files.                                                                      |
| PostgreSQL Licence, SIL OFL-1.1                     | **Allowed**                           | OFL additionally requires the copyright notice and licence to travel with the font files (§6).                                                                                    |
| MPL-2.0                                             | **Allowed with a check**              | File-level copyleft: a modified MPL file must be published under the MPL.                                                                                                         |
| LGPL-2.1, LGPL-3.0                                  | **Review required**                   | Permitted only as an unmodified dynamic dependency; no static linking into a distributed artefact.                                                                                |
| GPL-2.0, GPL-3.0                                    | **Not permitted in first-party code** | Acceptable only for a separately deployed product that communicates over a network boundary.                                                                                      |
| AGPL-3.0, AGPL-3.0-only, AGPL-3.0-or-later          | **Not permitted in first-party code** | OSI-approved copyleft with a network-use source-disclosure trigger (§13). Acceptable only as a separately deployed service the platform calls over HTTP; never linked or bundled. |
| SSPL-1.0, RSALv2, BUSL-1.1, Sustainable Use Licence | **Review required; never bundled**    | Source-available, not open source. Permitted only as an unmodified service the platform calls over HTTP — which is how n8n and Redis 7.4+ would be used.                          |
| No licence / unknown / `UNLICENSED`                 | **Not permitted**                     | A package without a licence grants no rights, regardless of whether it is published.                                                                                              |

An exception the table does not cover is a decision worth recording: open an ADR before the
dependency lands and reference it from the row's note.

Two inbound cases follow from the project's own pin at `GPL-3.0-only` (ADR-BE-19):

- **A `GPL-3.0-or-later` dependency may be combined with it.** The recipient takes the v3 option the
  upstream package offers, and the combined work is still conveyed as v3-only, so the pin is not
  weakened by such a dependency.
- **A `GPL-2.0-only` dependency may never be combined with it.** GPLv2 and GPLv3 are mutually
  incompatible, so such a library can reach this platform only across a network boundary as a
  separately deployed product — which is what the table already requires for GPL-2.0.

## 8. Where the licence texts are

This document names licences; it does not reproduce them. The canonical text for a component is at
one of these, in descending order of authority:

1. **Installed packages** — `node_modules/<package>/LICENSE` (or `LICENSE.md`, `COPYING`),
   reproduced verbatim by the author. This is what applies to the code actually executing.
2. **The upstream repository** — the link in each row's **Source** column. This is what applies to a
   version not yet installed.
3. **SPDX** — [spdx.org/licenses](https://spdx.org/licenses/) for the standard text of an identifier
   used in the tables, when a package ships no file of its own.
4. **Container images** — inside the image at `/licenses` or alongside the project's own repository;
   the upstream links in §5 and the mirror's notices at §5.1's tag are the entry points.

To read a licence without leaving the terminal:

```bash
pnpm licenses list --prod                 # resolved licence per production package
cat node_modules/<package>/LICENSE        # the authoritative text
```
