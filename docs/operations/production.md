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

| Requirement  | Detail                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| OS           | Linux. The state tree is `/var/lib/seamnex` with the same spelling inside and outside the containers.                      |
| Access       | Root (or sudo) for the first run: state tree and secret ownership; the `docker` group (or sudo) for day-2 commands.        |
| Node.js      | `package.json` `engines.node` (24.15 – below 25). A system-wide install is easier to see from `sudo` than an nvm shim.     |
| pnpm         | The version in `package.json` `packageManager` (11.21), activated with Corepack, which ships with Node 24.                 |
| Docker       | Engine with **Compose v2**. Docker Desktop is a development host, not this.                                                |
| age          | The `age` package (`age-keygen`), for step 2. The API image carries `age` for the container side.                          |
| git          | For the checkout, `git fetch --tags` on update, and the build identity in step 3.                                          |
| Resources    | 4 vCPU, 8 GB RAM, 60 GB free. Two images, 22 services (26 with `--profile observability`); the declared limits sum higher. |
| DNS          | `A`/`AAAA` for `app.<domain>` and `auth.<domain>`, plus `*.<domain>` for products. All point at this host.                 |
| Ports        | 80 and 443 open inbound from the internet. 5432, 8025 and 8082 bind loopback only.                                         |
| Network      | Outbound 443 for image pulls, packages, ACME and the catalogue source (`github.com` by default).                           |
| Git checkout | The repository at the version you intend to install. The bootstrap builds the images from this tree.                       |

`<domain>` is the zone products are published under (`SEAMNEX_INGRESS_DOMAIN`). `app` and `auth` are
reserved labels: a catalogue entry that deploys a product with either slug would collide with the
platform's own routers.

## What the install writes

| Path                                  | Contents                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------- |
| `/var/lib/seamnex/instances`          | Render sets and source checkouts for deployed products                            |
| `/var/lib/seamnex/backups`            | Dumps and archives before they are encrypted and uploaded                         |
| `/var/lib/seamnex/scans`              | Image tar and scanner report written at a deployment's Apply stage                |
| `/var/lib/seamnex/trivy-cache`        | The advisory database the scanner reads offline (seeded by `pnpm scan:db:update`) |
| `/var/lib/seamnex/catalog-repo`       | The catalogue checkout (content is not shipped, ADR-BE-42)                        |
| `/var/lib/seamnex/prometheus-targets` | `file_sd` targets written per instance                                            |
| `/var/lib/seamnex/traefik-dynamic`    | Platform routers (rendered) and instance routers (projected by the API)           |
| `/var/lib/seamnex/traefik-static`     | The edge's static configuration, rendered from `.env` (ACME contact and CA)       |
| `/var/lib/seamnex/acme-ca`            | A private ACME endpoint's trust bundle; empty on a public install                 |
| `/var/lib/seamnex/secrets`            | `0700`, owned by uid 1000: root key, admin-client secret, probe, age identity     |

`temp/realm/prod/realm.json` is generated on every bootstrap from `platform/realm/realm.json` — do not
edit it; the next run overwrites it. The development users file is never rendered.

## Ports

| Port | Service                            | Reachable from                   |
| ---- | ---------------------------------- | -------------------------------- |
| 80   | Edge (ACME challenge, redirect)    | the internet                     |
| 443  | Edge (console, API, IdP, products) | the internet                     |
| 5432 | PostgreSQL                         | loopback (dump/restore helper)   |
| 8025 | Mailpit                            | loopback (the notification sink) |
| 8082 | Keycloak admin console             | loopback (through an SSH tunnel) |

Everything else is reached on the `seamnex-control` network and publishes nothing. Prometheus and
VictoriaLogs publish no port even with the profile: the API reaches VictoriaLogs over
`seamnex-control`, Alloy pushes to it over `seamnex-obs`, and
`pnpm prod:stack exec prometheus wget -qO- http://127.0.0.1:9090/-/healthy` and
`pnpm prod:stack exec prometheus wget -qO- http://victoria-logs:9428/health` are the local probes
(the VictoriaLogs image is distroless, so the probe runs from a container that has `wget`).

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
| Advisory database seed (step 6)     | 2–5 min       | 0           |
| Verify, first operator, one product | 15 min        | 10 min      |
| **Total**                           | **55–80 min** | **~16 min** |

