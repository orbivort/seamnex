# Deploy a production host

`pnpm bootstrap:production` installs a host the internet reaches: one public origin for the console,
portal and API, an identity provider on its own name, products on a zone, and ACME certificates
(ADR-BE-46). The stack is `docker/compose.prod.yml`, not the loopback development file. This is the
runbook for NFR-6.2, NFR-5.2, S-9 and AC-19; [`bootstrap.md`](bootstrap.md) covers the development
host.

## What the install serves

| Surface           | URL                            | Served by                                        |
| ----------------- | ------------------------------ | ------------------------------------------------ |
| Console           | `https://app.<domain>/`        | `web` (nginx, console bundle at the root)        |
| Portal            | `https://app.<domain>/portal/` | `web` (same image, portal bundle under a prefix) |
| Control plane API | `https://app.<domain>/api/v1`  | `api`, routed by the edge                        |
| Identity provider | `https://auth.<domain>`        | `keycloak` (public issuer)                       |
| Products          | `https://<slug>.<domain>/`     | `traefik` → the product container                |

One origin keeps the session cookie and CSRF check same-site, so the console needs no CORS exception.
TLS is Let's Encrypt over ACME HTTP-01; publish both 80 and 443.

## Prerequisites

| Requirement  | Detail                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| OS           | Linux. The state tree is `/var/lib/seamnex` with the same spelling inside and outside containers.                      |
| Access       | Root (or sudo) for the first run; the `docker` group (or sudo) for day-2 commands.                                     |
| Node.js      | `package.json` `engines.node` (24.15 – below 25); a system-wide install is easier to see from `sudo` than an nvm shim. |
| pnpm         | `package.json` `packageManager` (11.21), activated with Corepack.                                                      |
| Docker       | Engine with **Compose v2**. Docker Desktop is a development host, not this.                                            |
| age          | The `age` package (`age-keygen`) for step 2. The API image carries `age` for containers.                               |
| git          | For the checkout, `git fetch --tags` on update, and the build identity in step 3.                                      |
| Resources    | 4 vCPU, 8 GB RAM, 60 GB free. Two images, 22 services (26 with `--profile observability`).                             |
| DNS          | `A`/`AAAA` for `app.<domain>` and `auth.<domain>`, plus `*.<domain>` for products, all pointing at this host.          |
| Ports        | 80 and 443 open inbound. 5432, 8025 and 8082 bind loopback only.                                                       |
| Network      | Outbound 443 for image pulls, packages, ACME and the catalogue source (`github.com` by default).                       |
| Git checkout | The repository at the version you intend to install; the bootstrap builds images from this tree.                       |

`<domain>` is `SEAMNEX_INGRESS_DOMAIN`. `app` and `auth` are reserved labels; a product with either
slug would collide with the platform's own routers.

## What the install writes

| Path                                  | Contents                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| `/var/lib/seamnex/instances`          | Render sets and source checkouts for deployed products                        |
| `/var/lib/seamnex/backups`            | Dumps and archives before encryption and upload                               |
| `/var/lib/seamnex/scans`              | Image tar and scanner report written at a deployment's Apply stage            |
| `/var/lib/seamnex/trivy-cache`        | The offline advisory database (seeded by `pnpm scan:db:update`)               |
| `/var/lib/seamnex/catalog-repo`       | The catalogue checkout (content is not shipped, ADR-BE-42)                    |
| `/var/lib/seamnex/prometheus-targets` | `file_sd` targets written per instance                                        |
| `/var/lib/seamnex/traefik-dynamic`    | Platform routers (rendered) and instance routers (projected by the API)       |
| `/var/lib/seamnex/traefik-static`     | The edge's static configuration, rendered from `.env`                         |
| `/var/lib/seamnex/acme-ca`            | A private ACME endpoint's trust bundle; empty on a public install             |
| `/var/lib/seamnex/secrets`            | `0700`, owned by uid 1000: root key, admin-client secret, probe, age identity |

