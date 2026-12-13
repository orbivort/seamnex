# Deploy a production host

This is the install path for a host the internet reaches: one public origin for the console, the portal
and the API, an identity provider on its own name, products on a zone, and certificates the browser
trusts. It is the evidence for NFR-6.2 (a clean host becomes a working platform, idempotent and
re-runnable), NFR-5.2 (the public surface), AC-19 (the result matches the reference instance set) and
S-9 (an operator who has never built this repository, unassisted).

The procedure is `pnpm bootstrap:production`. The stack it installs is `docker/compose.prod.yml`
(ADR-BE-46), not the development file: the development stack is loopback-only, starts Keycloak with the
`dev-*` accounts and serves the console from Vite. [`bootstrap.md`](bootstrap.md) remains the runbook
for that one.

## What the install serves

| Surface           | URL                            | Served by                                        |
| ----------------- | ------------------------------ | ------------------------------------------------ |
| Console           | `https://app.<domain>/`        | `web` (nginx, console bundle at the root)        |
| Portal            | `https://app.<domain>/portal/` | `web` (same image, portal bundle under a prefix) |
| Control plane API | `https://app.<domain>/api/v1`  | `api`, routed by the edge                        |
| Identity provider | `https://auth.<domain>`        | `keycloak` (public issuer)                       |
| Products          | `https://<slug>.<domain>/`     | `traefik` → the product container                |

One origin is the point: the session cookie and the CSRF check stay same-site, and the console's
`/api/v1` calls need no CORS exception. TLS is Let's Encrypt over ACME HTTP-01, so port 80 must be
reachable from the internet as well as 443.

## Prerequisites

| Requirement  | Detail                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| OS           | Linux. The state tree is `/var/lib/seamnex` with the same spelling inside and outside the containers.      |
| Access       | Root (or sudo) for the first run: it creates the state tree and gives the secret files to uid 1000.        |
| Node.js      | The version in `package.json` `engines.node` (24.15 or newer, below 25).                                   |
| pnpm         | The version in `package.json` `packageManager` (11.21), activated with Corepack.                           |
| Docker       | Engine with **Compose v2**. Docker Desktop is a development host, not this.                                |
| Resources    | 4 vCPU, 8 GB RAM, 60 GB free. The stack builds two images and runs twenty services.                        |
| DNS          | `A`/`AAAA` for `app.<domain>` and `auth.<domain>`, plus `*.<domain>` for products. All point at this host. |
| Ports        | 80 and 443 open inbound from the internet. 5432, 8025 and 8082 bind loopback only.                         |
| Network      | Outbound 443 for image pulls, package installation and the ACME directory.                                 |
| Git checkout | The repository at the version you intend to install. The bootstrap builds the images from this tree.       |

`<domain>` is the zone products are published under (`SEAMNEX_INGRESS_DOMAIN`). `app` and `auth` are
reserved labels: a catalogue entry that deploys a product with either slug would collide with the
platform's own routers.

## What the install writes

| Path                                  | Contents                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| `/var/lib/seamnex/instances`          | Render sets and source checkouts for deployed products                        |
| `/var/lib/seamnex/backups`            | Dumps and archives before they are encrypted and uploaded                     |
| `/var/lib/seamnex/scans`              | Image tar and scanner report written at a deployment's Apply stage            |
| `/var/lib/seamnex/trivy-cache`        | The advisory database the scanner reads offline                               |
| `/var/lib/seamnex/catalog-repo`       | The catalogue checkout (content is not shipped, ADR-BE-42)                    |
| `/var/lib/seamnex/prometheus-targets` | `file_sd` targets written per instance                                        |
| `/var/lib/seamnex/traefik-dynamic`    | Platform routers (rendered) and instance routers (projected by the API)       |
| `/var/lib/seamnex/secrets`            | `0700`, owned by uid 1000: root key, admin-client secret, probe, age identity |