## Procedure

### 1. Install the toolchain

```bash
node --version          # must satisfy package.json engines.node
corepack enable
pnpm --version          # prints the 11.21.0 the packageManager field pins
docker info             # the daemon must answer (root, or a member of the docker group)
docker compose version  # v2: `docker compose`, not `docker-compose`
git --version
age --version           # `age-keygen` is what step 2 needs
```

`corepack prepare` is deprecated and unnecessary: the `packageManager` field is what Corepack reads,
so the first `pnpm` invocation activates the pinned version. Check the toolchain with the PATH the
bootstrap will see (`sudo env "PATH=$PATH" node --version`), or step 4 measures a different Node
than step 1 did.

### 2. Generate the backup identity

Backups are encrypted to an age recipient, and the identity that decrypts them is the one thing this
install cannot regenerate. Create it once, before the first start:

```bash
sudo install -d -m 0700 /var/lib/seamnex/secrets
sudo age-keygen -o /var/lib/seamnex/secrets/age-identity   # created 0600
sudo age-keygen -y /var/lib/seamnex/secrets/age-identity   # prints the public key (age1…)
```

Keep a copy of that file off this host, before going further. Without it a backup can be uploaded
and never restored. The bootstrap gives the directory and the identity to uid 1000 when it runs as
root (step 4); an identity created after the first run needs the same
`chown 1000:1000 /var/lib/seamnex/secrets/age-identity`.

### 3. Write `.env`

`.env` is the only environment file this install reads. `.env.production` is a name nothing opens:
`pnpm bootstrap:production` seeds `.env` from `.env.production.example`, and `scripts/compose.mjs`
passes `--env-file .env` to every compose call. On a host with no `.env` the first run creates one
and stops with the failing values named, because a `[required]` value with no usable default is
refused rather than booted. Writing it first makes the step explicit, and it is `0600` because it
holds every credential:

```bash
cp .env.production.example .env
chmod 600 .env
$EDITOR .env
```

Fill in at least:

| Variable                                                                                                    | What it is                                                    |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `SEAMNEX_PUBLIC_HOSTNAME`, `SEAMNEX_IDP_HOSTNAME`, `SEAMNEX_INGRESS_DOMAIN`                                 | `app.<domain>`, `auth.<domain>`, `<domain>`                   |
| `SEAMNEX_TRAEFIK_ACME_EMAIL`                                                                                | the CA's contact address                                      |
| `VITE_PORTAL_URL`                                                                                           | `https://app.<domain>/portal/`; compiled into the console     |
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `KEYCLOAK_ADMIN_PASSWORD`, `KEYCLOAK_DB_PASSWORD`, `N8N_DB_PASSWORD` | 24+ characters; none of `@ : / ? # %` (`DATABASE_URL`)        |
| `N8N_ENCRYPTION_KEY`                                                                                        | `openssl rand -hex 32`, escrow it with the root key           |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY`                                                                            | the backup bucket's credentials (VersityGW rejects anonymous) |
| `SEAMNEX_AGE_RECIPIENT`                                                                                     | the public key printed in step 2                              |
| `DATABASE_URL`                                                                                              | the same password as `POSTGRES_PASSWORD`, on `127.0.0.1`      |
| `AUTH_PROVIDER`                                                                                             | `oidc`; at `stub` the admin-client reconcile is skipped       |
| `SEAMNEX_BUILD_VERSION`, `SEAMNEX_BUILD_REVISION`                                                           | the release version and `git rev-parse --short=12 HEAD`       |

`SEAMNEX_DOCKER_PATH_MAP` stays empty and `SEAMNEX_ROOT_KEY_STRICT_MODE` stays `1`; the preflight
refuses anything else, because both are what make the state tree work with the dump helper. A value
beginning `change-me` is refused, so a file seeded with those sentinels fails loudly instead of
booting against `example.com`. A private CA is the one addition to this table; the last section
covers it.

### 4. Run the bootstrap

```bash
sudo env "PATH=$PATH" pnpm bootstrap:production
```

`env "PATH=$PATH"` matters: sudo's `secure_path` does not carry an nvm, volta or Corepack shim, so a
bare `sudo pnpm` is either not found or measures a different Node than step 1. `HOME` is still
`/root` under sudo, which means the dependency install — and a `.env` the bootstrap seeds — lands in
the checkout owned by root, at `0600`. Run the day-2 commands with sudo as well, or hand the tree
back afterwards: `sudo chown -R "$(id -u):$(id -g)" node_modules .turbo .env`.

An operator whose uid is 1000 — the uid the API container runs as — can avoid the root-owned tree by
pre-creating it as root and running the bootstrap unprivileged:

```bash
sudo install -d -m 0777 /var/lib/seamnex/{instances,backups,scans,trivy-cache,catalog-repo,prometheus-targets,traefik-dynamic,traefik-static}
sudo install -d -m 0700 -o 1000 -g 1000 /var/lib/seamnex/secrets
pnpm bootstrap:production
```

Either way it validates `.env` and stops with every problem named; fix them and run it again. On a
host that passes, it creates the state tree and the two key files, renders the realm, the platform
routers and the edge's static configuration, installs the workspace, builds `seamnex-api` and
`seamnex-web`, applies the schema, brings the stack up, waits for the realm import and reconciles
the Keycloak admin client, then polls
`https://app.<domain>/api/v1/readyz` until it answers. The poll is 600 s unless `--wait=<seconds>`
says otherwise, and it needs the host to reach its own public name — a NAT host without hairpin to
its public address times out here while the edge is healthy.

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