`temp/realm/prod/realm.json` is generated on every bootstrap from `platform/realm/realm.json`; the
development users file is never rendered.

## Ports

| Port | Service                            | Reachable from                   |
| ---- | ---------------------------------- | -------------------------------- |
| 80   | Edge (ACME challenge, redirect)    | the internet                     |
| 443  | Edge (console, API, IdP, products) | the internet                     |
| 5432 | PostgreSQL                         | loopback (dump/restore helper)   |
| 8025 | Mailpit                            | loopback (the notification sink) |
| 8082 | Keycloak admin console             | loopback (through an SSH tunnel) |

Everything else is reached on `seamnex-control` and publishes nothing. Prometheus and VictoriaLogs
publish no port even with the observability profile; local probes run inside a container:

```bash
docker compose --env-file .env -f docker/compose.prod.yml exec prometheus \
  wget -qO- http://127.0.0.1:9090/-/healthy
docker compose --env-file .env -f docker/compose.prod.yml exec prometheus \
  wget -qO- http://victoria-logs:9428/health
```

## Procedure

### 1. Install the toolchain

```bash
node --version          # must satisfy package.json engines.node
corepack enable
pnpm --version          # prints the 11.21.0 pinned by packageManager
docker info             # the daemon must answer (root, or the docker group)
docker compose version  # v2: `docker compose`, not `docker-compose`
git --version
age --version           # `age-keygen` is what step 2 needs
```

`corepack prepare` is unnecessary: the `packageManager` field is what Corepack reads. Check the
toolchain with the PATH the bootstrap will see (`sudo env "PATH=$PATH" node --version`).

### 2. Generate the backup identity

Backups are encrypted to an age recipient, and the identity that decrypts them cannot be regenerated:

```bash
sudo install -d -m 0700 /var/lib/seamnex/secrets
sudo age-keygen -o /var/lib/seamnex/secrets/age-identity   # created 0600
sudo age-keygen -y /var/lib/seamnex/secrets/age-identity   # prints the public key (age1…)
```

Keep a copy off this host before going further; without it a backup can be uploaded and never
restored. The bootstrap gives the directory and identity to uid 1000 when run as root; an identity
created later needs `chown 1000:1000 /var/lib/seamnex/secrets/age-identity`.

### 3. Write `.env`

`.env` is the only environment file this install reads. On a host with no `.env`, the first run seeds
it from `.env.production.example` and stops with the failing values named. Writing it first is
explicit and keeps it `0600`:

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