`temp/realm/prod/realm.json` is generated on every bootstrap from `platform/realm/realm.json` — do not
edit it; the next run overwrites it. The development users file is never rendered.

## Ports

| Port       | Service                            | Reachable from                      |
| ---------- | ---------------------------------- | ----------------------------------- |
| 80         | Edge (ACME challenge, redirect)    | the internet                        |
| 443        | Edge (console, API, IdP, products) | the internet                        |
| 5432       | PostgreSQL                         | loopback (dump/restore helper)      |
| 8025       | Mailpit                            | loopback (the notification sink)    |
| 8082       | Keycloak admin console             | loopback (through an SSH tunnel)    |
| 3000, 9090 | Grafana, Prometheus                | loopback, `--profile observability` |

Everything else is reached on the `seamnex-control` network and publishes nothing.

## Time budget

| Step                                | First run     | Re-run      |
| ----------------------------------- | ------------- | ----------- |
| Preflight, `.env`, state tree       | 3 min         | <30 s       |
| Workspace install (frozen lockfile) | 3–5 min       | <30 s       |
| Image pulls                         | 15–25 min     | 0           |
| Image builds (`api`, `web`)         | 8–15 min      | 2–5 min     |
| Schema migrations                   | <1 min        | <10 s       |
| Stack to healthy                    | 5 min         | 1 min       |
| Realm import and admin client       | 3 min         | 1 min       |
| ACME issuance (first request)       | <1 min        | 0           |
| Catalogue projection                | 1 min         | <30 s       |
| Verify, first operator, one product | 15 min        | 10 min      |
| **Total**                           | **50–75 min** | **~16 min** |

## Procedure

### 1. Install the toolchain

```bash
corepack enable
corepack prepare pnpm@11.21.0 --activate
node --version   # must satisfy package.json engines.node
pnpm --version   # 11.x
docker info      # the daemon must answer
docker compose version
```

### 2. Generate the backup identity

Backups are encrypted to an age recipient, and the identity that decrypts them is the one thing this
install cannot regenerate. Create it once, before the first start:

```bash
sudo mkdir -p /var/lib/seamnex/secrets
sudo age-keygen -o /var/lib/seamnex/secrets/age-identity
sudo age-keygen -y /var/lib/seamnex/secrets/age-identity   # prints the public key (age1…)
```

Keep a copy of that file off this host. Without it a backup can be uploaded and never restored.

### 3. Write `.env`

The first run creates `.env` from `.env.production.example` and stops, because every `[required]`
value in that file is a placeholder. Fill in at least:

| Variable                                                                                                    | What it is                                               |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `SEAMNEX_PUBLIC_HOSTNAME`, `SEAMNEX_IDP_HOSTNAME`, `SEAMNEX_INGRESS_DOMAIN`                                 | `app.<domain>`, `auth.<domain>`, `<domain>`              |
| `SEAMNEX_TRAEFIK_ACME_EMAIL`                                                                                | the CA's contact address                                 |
| `VITE_PORTAL_URL`                                                                                           | `https://app.<domain>/portal/`                           |
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `KEYCLOAK_ADMIN_PASSWORD`, `KEYCLOAK_DB_PASSWORD`, `N8N_DB_PASSWORD` | 24+ characters, no shell metacharacters                  |
| `N8N_ENCRYPTION_KEY`                                                                                        | `openssl rand -hex 32`, escrow it with the root key      |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY`                                                                            | the backup bucket's credentials                          |
| `SEAMNEX_AGE_RECIPIENT`                                                                                     | the public key printed in step 2                         |
| `DATABASE_URL`                                                                                              | the same password as `POSTGRES_PASSWORD`, on `127.0.0.1` |

`SEAMNEX_DOCKER_PATH_MAP` stays empty and `SEAMNEX_ROOT_KEY_STRICT_MODE` stays `1`; the preflight
refuses anything else, because both are what make the state tree work with the dump helper.

### 4. Run the bootstrap

```bash
sudo pnpm bootstrap:production
```

It validates `.env` and stops with every problem named; fix them and run it again. On a host that
passes, it creates the state tree and the two key files, renders the realm and the platform routers,
installs the workspace, builds `seamnex-api` and `seamnex-web`, applies the schema, brings the stack
up, waits for the realm import and reconciles the Keycloak admin client, then polls
`https://app.<domain>/api/v1/readyz` until it answers.