The tunnel target is `SEAMNEX_KC_HOST_PORT` (8082 by default): `KC_HOSTNAME_ADMIN` pins
`http://127.0.0.1:<port>`, so a browser that reaches the console on another port is redirected to
one it cannot resolve.

In realm `seamnex`, create the person's account, set a password, and assign realm role `R1` (full
administrator) — or map the `seamnex-admins` group to `R1` if you want the group to carry it. That
account then signs in at `https://app.<domain>/`. Rotate `KEYCLOAK_ADMIN_PASSWORD` once it exists.

### 6. Acquire the catalogue and deploy one product

The install ships no catalogue documents, and the scanner has no advisory database until it is
seeded: a `cached` scan refuses to run without one, and the deployment's Apply stage blocks rather
than passing. Seed it once, and refresh it on a schedule (`SEAMNEX_SCAN_DB_MAX_AGE_HOURS` defaults
to 168 h, after which scans block again):

```bash
pnpm scan:db:update   # writes /var/lib/seamnex/trivy-cache
```

From the console, **Catalog → Sync from source**, or from the host with a bearer token for an account
holding `metadata.manage` (there is no device flow: the console holds the session, the CLI takes the
token):

```bash
SEAMNEX_API_URL=https://app.<domain>/api/v1 SEAMNEX_API_TOKEN=<R1 token> \
  pnpm catalog:sync --ref catalog-2026.12.0
```

Then open an entry under **Catalog** and press **Deploy**, accept the plan and watch the job. A
deployment that reaches `succeeded` and whose URL answers over HTTPS is AC-19's evidence: catalogue,
render, policy, build, Docker, edge routing and the job queue in one path.

### 7. Take a backup

**Instances → instance → Backups** starts an instance backup; let it finish. **Governance → Recovery**
then takes the platform set, and the same page runs a restore drill against it. The instance backup
proves the dump and object-store path; the platform set is what a host-portable restore needs
(NFR-6.3). Confirm the archive is encrypted to the recipient from step 2.

## Verify

`pnpm bootstrap:production:check` repeats everything that can be checked without changing anything:

| Check     | Passing answer                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Toolchain | `node … satisfies`, `pnpm 11.x`, `docker and docker compose v2 are available`                                                  |
| `.env`    | no problem line: every required value set, no placeholder, hosts and paths valid                                               |
| Readiness | `ready at https://app.<domain>/api/v1/readyz (postgres:ok, redis:ok, idp:ok)`                                                  |
| Posture   | the lines naming the first account, the empty catalogue, Mailpit, the missing Alertmanager, the age escrow and the public URLs |

