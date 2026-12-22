# Bootstrap a host

`pnpm bootstrap` installs the loopback development host (`docker/compose.dev.yml`) from a clean
checkout: one command, re-runnable, with a verifiable end state. It is the runbook for NFR-6.2,
NFR-6.3, S-9 and AC-19. A host the internet reaches uses
[`production.md`](production.md) instead.

## Prerequisites

| Requirement  | Detail                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------- |
| OS           | Linux is the host target. macOS and Windows work through Docker Desktop for a local install.  |
| Node.js      | `package.json` `engines.node` (24.15 or newer, below 25).                                     |
| pnpm         | `package.json` `packageManager` (11.21), activated with Corepack.                             |
| Docker       | Engine or Desktop with **Compose v2** (`docker compose`, not `docker-compose`).               |
| Resources    | 4 vCPU, 8 GB RAM, 40 GB free. The default profile runs 20 services; one is a one-shot.        |
| Network      | Outbound HTTPS for image pulls and package installation.                                      |
| Git checkout | The repository at the version you intend to install. The bootstrap installs the working tree. |

The bootstrap checks Node, pnpm and Docker (with Compose v2) and names the missing one. It does not
check the OS, resources or network.

## Ports

Everything binds to `127.0.0.1`; nothing in this install is reachable from another host.

| Port       | Service                        | Needed for                     |
| ---------- | ------------------------------ | ------------------------------ |
| 8080       | API (and readiness probe)      | verification, console proxy    |
| 5173, 5174 | Portal and console (Vite, TLS) | the browser surfaces           |
| 8082       | Keycloak                       | sign-in                        |
| 5432       | PostgreSQL                     | schema, seed, backups          |
| 6379       | Redis                          | job queue, rate limits         |
| 8443, 8081 | Traefik (product edge, TLS)    | deployed products              |
| 53         | CoreDNS (product zone)         | resolving product hosts        |
| 5678       | n8n                            | workflow steps                 |
| 9000       | S3 gateway (VersityGW)         | backup artefacts               |
| 8025, 1025 | Mailpit (SMTP and web)         | notifications, password resets |
| 9090, 9093 | Prometheus, Alertmanager       | dev stack (production: opt-in) |
| 9428       | VictoriaLogs                   | dev stack (production: opt-in) |

