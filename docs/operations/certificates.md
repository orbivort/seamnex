# Certificates

Two certificate stories meet here: the development CA that signs TLS for the Vite dev servers and the
development edge, and the deployment edge that terminates TLS for products (ADR-BE-39, NFR-4.1). The
generation code is `packages/config/vite/dev-cert.ts`; if this page disagrees with it, the module wins.
Production ACME is covered in [`production.md`](production.md).

## What exists

`temp/` is untracked and preserved by `pnpm clean`, so no clean or install removes the certificates.

| Artefact                    | Path                            | Lifetime       | Consumed by                       |
| --------------------------- | ------------------------------- | -------------- | --------------------------------- |
| Development CA certificate  | `temp/certs/dev-ca.crt`         | 3650 days      | the client trust store, once      |
| Development CA private key  | `temp/certs/dev-ca.key`         | as the CA      | signing the leaf                  |
| Leaf certificate            | `temp/certs/dev.crt`            | 365 days       | Vite `https` and the dev edge     |
| Leaf private key            | `temp/certs/dev.key`            | as the leaf    | Vite `https` and the dev edge     |
| Cache metadata              | `temp/certs/dev.json`           | informational  | reuse decision (names and IPs)    |
| OpenSSL inputs and serial   | `dev-ca.cnf`, `dev.cnf`, `.srl` | scratch        | `openssl`                         |
| Certificate signing request | `temp/certs/dev.csr`            | one generation | deleted immediately after signing |
| Generation lock             | `temp/certs/.generation.lock`   | one generation | the process minting the pair      |

## The two objects

| Field               | Development CA                     | Leaf                                                                                                       |
| ------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Subject             | `CN=Seamnex development CA`        | `CN=localhost`                                                                                             |
| Key and signature   | RSA 2048, SHA-256, self-signed     | RSA 2048, SHA-256, signed by the CA                                                                        |
| Validity            | 10 years                           | 1 year, reissued 7 days before expiry                                                                      |
| Basic constraints   | critical, `CA:TRUE, pathlen:0`     | critical, `CA:FALSE`                                                                                       |
| Key usage           | critical, `keyCertSign`, `cRLSign` | critical, `digitalSignature`, `keyEncipherment`                                                            |
| Extended key usage  | —                                  | `serverAuth`                                                                                               |
| Subject alternative | —                                  | `DNS:localhost`, `DNS:*.localhost`, `DNS:*.<SEAMNEX_INGRESS_DOMAIN>`, `IP:127.0.0.1`, `IP:0:0:0:0:0:0:0:1` |
| Key identifiers     | `SKID`                             | `AKID` matching the CA's `SKID`, own `SKID`                                                                |

A client cannot be taught to trust a self-signed end-entity certificate; a CA gives every client one
anchor to trust while the leaf is reissued annually. `pathlen:0` keeps the anchor from signing another
CA if `dev-ca.key` leaks from `temp/`.

## Lifecycle

`resolveDevCertificate(repoRoot)` runs synchronously inside Vite's config factory:

1. **Validate the cache.** On success it returns the three paths after a few file reads.
2. **Resolve OpenSSL.** `openssl` on `PATH`, then `SEAMNEX_DEV_CERT_OPENSSL`, then the Windows Git,
   Homebrew, MacPorts and `/usr/bin` locations. Without a binary the dev servers start over HTTP with
   a banner naming the variable.
3. **Take `temp/certs/.generation.lock`** and wait for another starter (portal and console are two
   processes against one directory). The lock is created with `wx`; a lock older than 60 s is reclaimed
   and a waiter gives up after 20 s.
4. **Re-validate under the lock**, then mint a missing/unusable CA and always a fresh leaf.
5. **Read the result back.** A pair that does not verify becomes a `reason` (the Vite banner) instead
   of an exception inside Node's TLS setup.

A warm start takes file reads; cold generation takes under a second. The cache is rejected and the
leaf reissued when any file or metadata is missing, the recorded names/IPs no longer cover the
required SANs, the leaf is within 7 days of expiry, the key does not match the certificate, the CA is
missing, not a CA, not self-signed, within 7 days of expiry or mismatched with its key, or the leaf was
not issued by the on-disk CA or fails signature verification. Editing `CERTIFICATE_NAMES` or
`CERTIFICATE_IPS` reissues on the next start.