It does not inspect the state tree, the rendered realm or the projected routers, and it fails when
the public name is unreachable. Then the four facts the command cannot see:

| Fact (AC-19)                                          | Where to look                                                 |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| A real user signs in                                  | the account from step 5 reaches the console over public HTTPS |
| A product deploys from version-controlled definitions | the deployment from step 6 reached `succeeded`                |
| The product is reachable over public HTTPS            | `https://<slug>.<domain>/` presents a valid certificate       |
| A backup can be restored                              | the archive decrypts with the identity from step 2            |

## Day-2 operations

| Task                      | Command                                                                                   |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| Start or converge         | `pnpm prod:stack`                                                                         |
| Stop (keeps volumes)      | `pnpm prod:stack:down`                                                                    |
| Follow logs               | `pnpm prod:stack:logs <service>`                                                          |
| Reconcile Keycloak client | `SEAMNEX_STACK=production pnpm kc:admin`                                                  |
| Verify                    | `pnpm bootstrap:production:check`                                                         |
| Observability             | `pnpm prod:stack --profile observability` (VictoriaLogs + Prometheus, no published ports) |
| Refresh advisories        | `pnpm scan:db:update` (weekly; a stale cache blocks deployments)                          |
| Update                    | check out the tag, rebuild the two images, then re-run the bootstrap                      |

An update is three steps, and the rebuild is not optional: compose builds only when `seamnex-api`
and `seamnex-web` are absent, and `pull_policy: never` keeps an existing tag, so a re-run alone
leaves the old binaries answering `healthz` with the old version.

```bash
git fetch --tags && git checkout <tag>
docker compose --env-file .env -f docker/compose.prod.yml build api web
sudo env "PATH=$PATH" pnpm bootstrap:production
```

`pnpm prod:stack --build` does the same rebuild and convergence in one call; it runs the preflight,
not the workspace install or the catalogue projection.

A release also publishes both images to `ghcr.io/orbivort/seamnex`, tagged with the version and, on a
stable release, `latest` and the minor line (ADR-BE-47). The stack keeps its local image names, so
consuming one is a login, a pull and a re-tag:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <user> --password-stdin   # the packages are private
docker pull ghcr.io/orbivort/seamnex/seamnex-api:<version>
docker tag  ghcr.io/orbivort/seamnex/seamnex-api:<version> seamnex-api
```

`pull_policy: never` and the local `image:` name are unchanged, so the re-tag is what makes compose run
the pulled image; `GET /api/v1/healthz` then reports the version it was built from. Deploy by digest
(`seamnex-api@sha256:…`) when the number is not enough — the release run's summary prints it. The
published `seamnex-web` image carries the portal URL it was built with (`VITE_PORTAL_URL` is compiled
into the console), so a host answering at another name still builds its own web image. The API image
is the portable one.

Certificates renew themselves: the edge stores them in the `acmedata` volume and renews before expiry.
Losing that volume forces a re-issue, which is why it is in the platform backup set. A drill against
the staging directory is one line in `.env` (`SEAMNEX_TRAEFIK_ACME_CASERVER`) — staging certificates
are not trusted by a browser, so switch back for the real run and drop the volume: a stored
certificate is reused until it expires, whatever issued it.

Secrets never rotate themselves. `POSTGRES_PASSWORD`, the Keycloak admin password, the S3 keys and
`N8N_ENCRYPTION_KEY` are edited in `.env` and applied by `pnpm prod:stack`; the root key and the
admin-client secret are files and are rotated by replacing them deliberately (rotating the root key
makes every stored credential unreadable until it is re-entered).

## Verify with a private CA

A host with no public zone cannot finish step 4: the edge issues only through ACME, and no public CA
can validate a private name. `docker/acme-test/compose.yml` runs pebble as a private ACME server, so
the rest of the path — render, routing, issuer, cookies, deploy — is exercised for real on
`seamnex.test`; only the signature on the certificate differs. It is a separate compose project, so
`pnpm check:images` and `pnpm check:compose` never see it. Use `.test`, not `.local`: `.local` is
reserved for mDNS and special-cased by several clients.

```bash
# 1. The edge's network, labelled the way compose labels its own, then the CA.
docker network inspect seamnex-control >/dev/null 2>&1 || docker network create \
  --label com.docker.compose.network=seamnex-control \
  --label com.docker.compose.project=seamnex \
  --label com.docker.compose.version="$(docker compose version --short)" seamnex-control