Expected last lines:

```
[bootstrap] ready at https://app.example.com/api/v1/readyz (postgres:ok, redis:ok, idp:ok)
[bootstrap] this host is installed and verified.
```

A failure at the readiness step says which of the three owners it is: the API (it does not answer
inside the network either), the edge, or DNS/TLS. Every step is idempotent, so fixing the cause and
re-running is the recovery, not a reinstall.

### 5. Create the first operator

The realm is real: there are no `dev-*` accounts. Sign in to the admin console through a tunnel —
it is pinned to the loopback port, never the public edge:

```bash
ssh -L 8082:127.0.0.1:8082 root@<host>
# then open http://127.0.0.1:8082/admin/ and sign in as KEYCLOAK_ADMIN
```

In realm `seamnex`, create the person's account, set a password, and assign realm role `R1` (full
administrator) — or map the `seamnex-admins` group to `R1` if you want the group to carry it. That
account then signs in at `https://app.<domain>/`. Rotate `KEYCLOAK_ADMIN_PASSWORD` once it exists.

### 6. Acquire the catalogue and deploy one product

The install ships no catalogue documents. From the console, **Catalog → Sync from source**, or from
the host with a token:

```bash
SEAMNEX_API_URL=https://app.<domain>/api/v1 SEAMNEX_API_TOKEN=<R1 token> \
  pnpm catalog:sync --ref catalog-2026.12.0
```

Then **Deployments → New deployment**, choose an entry, accept the plan and watch the job. A
deployment that reaches `succeeded` and whose URL answers over HTTPS is AC-19's evidence: catalogue,
render, policy, build, Docker, edge routing and the job queue in one path.

### 7. Take a backup

**Governance → Recovery**: start an instance backup and let it finish, then a platform backup. The
instance backup proves the dump and object-store path; the platform set is what a host-portable
restore needs (NFR-6.3). Confirm the archive is encrypted to the recipient from step 2.

## Verify

`pnpm bootstrap:production:check` repeats everything that can be checked without changing anything:

