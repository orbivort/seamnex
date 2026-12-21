# Security policy

**Applies to:** this repository — `apps/api`, `apps/portal`, `apps/console` and `packages/*` ·
**Owner:** platform maintainers and the security reviewer · **Last reviewed:** 2026-12-21 ·
**Version:** 1.2

Report vulnerabilities privately. This document covers the channel, what a report should contain, our
commitments, and what is in scope.

## Reporting a vulnerability

**Never report a vulnerability in a public issue, pull request, discussion or social post.** A public
report exposes every self-hosted deployment before a fix exists.

| Channel                          | How                                                                                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Private advisory** (preferred) | Repository **Security** tab → **Advisories** → **Report a vulnerability**. Only you and the maintainers can read it, and it stays private until an advisory is published.      |
| **Encrypted follow-up**          | Say in the advisory thread that you need encryption, **without technical details**; we reply with a key and fingerprint. Do not send a proof of concept unencrypted by choice. |

The advisory form is the only private channel; there is no dedicated security mailbox. If the form is
unavailable, open an issue that says only that you need a private security contact — no component,
technique or payload — and a maintainer will open a private channel. Never include production secrets,
customer or personal data, or live credentials. Reproduce against a test instance with test
identities, and redact logs and screenshots.

### What a report should include

A partial report is better than none; report anything uncertain and let us triage.

- **Summary** — the weakness in one or two sentences, naming the affected component (`apps/api`,
  `apps/portal`, a `packages/*` library, or a deployment asset).
- **Affected version and context** — commit SHA, tag or branch; `VITE_API_MODE` (`live` or `mock`),
  deployment topology, identity provider and whether the instance is reachable from an untrusted
  network.
- **Reproduction and proof of concept** — the shortest reliable sequence with prerequisites (role,
  entitlement, tenant, feature flag, configuration), the exact request or UI path, and a minimised
  script, transcript or screenshots. Do not read, modify or delete data you do not own.
- **Impact** — the trust boundary crossed, subjects or tenants affected, confidentiality, integrity or
  availability at stake, and what access the attack requires.
- **Assessment** — severity, CVSS vector, related CWEs or a suggested fix, if you have one.
- **Disclosure, credit and contact** — whether and when you plan to publish, the name or handle to
  credit (or a request for anonymity), and a safe way to reach you.

## What you can expect

| Stage                                   | Target                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------- |
| Acknowledgement of the report           | Within **2 business days**                                                                    |
| Triage: confirmation, scope, severity   | Within **5 business days** of acknowledgement                                                 |
| Status updates while the report is open | At least every **10 business days**, or immediately on a material change                      |
| Fix — Critical                          | **7 days** from triage                                                                        |
| Fix — High                              | **30 days** from triage                                                                       |
| Fix — Medium                            | **90 days** from triage                                                                       |
| Fix — Low                               | Next scheduled release                                                                        |
| Coordinated disclosure                  | **90 days** from acknowledgement, or **30 days** after a fixed release ships, whichever first |

We tell you our severity assessment and reasoning, including when we disagree that something is a
vulnerability, and give a revised date before a missed deadline passes. An advisory is published once
a fix is available, naming affected versions, impact, workarounds and credit unless you asked for
anonymity. Tell us at report time if you intend to disclose earlier or if the issue is already
exploited in the wild, so we can shorten the timeline.

Reports stay private and are shared only with those who need them to triage and fix. Your identity and
the report content are not published without consent, except where a legal obligation requires
disclosure.

### Safe harbour

We will not pursue or support legal action against researchers acting in good faith under this policy:
test only your own or an authorised instance, use the minimum access needed, do not exfiltrate or
retain data that is not yours, do not degrade service for other users, do not use social engineering or
physical intrusion, and give us the agreed time to fix before publishing. If in doubt, ask first. This
safe harbour covers this project's code only; it grants no rights over third-party systems or data.

## Scope

### Supported versions

This repository is **pre-1.0** with a single supported line: no long-term support branches or backports.

| Version or track                        | Supported                 | Notes                                                       |
| --------------------------------------- | ------------------------- | ----------------------------------------------------------- |
| `main` (latest commit)                  | Yes — full                | Fixes land here first.                                      |
| Latest tagged release (currently `0.x`) | Yes — security fixes only | A fix ships as a new patch tag; older tags are not patched. |
| Earlier tags, forks, vendored copies    | No                        | Re-test against `main` or the latest tag before reporting.  |