## Trusting the CA

Trust is per client and is the developer's action; nothing installs a root. Point each client at
`temp/certs/dev-ca.crt`.

| Client                               | Command or path                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Chrome, Edge on Windows (user store) | `certutil -user -addstore Root temp\certs\dev-ca.crt` — restart the browser afterwards                       |
| macOS (login or system keychain)     | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain temp/certs/dev-ca.crt` |
| Chromium on Linux                    | `certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "Seamnex development CA" -i temp/certs/dev-ca.crt`          |
| System store on Debian-like Linux    | copy to `/usr/local/share/ca-certificates/` as a `.crt`, then `update-ca-certificates`                       |
| Firefox (any OS)                     | Settings → Certificates → Authorities → Import, "Trust this CA to identify websites"                         |
| Node, Playwright, `curl` on Node 24  | `NODE_EXTRA_CA_CERTS=temp\certs\dev-ca.crt`, or `node --use-system-ca` to read the Windows store             |

Firefox and Node keep their own stores; trusting the Windows store fixes the browser surfaces but not
scripted clients. If a stale anchor with the same subject is present, remove it first
(`certutil -user -delstore Root <thumbprint>`): two roots named `CN=Seamnex development CA` make the
client pick the wrong one and report a misleading signature failure.

## What each warning means

| Symptom                                                                     | Cause and fix                                                                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ERR_CERT_AUTHORITY_INVALID`                                                | CA not trusted, or rotated while the old anchor remains: trust `temp\certs\dev-ca.crt`, remove the stale root, restart browser                    |
| `ERR_CERT_COMMON_NAME_INVALID`                                              | Wrong host: use `localhost`, add the address to `CERTIFICATE_IPS`, or publish under `SEAMNEX_INGRESS_DOMAIN`                                      |
| `ERR_NAME_NOT_RESOLVED` in Node, `curl` or Playwright while a browser works | The OS resolver lacks the zone: run `pnpm dev:dns:apply`, then `pnpm dev:dns`                                                                     |
| `ERR_CERT_DATE_INVALID`                                                     | Clock skew puts `notBefore` in the future: fix the clock                                                                                          |
| Product URL shows `CN=TRAEFIK DEFAULT CERT`                                 | The edge is not serving the mounted leaf: `docker compose --env-file .env -f docker/compose.dev.yml up -d traefik`, or restart it after a reissue |
| `ERR_SSL_PROTOCOL_ERROR` or `ERR_CONNECTION_REFUSED`                        | The server fell back to plain HTTP: read the `[vite] dev server starting over http: …` banner                                                     |
| Key/value mismatch, CSR error, `does not verify against its key or its CA`  | Delete `temp/certs` and re-run `pnpm dev`                                                                                                         |
| `could not take .generation.lock within 20s`                                | Wait for the 60 s staleness window, or delete `temp/certs`                                                                                        |

A red interstitial is not a functional failure: the session is still TLS and `Secure` cookies still
work. Scripted clients abort the handshake outright. Never work around these errors with
`--ignore-certificate-errors`, `--allow-insecure-localhost` or `NODE_TLS_REJECT_UNAUTHORIZED=0`.

## Retention and rotation policy

`temp/certs` is a disposable local cache, not state, and holds two private keys. Keep it on a normal
start; delete and re-mint on a warning, after copying the directory elsewhere, or on a new machine. A
rotation costs a re-trust on every client, so do not delete it as routine cleanup.

- **Never commit it**; `git add -f temp/` would publish a CA private key.
- **Never copy it** between hosts, images, CI or backups; make test harnesses pass a scratch root to
  `resolveDevCertificate(repoRoot)` so they do not rotate the developer's anchor.
- Private keys are `0600` where supported (best-effort on Windows) and are development-only.

## The deployment edge is a different story

Products are served by the edge, which owns its own mode (ADR-BE-39):