| Check     | Passing answer                                                                   |
| --------- | -------------------------------------------------------------------------------- |
| Toolchain | `node … satisfies`, `pnpm 11.x`, `docker and docker compose v2 are available`    |
| `.env`    | no problem line: every required value set, no placeholder, hosts and paths valid |
| Readiness | `ready at https://app.<domain>/api/v1/readyz (postgres:ok, redis:ok, idp:ok)`    |
| Posture   | the notes listed under [Day-2 operations](#day-2-operations) that still apply    |

Then the four facts the command cannot see:

| Fact (AC-19)                                          | Where to look                                                 |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| A real user signs in                                  | the account from step 5 reaches the console over public HTTPS |
| A product deploys from version-controlled definitions | the deployment from step 6 reached `succeeded`                |
| The product is reachable over public HTTPS            | `https://<slug>.<domain>/` presents a valid certificate       |
| A backup can be restored                              | the archive decrypts with the identity from step 2            |

## Day-2 operations

| Task                      | Command                                                                    |
| ------------------------- | -------------------------------------------------------------------------- |
| Start or converge         | `pnpm prod:stack`                                                          |
| Stop (keeps volumes)      | `pnpm prod:stack:down`                                                     |
| Follow logs               | `pnpm prod:stack:logs <service>`                                           |
| Reconcile Keycloak client | `SEAMNEX_STACK=production pnpm kc:admin`                                   |
| Verify                    | `pnpm bootstrap:production:check`                                          |
| Observability             | `pnpm prod:stack --profile observability` (Grafana on `127.0.0.1:3000`)    |
| Update                    | `git fetch --tags && git checkout <tag> && sudo pnpm bootstrap:production` |

A release also publishes both images to `ghcr.io/orbivort/seamnex`, tagged with the version and, on a
stable release, `latest` and the minor line (ADR-BE-47). The stack keeps its local image names, so
consuming one is a pull and a re-tag:

```bash
docker pull ghcr.io/orbivort/seamnex/seamnex-api:<version>
docker tag  ghcr.io/orbivort/seamnex/seamnex-api:<version> seamnex-api
```

`pull_policy: never` and the local `image:` name are unchanged, so the re-tag is what makes compose run
the pulled image; `GET /api/v1/healthz` then reports the version it was built from. Deploy by digest
(`seamnex-api@sha256:…`) when the number is not enough — the release run's summary prints it. The
packages are private until made public once, and the published `seamnex-web` image carries the portal
URL it was built with (`VITE_PORTAL_URL` is compiled into the console), so a host answering at another
name still builds its own web image. The API image is the portable one.

Certificates renew themselves: the edge stores them in the `acmedata` volume and renews before expiry.
Losing that volume forces a re-issue, which is why it is in the platform backup set. A drill against
the staging directory is one line in `.env` (`SEAMNEX_TRAEFIK_ACME_CASERVER`) — staging certificates
are not trusted by a browser, so switch back for the real run.

Secrets never rotate themselves. `POSTGRES_PASSWORD`, the Keycloak admin password, the S3 keys and
`N8N_ENCRYPTION_KEY` are edited in `.env` and applied by `pnpm prod:stack`; the root key and the
admin-client secret are files and are rotated by replacing them deliberately (rotating the root key
makes every stored credential unreadable until it is re-entered).

## Known gaps

| Gap                       | Why, and what to do                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Mail is a sink            | Notifications go to Mailpit on `127.0.0.1:8025` through its HTTP API; there is no SMTP relay to a real inbox. |
| No alert receiver         | Prometheus evaluates `docker/observability/alerts.yml`, but no Alertmanager is configured: add a receiver.    |
| Single host               | The stack assumes one host and one Docker daemon; there is no scheduler or multi-node story.                  |
| Off-host restore          | Recovery is a console procedure; the bootstrap does not restore a platform set.                               |
| Registry publication      | A release publishes both images to GHCR (ADR-BE-47), but this runbook still builds on the host.               |
| Firewall and OS hardening | The host's responsibility; this install assumes a dedicated machine.                                          |

## Troubleshooting

| Symptom                                   | Action                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Bootstrap stops listing `.env` problems   | Fix the named values; a placeholder is never accepted.                                                                     |
| `required variable … is missing a value`  | `pnpm prod:stack` reads `.env`; the variable is empty or absent there.                                                     |
| ACME never issues                         | Port 80 must be reachable from the internet and the name must resolve to this host.                                        |
| `readyz` times out but the API is healthy | The bootstrap's diagnosis says so: read `pnpm prod:stack:logs traefik`.                                                    |
| The realm import failed                   | `pnpm prod:stack:logs keycloak-config-cli`; it is one-shot and exits non-zero on failure.                                  |
| Sign-in loops back to the IdP             | `AUTH_ISSUER_URL` must be `https://auth.<domain>/realms/seamnex`; the container reaches the same realm at `keycloak:8080`. |
| A product answers 404 at the edge         | The router is projected after the deployment; check `traefik-dynamic` and the edge logs.                                   |
| A backup cannot be restored               | The age identity is missing or was created by root without the ownership fix; re-run the bootstrap.                        |
| Starting over from nothing                | `pnpm prod:stack:down -v` then `pnpm bootstrap:production`; **`-v` deletes the data volumes**.                             |