Supported runtimes are the pinned ones — Node.js 24 LTS (`engines.node`), PostgreSQL 18, Redis 7. A
defect that reproduces only outside those majors is an upgrade question, not a vulnerability.

### In scope

- **`apps/api` — control plane:** authentication and session handling (cookie, CSRF, forward-auth,
  step-up), the policy decision point and route policy, tenant and entitlement boundaries, Docker
  execution and container lifecycle, backup and restore, workflow execution, governance and
  break-glass, audit and error surfaces.
- **`apps/portal`, `apps/console`:** XSS and injection, unsafe rendering of server-supplied data,
  client-side authorisation trusting a client-provided role or hint, credential or token leakage, and
  CSRF in `live` mode.
- **`packages/api-client`:** transport, CSRF handling, error and `401` surfacing.
- **`packages/db`:** migrations, seeds and SQL construction.
- **`packages/domain`:** the capability matrix and authorisation model.
- **`packages/shell`, `packages/ui`, `packages/utils`, `packages/config`:** shared shell, components,
  utilities and build/lint configuration that ships to production.
- **Deployment assets owned by this project:** `docker/`, `platform/` (except vendored upstream
  fixtures), `scripts/`, and documented configuration defaults (proxy trust, cookies, key handling).

A vulnerability that appears only with a specific optional component enabled is still in scope — name
the component.

### Out of scope

- **The mock platform.** `VITE_API_MODE=mock` (`packages/mocks`, MSW handlers, fixtures) and
  `pnpm build:demo` are an in-browser simulation with no real authentication, data or network
  boundary; demo builds that bundle the mock worker are the same case.
- **Documented prototype gaps.** Workflow authoring is display-only (EX-2): node mapping edits remain
  out of scope. A way to bypass the session boundary that does exist is not.
- **Accepted risks.** The platform holds no password by design and delegates credential policy to the
  identity provider, and the development stub's PKCE exchange is self-certified. Both are recorded as
  accepted risk in ADR-BE-13; a report restating them without a new attack path is closed as accepted
  risk.
- **Development affordances reachable only in a development stack.** The identity shim, the
  `dev-admin` / `123456` seed, the `stub:` identity provider, the development root key in
  `temp/seamnex-root-key`, Mailpit and published dev ports are documented conveniences. They are in
  scope only when an instance presented as production exposes them — report that as "development
  affordance exposed in a production configuration".
- **Operator-side deployment decisions.** The domain and DNS zone, CA reachability, network exposure,
  host hardening, identity-provider policy, secret storage, and disabling documented safeguards on a
  self-hosted instance are the operator's responsibility. Misconfiguration is not a vulnerability
  unless our own defaults, templates or documentation caused it.
- **TLS termination is not one of those decisions.** The shipped edge terminates TLS on every route,
  serves plain HTTP only as a permanent redirect and ACME challenge, and enforces HSTS on generated
  routers (`ADR-BE-39`, NFR-4.1). A deployment of the shipped assets that exposes a product over plain
  HTTP is a project defect: report it. The development stack's self-signed certificate is covered by
  the development-affordance exception above.
- **Third-party software.** Vulnerabilities in upstream products (`upstream/*` in the catalogue
  checkout, Keycloak, PostgreSQL, Redis, Traefik, n8n, the S3 target) belong upstream; we will relay a
  report but cannot patch them. Dependency advisories are tracked by Renovate, and a CVE in a direct
  dependency with no reachable path through this code is maintenance, not a security report. Licence
  matters are covered by [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
- **Reports without a demonstrated security impact.** Scanner output with no proof of concept or
  attack path; missing hardening headers on their own; best-practice, style or information-only
  observations; self-XSS; issues requiring an already-compromised browser, host or dependency install;
  and behaviour on unsupported browsers or runtimes.
- **Volume denial of service, spam, social engineering, physical access, and credentials in public
  commit history that were never valid.** Tell us anyway if a secret looks live — we will rotate it and
  handle it as an incident.

A real weakness outside this list is still welcome; we would rather triage and decline than miss
something.

## Changes to this policy

The version and review date at the top identify the current text; the file history is the
authoritative record. The policy may be updated at any time, is reviewed at least once every 12 months
and before each release changing authentication, authorisation or the deployment surface. Reports are
handled under the policy in force when received; a later revision that improves our commitments
applies to open reports, and no revision retroactively weakens handling of a report already under way.
Where this policy conflicts with applicable law or a contractual obligation, those prevail.