Traefik serves products over TLS at `https://<slug>.seamnex.localhost:8443`, using the development
leaf in `temp/certs` (`DNS:*.seamnex.localhost`). Browsers resolve `.localhost` names themselves; other
clients need `docker/dns` (`pnpm dev:dns:apply`, verified with `pnpm dev:dns`). See
[`certificates.md`](certificates.md#the-development-edge-serves-the-same-leaf). Port 80 is not
published: the development edge keeps the ACME challenge and HTTPS redirect internal.

Docker Desktop on Windows does not deliver file-provider watch events for host changes to the edge's
dynamic directory. After a route is projected or the leaf re-minted, restart the edge:
`docker compose --env-file .env -f docker/compose.dev.yml restart traefik` (Linux watches the directory
itself). `pnpm dev:stack` mints a missing leaf before `up`.

A `.env` written before the edge served TLS still says `SEAMNEX_PRODUCT_URL_SCHEME=http` and
`SEAMNEX_PRODUCT_URL_PORT=8020`, and lacks `SEAMNEX_EDGE_TLS_MODE`. `pnpm dev` refuses to start and
prints the values to change (`https`, `8443`, `internal`). The API logs a warning when it builds
product URLs with `http`.

The development stack starts the observability services (Prometheus, Alertmanager, VictoriaLogs,
Alloy, node-exporter) by default; the production stack keeps them opt-in with
`--profile observability`.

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

### 2. Run the bootstrap

```bash
pnpm bootstrap
```

It installs the workspace from the frozen lockfile, creates `.env` from `.env.example` only if absent,
writes the root key and Keycloak credential files if missing, brings up the stack (schema, services,
realm import and admin-client reconcile), seeds the identity mirror, projects whichever catalogue
checkout exists, and waits for `/api/v1/readyz`.

Success ends with:

```text
[bootstrap] ready at http://127.0.0.1:8080/api/v1/readyz (postgres:ok, redis:ok, idp:ok)
[bootstrap] this host is installed and verified.
```

A failing step stops the command and names itself. Every step is idempotent; fix the cause and re-run.

### 3. Acquire the catalogue

The install ships no catalogue documents and never creates one; a clean host serves an empty catalogue
until this step. Fetch a tag through the API (the same operation the console offers):

```bash
SEAMNEX_API_TOKEN=<R1 token> pnpm catalog:sync --ref catalog-2026.12.0
```

Without a token, use Catalog → "Sync from source" after the console is up. On an air-gapped host,
place a checkout and project it locally:

```bash
git clone --depth 1 --branch catalog-2026.12.0 https://github.com/orbivort/seamnex-catalog temp/catalog-repo
pnpm db:seed            # documents, into an empty catalogue
pnpm catalog:project    # environment declarations
```

Every path is idempotent. An interrupted sync is reported as a mixed tree rather than success; re-run
the same ref to repair it.

### 4. Start the console

The console is a Vite application, not a stack service:

```bash
pnpm dev:console
```

Open `https://localhost:5174` and sign in as `dev-admin`. The dev servers use a certificate from the
development CA in `temp/certs`; trust `temp/certs/dev-ca.crt` once
(`certutil -user -addstore Root temp\certs\dev-ca.crt` on Windows). The realm import provisions
`dev-admin`, `dev-auditor`, `dev-owner`, `dev-product`, `dev-user` and `dev-guest`; the seed assigns
their role bindings. See [`certificates.md`](certificates.md) for other clients and warnings.

### 5. Deploy one product

From the console: **Deployments → New deployment**, choose a catalogue entry, accept the plan and
watch the job. A deployment that reaches `succeeded` proves catalogue, render, policy, Docker, edge
routing and the job queue. A deployment stuck at `Resolve source` usually means the runtime
directories were not writable; re-run `pnpm bootstrap`.

### 6. Take a backup

From **Instances → instance → Backups**, start an instance backup and let it finish. Then use
**Governance → Recovery → Back up platform state** for the platform set. The instance backup proves the
dump and object-store path; the platform set is what a host-portable restore needs (NFR-6.3).

## Verify

`pnpm bootstrap:check` repeats every check that changes nothing:

| Check                  | Passing answer                                                                |
| ---------------------- | ----------------------------------------------------------------------------- |
| Toolchain              | `node … satisfies`, `pnpm 11.x`, `docker and docker compose v2 are available` |
| `.env` and credentials | `… is present`, no warning about the root key or the admin-client secret      |
| Readiness              | `ready at …/readyz (postgres:ok, redis:ok, idp:ok)`                           |
| Posture                | only the warnings listed under [Posture](#posture) that you accept            |

Then the two facts the command cannot see:

| Fact (AC-19)                                          | Where to look                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| A product deploys from version-controlled definitions | the deployment from step 5 reached `succeeded`                            |
| The instance set matches the reference                | **Deployments** lists the same set as the reference environment's capture |

## Re-run and recovery

| Symptom                                   | Action                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| A step failed and the cause is fixed      | `pnpm bootstrap` — it converges, it does not duplicate                                              |
| Unsure whether the host is installed      | `pnpm bootstrap:check`                                                                              |
| API is up but `/readyz` never turns green | `pnpm dev:stack:logs api`, then `pnpm bootstrap` again                                              |
| A container is crash-looping              | `pnpm dev:stack:logs <service>`, then `docker compose --env-file .env -f docker/compose.dev.yml ps` |
| The realm import failed                   | `pnpm dev:stack`, then `pnpm kc:check`                                                              |
| `.env` was edited into an unusable state  | restore the file from your copy — the bootstrap never overwrites it                                 |
| Starting over from nothing                | `pnpm dev:stack:down -v` then `pnpm bootstrap`; **`-v` deletes the data volumes**                   |

A re-run never rotates a credential, overwrites `.env`, re-creates an existing key file or deletes a
volume.

## Posture

The bootstrap prints these warnings on every run; a development host may legitimately answer yes to
some of them.

| Warning                              | What to do on a host that matters                                             |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD` is the example   | Change it, and `DATABASE_URL` with it, before the database holds anything     |
| `AUTH_PROVIDER=stub`                 | Not a sign-in; set `oidc` and point `AUTH_ISSUER_URL` at your provider        |
| `SEAMNEX_ROOT_KEY_STRICT_MODE=0`     | Set `1` on a POSIX host; it is `0` only because Docker Desktop reports `0777` |
| Root key file missing                | Restore it from escrow — stored credentials cannot be decrypted without it    |
| Keycloak admin-client secret missing | Regenerate with `pnpm dev:stack` or `pnpm kc:admin`                           |
| `PORT` is not `8080`                 | The stack publishes `127.0.0.1:8080`; update the Compose mapping too          |

TLS is not part of this install: the stack is loopback-only and expects a TLS-terminating edge.

## What this does not do

| Gap                                 | Why, and where it is tracked                                                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| ACME certificates                   | No public DNS name to validate; [`production.md`](production.md) publishes 80/443 and issues real certificates (ADR-BE-39, ADR-BE-46). |
| Production identities               | The realm import ships `dev-*` accounts; [`production.md`](production.md) renders a real realm without them.                           |
| A hosted console                    | The console is Vite (`pnpm dev:console`), not a container.                                                                             |
| Off-host restore                    | Recovery is a console procedure, not a bootstrap step.                                                                                 |
| A console "bootstrap review" screen | AC-37's remaining half needs an API operation, not a runbook.                                                                          |
| Firewall and OS hardening           | The host's responsibility; this install assumes a trusted network.                                                                     |

## Portability

NFR-6.3's test is a second host:

1. Export the definitions — the catalogue repository and the platform backup set — from the first host.
2. Install the second host with `pnpm bootstrap` (clean host, same version).
3. Restore the platform set from **Governance → Recovery** (identity provider and control plane first).
4. Confirm `/readyz`, deploy one product and compare the instance set with the first host's.

Nothing in steps 1 or 3 depends on host paths: the root key travels as an escrow reference and the
backup set records the key's id rather than the key.