| Mode       | Selected by                      | Behaviour                                                                                                                     |
| ---------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `internal` | `SEAMNEX_EDGE_TLS_MODE=internal` | the edge terminates with its default certificate on `127.0.0.1:8443`; in the development stack, the leaf from `temp/certs`    |
| `acme`     | `SEAMNEX_EDGE_TLS_MODE=acme`     | Traefik obtains a certificate for the public name through `SEAMNEX_TRAEFIK_ACME_EMAIL`; needs public DNS and published 80/443 |

`instance_route.tls_mode` records the mode per route and the console reports it. ACME is a gap in
[`bootstrap.md`](bootstrap.md#what-this-does-not-do); [`production.md`](production.md) runs `acme`.

### The development edge serves the same leaf

An internal route carries `tls: {}`, so Traefik terminates with its default certificate. Unset, that is
`CN=TRAEFIK DEFAULT CERT` (`*.traefik.default`), which fails both issuer and hostname checks. The
development stack points the edge at the same leaf:

| Piece        | Where                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------ |
| Declaration  | `docker/traefik/dynamic/tls.yml` — `tls.stores.default`                                          |
| Certificate  | `temp/certs/dev.crt` and `temp/certs/dev.key`, mounted read-only as `/certs/…`                   |
| Generated by | `packages/config/vite/dev-cert.ts` via `scripts/lib/edge-cert.mjs`, run by `scripts/compose.mjs` |

The leaf carries `DNS:*.<SEAMNEX_INGRESS_DOMAIN>`, which defaults to `*.seamnex.localhost`: one
wildcard covers every product slug with no per-deployment re-mint. The zone must be two labels deep
because no verifier matches `*.localhost`:

```text
openssl verify -CAfile temp/certs/dev-ca.crt -verify_hostname espocrm.localhost temp/certs/dev.crt
# error 62 at 0 depth lookup: hostname mismatch
openssl verify -CAfile ca.crt -verify_hostname orangehrm.seamnex.localhost leaf.crt
# leaf.crt: OK
```

That is why `.env.example` defaults `SEAMNEX_INGRESS_DOMAIN` to `seamnex.localhost` and the dev stack
runs a DNS service beside the edge.

### Name resolution, which a certificate cannot fix

Browsers map any `.localhost` name to loopback themselves (RFC 6761), so product URLs open in a browser
on a fresh machine. The operating system does not do this for subdomains: Node, `curl` and Playwright's
API context receive `ENOTFOUND`. `docker/dns` closes that gap without editing host resolvers:

| Piece        | Where                                                                |
| ------------ | -------------------------------------------------------------------- |
| Server       | `dns` service in `docker/compose.dev.yml`, CoreDNS pinned by tag     |
| Zone         | `docker/dns/Corefile`, rendered from `SEAMNEX_INGRESS_DOMAIN`        |
| Answer       | `<anything>.<zone>` → `127.0.0.1` (and `::1` for AAAA), nothing else |
| Host wiring  | `pnpm dev:dns:apply` — one Windows NRPT rule scoped to the zone      |
| Verification | `pnpm dev:dns` — service answer and OS answer, reported separately   |
| Removal      | `pnpm dev:dns:revert`                                                |

The NRPT rule is scoped to the one zone; replacing adapter DNS would loop every other lookup through
the container. On macOS and Linux the CLI prints the per-zone resolver entry instead of editing it.

- Without OpenSSL nothing is minted; `scripts/compose.mjs` reports why and the edge falls back to
  `CN=TRAEFIK DEFAULT CERT`.
- Browsers need no DNS setup; scripted clients need `pnpm dev:dns:apply`.
- A re-minted leaf needs an edge restart (`docker compose --env-file .env -f docker/compose.dev.yml
restart traefik`): the file provider watches YAML, not the mounted pair.

## References

- `packages/config/vite/dev-cert.ts` — generation, validation, locking and banner reasons.
- `packages/config/vite/app.ts` — attaches the pair to `server.https` and `preview.https`, and announces
  the HTTP fallback.
- [`bootstrap.md`](bootstrap.md) — the install path that ends with trusting this CA.