`SEAMNEX_DOCKER_PATH_MAP` stays empty and `SEAMNEX_ROOT_KEY_STRICT_MODE` stays `1`; preflight refuses
anything else. A value beginning `change-me` is refused. A private CA is the only addition to this
table; see [Verify with a private CA](#verify-with-a-private-ca).

### 4. Run the bootstrap

```bash
sudo env "PATH=$PATH" pnpm bootstrap:production
```

`env "PATH=$PATH"` matters: sudo's `secure_path` omits nvm, volta or Corepack shims. `HOME` is still
`/root` under sudo, so the dependency install and a seeded `.env` land in the checkout owned by root.
Either run day-2 commands with sudo or hand the tree back:

```bash
sudo chown -R "$(id -u):$(id -g)" node_modules .turbo .env
```

An operator whose uid is 1000 (the API container's uid) can avoid the root-owned tree by pre-creating
the state tree as root and running the bootstrap unprivileged:

```bash
sudo install -d -m 0777 /var/lib/seamnex/{instances,backups,scans,trivy-cache,catalog-repo,prometheus-targets,traefik-dynamic,traefik-static}
sudo install -d -m 0700 -o 1000 -g 1000 /var/lib/seamnex/secrets
pnpm bootstrap:production
```

The bootstrap validates `.env` and names every problem. On success it creates the state tree and key
files, renders the realm, platform routers and edge static configuration, installs the workspace,
builds `seamnex-api` and `seamnex-web`, applies the schema, brings the stack up, waits for the realm
import, reconciles the Keycloak admin client, and polls `https://app.<domain>/api/v1/readyz`. The poll
lasts 600 s unless `--wait=<seconds>` overrides it, and it needs the host to reach its own public name:
a NAT host without hairpin times out here while the edge is healthy.

Success ends with:

```text
[bootstrap] ready at https://app.example.com/api/v1/readyz (postgres:ok, redis:ok, idp:ok)
[bootstrap] this host is installed and verified.
```

A readiness failure says whether the API, the edge or DNS/TLS is at fault. Every step is idempotent;
fix the cause and re-run.

### 5. Create the first operator

The realm has no `dev-*` accounts. Sign in to the admin console through a tunnel; it is pinned to the
loopback port, never the public edge:

```bash
ssh -L 8082:127.0.0.1:8082 root@<host>
# then open http://127.0.0.1:8082/admin/ and sign in as KEYCLOAK_ADMIN
```

The tunnel target is `SEAMNEX_KC_HOST_PORT` (default 8082); `KC_HOSTNAME_ADMIN` pins the browser origin
to it. In realm `seamnex`, create the account, set a password, and assign realm role `R1` (full
administrator) — or map the `seamnex-admins` group to `R1`. That account then signs in at
`https://app.<domain>/`. Rotate `KEYCLOAK_ADMIN_PASSWORD` once it exists.

### 6. Acquire the catalogue and deploy one product

The scanner has no advisory database until it is seeded: a `cached` scan refuses to run without one
and the deployment's Apply stage blocks. Seed it once and refresh it on a schedule
(`SEAMNEX_SCAN_DB_MAX_AGE_HOURS` defaults to 168 h, after which scans block again):

```bash
pnpm scan:db:update   # writes /var/lib/seamnex/trivy-cache
```

From the console, use **Catalog → Sync from source**, or from the host with a bearer token for an
account holding `metadata.manage`:

```bash
SEAMNEX_API_URL=https://app.<domain>/api/v1 SEAMNEX_API_TOKEN=<R1 token> \
  pnpm catalog:sync --ref catalog-2026.12.0
```

Open an entry under **Catalog** and press **Deploy**, accept the plan and watch the job. A deployment
that reaches `succeeded` and answers over HTTPS is AC-19's evidence: catalogue, render, policy, build,
Docker, edge routing and the job queue in one path.

### 7. Take a backup

**Instances → instance → Backups** starts an instance backup; let it finish. **Governance → Recovery**
then takes the platform set and runs a restore drill. The instance backup proves the dump and
object-store path; the platform set is what a host-portable restore needs (NFR-6.3). Confirm the
archive is encrypted to the recipient from step 2.

## Verify

`pnpm bootstrap:production:check` checks everything without changing anything:

| Check     | Passing answer                                                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| Toolchain | `node … satisfies`, `pnpm 11.x`, `docker and docker compose v2 are available`                                  |
| `.env`    | no problem line: every required value set, no placeholder, hosts and paths valid                               |
| Readiness | `ready at https://app.<domain>/api/v1/readyz (postgres:ok, redis:ok, idp:ok)`                                  |
| Posture   | the lines naming the first account, empty catalogue, Mailpit, missing Alertmanager, age escrow and public URLs |

It does not inspect the state tree, the rendered realm or the projected routers, and it fails when the
public name is unreachable. Then check the facts it cannot see:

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

An update is three steps; the rebuild is not optional because compose builds only when `seamnex-api`
and `seamnex-web` are absent and `pull_policy: never` keeps an existing local tag:

```bash
git fetch --tags && git checkout <tag>
docker compose --env-file .env -f docker/compose.prod.yml build api web
sudo env "PATH=$PATH" pnpm bootstrap:production
```

`pnpm prod:stack --build` does the rebuild and convergence in one call (preflight included, but not the
workspace install or catalogue projection).

A release publishes both images to `ghcr.io/orbivort/seamnex` as `seamnex-api` and `seamnex-web`,
tagged with the version plus `latest` and the minor line on stable releases (ADR-BE-47). The stack
keeps its local names, so consuming a published image is login, pull and re-tag:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <user> --password-stdin   # the packages are private
docker pull ghcr.io/orbivort/seamnex/seamnex-api:<version>
docker tag  ghcr.io/orbivort/seamnex/seamnex-api:<version> seamnex-api
```

`pull_policy: never` and the local `image:` name are unchanged, so the re-tag is what makes compose run
the pulled image; `GET /api/v1/healthz` reports its version. Deploy by digest
(`seamnex-api@sha256:…`) when the version is not enough. `seamnex-web` embeds `VITE_PORTAL_URL`, so a
host answering at another name builds its own web image; the API image is the portable one. Until the
repository variable `SEAMNEX_PORTAL_URL` is set, a release builds the web image and console tarball
with the reserved placeholder `https://app.example.com/portal/`.

The edge stores certificates in the `acmedata` volume and renews before expiry; losing that volume
forces a re-issue, so it is in the platform backup set. Test ACME with a staging directory via
`SEAMNEX_TRAEFIK_ACME_CASERVER`: staging certificates are untrusted, so switch back and delete the
volume afterwards, because a stored certificate is reused until it expires.

Secrets do not rotate themselves. Edit `POSTGRES_PASSWORD`, the Keycloak admin password, the S3 keys
and `N8N_ENCRYPTION_KEY` in `.env`, then apply with `pnpm prod:stack`. The root key and admin-client
secret are files rotated deliberately (rotating the root key makes stored credentials unreadable until
re-entered).

## Verify with a private CA

A host without a public zone cannot finish step 4. `docker/acme-test/compose.yml` runs Pebble as a
private ACME server so rendering, routing, issuer, cookies and deploy can be exercised on
`seamnex.test`; only the certificate signature differs. It is a separate compose project, so
`pnpm check:images` and `pnpm check:compose` never see it. Use `.test`, not `.local`.

```bash
# 1. The edge's network (labelled as compose would), then the private CA.
docker network inspect seamnex-control >/dev/null 2>&1 || docker network create \
  --label com.docker.compose.network=seamnex-control \
  --label com.docker.compose.project=seamnex \
  --label com.docker.compose.version="$(docker compose version --short)" seamnex-control
docker compose -f docker/acme-test/compose.yml up -d

# 2. The edge trusts the endpoint's bundle; the host and browser trust the root it issues from.
sudo install -d -m 0777 /var/lib/seamnex/acme-ca
tmp="$(mktemp)"
docker cp "$(docker compose -f docker/acme-test/compose.yml ps -q pebble):/test/certs/pebble.minica.pem" "$tmp"
sudo install -m 0644 "$tmp" /var/lib/seamnex/acme-ca/pebble-minica.pem
curl -sS --cacert /var/lib/seamnex/acme-ca/pebble-minica.pem \
  https://127.0.0.1:15000/roots/0 | sudo tee /var/lib/seamnex/acme-ca/pebble-root.pem >/dev/null
rm -f "$tmp"

# 3. Resolve the private zone on the host.
echo '127.0.0.1 app.seamnex.test auth.seamnex.test' | sudo tee -a /etc/hosts
```

Set in `.env`:

```text
SEAMNEX_PUBLIC_HOSTNAME=app.seamnex.test
SEAMNEX_IDP_HOSTNAME=auth.seamnex.test
SEAMNEX_INGRESS_DOMAIN=seamnex.test
SEAMNEX_TRAEFIK_ACME_EMAIL=operations@seamnex.test
VITE_PORTAL_URL=https://app.seamnex.test/portal/
SEAMNEX_TRAEFIK_ACME_CASERVER=https://pebble:14000/dir
SEAMNEX_ACME_CA_CERTIFICATES=/etc/traefik/acme-ca/pebble-minica.pem
```

The bootstrap's readiness probe validates the chain, so carry the issuing root:

```bash
sudo env "PATH=$PATH" NODE_EXTRA_CA_CERTS=/var/lib/seamnex/acme-ca/pebble-root.pem \
  pnpm bootstrap:production
```

The bootstrap renders the ACME email and directory URL into
`/var/lib/seamnex/traefik-static/traefik.yml` before `up`; `--configFile` makes Traefik ignore CLI
flags, so a change to either takes effect on the next bootstrap or `pnpm prod:stack` run.

A browser needs `pebble-root.pem` imported and one `/etc/hosts` entry per product slug (Pebble skips
the HTTP-01 dial, the browser does not). From Windows, the WSL edge is at `wsl hostname -I`, which
changes across restarts.

Returning to a public CA takes three changes: restore `SEAMNEX_TRAEFIK_ACME_CASERVER`, clear
`SEAMNEX_ACME_CA_CERTIFICATES`, remove the hosts entries, and delete the stored certificates
(`docker volume rm seamnex_acmedata`), because the edge serves the Pebble certificate until it expires.

## Known gaps

| Gap                       | Why, and what to do                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Mail is a sink            | Notifications go to Mailpit on `127.0.0.1:8025` through its HTTP API; there is no SMTP relay to a real inbox. |
| No alert receiver         | Prometheus evaluates `docker/observability/alerts.yml`, but no Alertmanager is configured: add a receiver.    |
| Single host               | The stack assumes one host and one Docker daemon; there is no multi-node story.                               |
| Off-host restore          | Recovery is a console procedure; the bootstrap does not restore a platform set.                               |
| Registry publication      | Releases publish both images to GHCR (ADR-BE-47), but this runbook still builds on the host.                  |
| Firewall and OS hardening | The host's responsibility; this install assumes a dedicated machine.                                          |

## Troubleshooting

| Symptom                                   | Action                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Bootstrap lists `.env` problems           | Fix the named values; a placeholder is never accepted.                                                                     |
| `required variable … is missing a value`  | `pnpm prod:stack` reads `.env`; the variable is empty or absent there.                                                     |
| ACME never issues                         | Port 80 must be reachable from the internet and the name must resolve to this host.                                        |
| `readyz` times out but the API is healthy | The bootstrap's diagnosis names the edge or DNS/TLS; read `pnpm prod:stack:logs traefik`.                                  |
| The realm import failed                   | `pnpm prod:stack:logs keycloak-config-cli`; it is one-shot and exits non-zero on failure.                                  |
| Sign-in loops back to the IdP             | `AUTH_ISSUER_URL` must be `https://auth.<domain>/realms/seamnex`; the container reaches the same realm at `keycloak:8080`. |
| A product answers 404 at the edge         | The router is projected after deployment; check `traefik-dynamic` and the edge logs.                                       |
| A backup cannot be restored               | The age identity is missing or created by root without the ownership fix; re-run the bootstrap.                            |
| `sudo: pnpm: command not found`           | Sudo's `secure_path` omits the Node shim: `sudo env "PATH=$PATH" pnpm …`.                                                  |
| A deployment fails at the scan stage      | The advisory cache is empty or older than `SEAMNEX_SCAN_DB_MAX_AGE_HOURS`: run `pnpm scan:db:update`.                      |
| Starting over from nothing                | `pnpm prod:stack:down -v` (**deletes data volumes**), remove `/var/lib/seamnex` and `.env`, then re-run the bootstrap.     |

`down -v` leaves the state tree, secrets and age identity in place on purpose: removing them abandons
the backups they decrypt.