docker compose -f docker/acme-test/compose.yml up -d

# 2. The edge trusts the endpoint's bundle; the host and the browser trust the root it issues from.
sudo install -d -m 0777 /var/lib/seamnex/acme-ca
tmp="$(mktemp)"
docker cp "$(docker compose -f docker/acme-test/compose.yml ps -q pebble):/test/certs/pebble.minica.pem" "$tmp"
sudo install -m 0644 "$tmp" /var/lib/seamnex/acme-ca/pebble-minica.pem
curl -sS --cacert /var/lib/seamnex/acme-ca/pebble-minica.pem \
  https://127.0.0.1:15000/roots/0 | sudo tee /var/lib/seamnex/acme-ca/pebble-root.pem >/dev/null
rm -f "$tmp"

# 3. The zone resolves for the host (WSL rewrites /etc/hosts on restart unless generateHosts=false).
echo '127.0.0.1 app.seamnex.test auth.seamnex.test' | sudo tee -a /etc/hosts
```

`.env` then carries the private zone and the two CA settings: `SEAMNEX_PUBLIC_HOSTNAME=app.seamnex.test`,
`SEAMNEX_IDP_HOSTNAME=auth.seamnex.test`, `SEAMNEX_INGRESS_DOMAIN=seamnex.test`,
`SEAMNEX_TRAEFIK_ACME_EMAIL=operations@seamnex.test`,
`VITE_PORTAL_URL=https://app.seamnex.test/portal/`,
`SEAMNEX_TRAEFIK_ACME_CASERVER=https://pebble:14000/dir`, and
`SEAMNEX_ACME_CA_CERTIFICATES=/etc/traefik/acme-ca/pebble-minica.pem`.

The bootstrap's readiness probe is a `fetch` that validates the chain, so the issuing root travels in
the environment:

```bash
sudo env "PATH=$PATH" NODE_EXTRA_CA_CERTS=/var/lib/seamnex/acme-ca/pebble-root.pem \
  pnpm bootstrap:production
```

The same bootstrap renders the CA directory into the edge's static configuration
(`/var/lib/seamnex/traefik-static/traefik.yml`) before `up`: Traefik's `--configFile` makes it ignore
every CLI flag, so the value in `.env` is only effective after a bootstrap or `pnpm prod:stack` run.

A browser needs the same root imported (`pebble-root.pem`), and one extra `/etc/hosts` line per
product slug: pebble skips the HTTP-01 dial, but the browser does not. From the Windows side the edge
is at the WSL address (`wsl hostname -I`), which changes across restarts.

Returning this host to a public CA is three changes, not one: restore `SEAMNEX_TRAEFIK_ACME_CASERVER`
(and clear `SEAMNEX_ACME_CA_CERTIFICATES`), remove the hosts entries, and delete the stored
certificates — `docker volume rm seamnex_acmedata` — because the edge keeps serving the pebble-signed
certificate until it expires.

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
| `sudo: pnpm: command not found`           | Sudo's `secure_path` omits the Node shim: `sudo env "PATH=$PATH" pnpm …`.                                                  |
| A deployment fails at the scan stage      | The advisory cache is empty or older than `SEAMNEX_SCAN_DB_MAX_AGE_HOURS`: `pnpm scan:db:update`.                          |
| Starting over from nothing                | `pnpm prod:stack:down -v` (**deletes the data volumes**), remove `/var/lib/seamnex` and `.env`, then re-run the bootstrap. |

`down -v` leaves the state tree, the secrets and the age identity in place on purpose: removing them
abandons the backups they decrypt.
