import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renderPlatformRoutesFromRepo } from './edge-routes.mjs';
import { assertHostname } from './hostname.mjs';
import { renderProductionRealmFromRepo } from './realm.mjs';
import { ensureSecretFile } from './secret-file.mjs';
import { renderTraefikStaticFromRepo } from './traefik-static.mjs';

/**
 * What a production host has to have before `docker/compose.prod.yml` can start (ADR-BE-46).
 *
 * The development stack could get away with a bootstrap that only creates `temp/` files: it is
 * loopback-only, it renders nothing, and a placeholder secret costs nothing. A production install is
 * the opposite — a missing value is a container that refuses to start, a hostname that was never set
 * is a certificate for the wrong name, and a state directory Docker created for a missing mount is a
 * deployment that fails at `EACCES` hours later. So this module owns three things, and the bootstrap
 * and `scripts/compose.mjs` both call it rather than each keeping a copy:
 *
 *   1. the values `.env` must carry, checked with the same messages `assertHostname` gives;
 *   2. the state tree under `/var/lib/seamnex`, its ownership, and the two key files the API mounts;
 *   3. the three generated files the stack reads at start — the production realm, the platform
 *      routers and the edge's static configuration — rendered from the tracked sources so a
 *      hostname or ACME setting never means editing a copy.
 *
 * `prepareProduction({ check: true })` performs (1) and nothing else, which is what `pnpm
 * bootstrap:production:check` reports.
 */

/**
 * The state root, and the reason it is a constant rather than a setting.
 *
 * `docker/compose.prod.yml` mounts these paths literally: a dump or archive helper is a sibling
 * `docker run` whose bind source the daemon resolves on the host, and the header of that file
 * explains that equal spellings are what let `SEAMNEX_DOCKER_PATH_MAP` stay empty. A configurable
 * root would therefore be a second spelling that silently disagrees with the mounts, so the
 * variables that name a path inside the tree are validated against these constants instead.
 *
 * They are POSIX strings rather than `path.join(...)` on purpose: these are container paths, the
 * comparison is against values in `.env`, and a Windows checkout must reach the same verdict as the
 * Linux host it describes.
 */
export const PRODUCTION_STATE_DIR = '/var/lib/seamnex';
export const PRODUCTION_SECRETS_DIR = `${PRODUCTION_STATE_DIR}/secrets`;
export const PRODUCTION_TRAEFIK_DIR = `${PRODUCTION_STATE_DIR}/traefik-dynamic`;
/**
 * The edge's static configuration, rendered from `docker/traefik/traefik.prod.yml` because
 * `--configFile` makes Traefik ignore every CLI flag. It is a file, not a directory: compose mounts
 * it at `/etc/traefik/traefik.yml`, and a missing source would be created as a directory Docker
 * cannot mount a file onto.
 */
export const PRODUCTION_TRAEFIK_STATIC_DIR = `${PRODUCTION_STATE_DIR}/traefik-static`;
export const PRODUCTION_TRAEFIK_STATIC_FILE = `${PRODUCTION_TRAEFIK_STATIC_DIR}/traefik.yml`;

/** A path inside the state tree, spelled the way the compose file and `.env` spell it. */
const statePath = (name) => `${PRODUCTION_STATE_DIR}/${name}`;
const secretPath = (name) => `${PRODUCTION_SECRETS_DIR}/${name}`;

/** The uid the API roles run as (`USER node` in `apps/api/Dockerfile`). */
const CONTAINER_UID = 1000;

/**
 * Trees the API writes into. `0777` is deliberate and matches `ensureRuntimeDirs`: the directory is
 * on the host, the writer is uid 1000 inside the container, and a bind mount carries the host mode.
 * `secrets/` is not in this list — it is `0700` and owned by the container user, because only the
 * platform reads it.
 */
const WRITABLE_DIRS = [
  'instances',
  'backups',
  'scans',
  'trivy-cache',
  'catalog-repo',
  'prometheus-targets',
  'traefik-dynamic',
  // The edge mounts this even when it is empty: a private ACME endpoint's bundle lives here, and a
  // missing bind source is a directory Docker creates silently rather than a file the edge can read.
  'acme-ca',
];

/**
 * The values the compose file marks `:?`. The second column is why it matters, because "set
 * POSTGRES_PASSWORD" is the compose error and an operator reading it deserves to know what it is.
 */
const REQUIRED = [
  ['SEAMNEX_PUBLIC_HOSTNAME', 'the host the console, portal and API are served on'],
  ['SEAMNEX_IDP_HOSTNAME', 'the identity provider host'],
  ['SEAMNEX_INGRESS_DOMAIN', 'the zone products are published under'],
  ['SEAMNEX_TRAEFIK_ACME_EMAIL', 'the ACME contact address'],
  ['VITE_PORTAL_URL', "the console's link to the portal, compiled into the bundle"],
  ['POSTGRES_PASSWORD', 'the database superuser password'],
  ['REDIS_PASSWORD', 'the Redis password that protects the relay session cache (ADR-BE-22)'],
  ['KEYCLOAK_ADMIN_PASSWORD', 'the Keycloak administrator password'],
  ['KEYCLOAK_DB_PASSWORD', "Keycloak's database role password"],
  ['N8N_DB_PASSWORD', "n8n's database role password"],
  ['N8N_ENCRYPTION_KEY', "n8n's credential-encryption key"],
  ['S3_ACCESS_KEY', 'the backup bucket access key'],
  ['S3_SECRET_KEY', 'the backup bucket secret key'],
  ['SEAMNEX_AGE_RECIPIENT', 'the age recipient backups are encrypted to'],
];

const PLACEHOLDER = /^change-me/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Checks `.env` as a production install needs it. Writes nothing — the only filesystem access is two
 * existence probes for operator-supplied material — so the check mode can run it against a host it
 * must not touch.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ problems: string[]; warnings: string[] }}
 */
export function checkProductionEnv(env) {
  const problems = [];
  const warnings = [];
  const fail = (message) => problems.push(message);
  const warn = (message) => warnings.push(message);
  const value = (name) => (env[name] ?? '').trim();

  for (const [name, purpose] of REQUIRED) {
    const current = value(name);
    if (current.length === 0) {
      fail(`${name} is empty; it names ${purpose}. Set it in .env (see .env.production.example).`);
    } else if (PLACEHOLDER.test(current)) {
      fail(`${name} still holds the example placeholder; replace it with a real value in .env.`);
    }
  }

  /*
   * Optional, and empty means the public directory. When it is set it is written verbatim into the
   * edge's static configuration, so a value that is not a URL would only surface as a Traefik
   * start-up failure after the whole stack was already recreated.
   */
  const caServer = value('SEAMNEX_TRAEFIK_ACME_CASERVER');
  if (caServer.length > 0 && !/^https?:\/\/[^\s]+$/i.test(caServer)) {
    fail(
      `SEAMNEX_TRAEFIK_ACME_CASERVER is ${JSON.stringify(caServer)}; it must be the ACME ` +
        'directory URL (for example https://acme-v02.api.letsencrypt.org/directory), because the ' +
        "bootstrap writes it into the edge's static configuration.",
    );
  }

  // Hostnames: validated by the same function the two renderers use, so a value that passes here
  // cannot be rejected later with a different message.
  const hosts = {};
  for (const name of [
    'SEAMNEX_PUBLIC_HOSTNAME',
    'SEAMNEX_IDP_HOSTNAME',
    'SEAMNEX_INGRESS_DOMAIN',
  ]) {
    const current = value(name);
    if (current.length === 0 || PLACEHOLDER.test(current)) continue;
    try {
      hosts[name] = assertHostname(current, name);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (hosts.SEAMNEX_PUBLIC_HOSTNAME !== undefined && hosts.SEAMNEX_IDP_HOSTNAME !== undefined) {
    if (hosts.SEAMNEX_PUBLIC_HOSTNAME === hosts.SEAMNEX_IDP_HOSTNAME) {
      fail(
        'SEAMNEX_PUBLIC_HOSTNAME and SEAMNEX_IDP_HOSTNAME are the same host; the identity ' +
          'provider needs its own name or its router shadows the console.',
      );
    }
  }
  for (const [name, host] of Object.entries(hosts)) {
    if (name === 'SEAMNEX_INGRESS_DOMAIN') continue;
    if (host === hosts.SEAMNEX_INGRESS_DOMAIN) {
      fail(
        `${name} is the product zone itself; products publish on <slug>.<SEAMNEX_INGRESS_DOMAIN> ` +
          'and would collide with this installation.',
      );
    }
  }

  const publicHost = hosts.SEAMNEX_PUBLIC_HOSTNAME;
  const portalUrl = value('VITE_PORTAL_URL');
  if (publicHost !== undefined && portalUrl.length > 0 && !PLACEHOLDER.test(portalUrl)) {
    const expected = `https://${publicHost}/portal/`;
    if (portalUrl !== expected) {
      warn(
        `VITE_PORTAL_URL is ${portalUrl} but this install serves the portal at ${expected}. ` +
          'The console\'s "open the portal" link is compiled in, so changing .env later does not ' +
          'change it; rebuild the web image.',
      );
    }
  }

  // The host-side scripts (migrations, seed, catalogue projection) reach PostgreSQL on the published
  // loopback port; `postgres` is a container name they cannot resolve.
  const databaseUrl = value('DATABASE_URL');
  if (databaseUrl.length > 0) {
    if (PLACEHOLDER.test(databaseUrl)) {
      fail(
        'DATABASE_URL still embeds the example password; it must match POSTGRES_PASSWORD, and the ' +
          'containers are given the in-network URL by the compose file.',
      );
    } else {
      let host;
      try {
        host = new URL(databaseUrl).hostname;
      } catch {
        fail(
          `DATABASE_URL is not a URL the host scripts can parse (${JSON.stringify(databaseUrl)}).`,
        );
      }
      if (host !== undefined && !LOOPBACK_HOSTS.has(host)) {
        fail(
          `DATABASE_URL names ${host}; the host-side commands need the published loopback port ` +
            '(127.0.0.1), because `postgres` is a name only the containers resolve.',
        );
      }
    }
  }

  if (value('SEAMNEX_DOCKER_PATH_MAP').length > 0) {
    fail(
      'SEAMNEX_DOCKER_PATH_MAP must be empty on this install: state lives at /var/lib/seamnex with ' +
        'the same spelling inside and outside the containers. A map here makes dump helpers mount ' +
        'the wrong directory.',
    );
  }
  if (value('SEAMNEX_ROOT_KEY_STRICT_MODE') !== '1') {
    fail(
      'SEAMNEX_ROOT_KEY_STRICT_MODE must be 1: a world-readable root key is refused rather than ' +
        'accepted because the host is convenient.',
    );
  }

  // The three files the API reads through the read-only `/run/seamnex` mount. The compose file names
  // the container paths literally, so the host paths have exactly one correct value.
  for (const [name, expected] of [
    ['SEAMNEX_ROOT_KEY_FILE', secretPath('seamnex-root-key')],
    ['SEAMNEX_KEYCLOAK_ADMIN_CLIENT_SECRET_FILE', secretPath('kc-admin-client-secret')],
    ['SEAMNEX_SSO_PROBE_PASSWORD_FILE', secretPath('sso-probe-password')],
  ]) {
    const current = value(name);
    if (current.length === 0) {
      fail(`${name} is empty; this install mounts the secret tree at ${PRODUCTION_SECRETS_DIR}.`);
    } else if (current !== expected) {
      fail(
        `${name} is ${current}, but this install mounts ${PRODUCTION_SECRETS_DIR} at /run/seamnex ` +
          `and the API reads the file there; the host spelling must be ${expected}.`,
      );
    }
  }

  const recipient = value('SEAMNEX_AGE_RECIPIENT');
  if (recipient.length > 0 && !PLACEHOLDER.test(recipient) && !recipient.startsWith('age1')) {
    fail(
      `SEAMNEX_AGE_RECIPIENT does not look like an age recipient (expected a value starting ` +
        `"age1", found ${JSON.stringify(recipient)}).`,
    );
  }
  if (!existsSync(secretPath('age-identity'))) {
    warn(
      `the age identity ${secretPath('age-identity')} does not exist, so backups ` +
        'can be encrypted but not restored. Create it once with `age-keygen -o ' +
        `${secretPath('age-identity')}\` and keep it off this host; the recipient ` +
        'in .env must be the public half of that file.',
    );
  }

  if (value('SEAMNEX_SSO_PROBE_USERNAME').length > 0) {
    const probe = secretPath('sso-probe-password');
    if (!existsSync(probe)) {
      warn(
        `SEAMNEX_SSO_PROBE_USERNAME is set but ${probe} does not exist; the SSO check has no ` +
          'credential until the bootstrap writes one.',
      );
    }
  }

  if (PLACEHOLDER.test(value('GRAFANA_ADMIN_PASSWORD'))) {
    warn(
      'GRAFANA_ADMIN_PASSWORD still holds the example placeholder; only the observability profile ' +
        'reads it, and it refuses to start with that value.',
    );
  }

  return { problems, warnings };
}

/**
 * Gives a path to the uid the API runs as.
 *
 * Only root can do this, and only a POSIX host has the concept. On Windows (Docker Desktop) the
 * bind mount is shared as root regardless of the host mode, so there is nothing to do; on a POSIX
 * host that is not root, the operator's own uid has to match, which the bootstrap reports instead of
 * pretending the file is reachable.
 */
export function ownForContainer(path, log = () => {}) {
  if (typeof process.getuid !== 'function') return;
  if (process.getuid() !== 0) {
    try {
      if (statSync(path).uid === CONTAINER_UID) return;
    } catch {
      return;
    }
    log(
      `${path} is owned by uid ${process.getuid()}, not ${CONTAINER_UID}; the API container may not ` +
        'be able to read it. Run the bootstrap as root, or chown the secrets tree to 1000.',
    );
    return;
  }
  try {
    chownSync(path, CONTAINER_UID, CONTAINER_UID);
  } catch (error) {
    log(
      `could not give ${path} to uid ${CONTAINER_UID}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Creates the state tree, the root key and the admin-client secret.
 *
 * Idempotent and non-destructive: an existing directory keeps its contents, and an existing key is
 * never rotated — rotating one would make every stored credential unreadable, which is a deliberate
 * action, not a bootstrap side effect.
 *
 * @param {(message: string) => void} [log]
 * @returns {{ created: string[], rootKey: string, kcSecret: string }}
 */
export function ensureProductionState(log = () => {}) {
  const created = [];
  for (const name of WRITABLE_DIRS) {
    const path = statePath(name);
    if (existsSync(path)) continue;
    mkdirSync(path, { recursive: true });
    chmodSync(path, 0o777);
    created.push(name);
  }
  if (!existsSync(PRODUCTION_SECRETS_DIR)) {
    mkdirSync(PRODUCTION_SECRETS_DIR, { recursive: true });
    created.push('secrets');
  }
  chmodSync(PRODUCTION_SECRETS_DIR, 0o700);

  const rootKey = secretPath('seamnex-root-key');
  if (
    ensureSecretFile(rootKey, {
      contents: `${randomBytes(32).toString('base64')}\n`,
      label: `${PRODUCTION_SECRETS_DIR}/seamnex-root-key`,
      log,
    })
  ) {
    log(`generated the platform root key at ${rootKey} — back it up with the database`);
  }

  const kcSecret = secretPath('kc-admin-client-secret');
  if (
    ensureSecretFile(kcSecret, {
      contents: `${randomBytes(32).toString('base64url')}\n`,
      label: `${PRODUCTION_SECRETS_DIR}/kc-admin-client-secret`,
      log,
    })
  ) {
    log('generated the Keycloak admin-client secret');
  }

  for (const path of [PRODUCTION_SECRETS_DIR, rootKey, kcSecret]) ownForContainer(path, log);
  // Operator-supplied material lives in the same read-only mount: an age identity created by root
  // with `age-keygen` is unreadable to uid 1000 until the mode and owner are fixed, and the failure
  // only appears when a backup is restored.
  const ageIdentity = secretPath('age-identity');
  if (existsSync(ageIdentity)) ownForContainer(ageIdentity, log);

  if (created.length > 0) log(`created the state tree: ${created.join(', ')}`);
  return { created, rootKey, kcSecret };
}

/**
 * Everything the stack needs on disk before `up`, in one call.
 *
 * @param {object} options
 * @param {string} options.root Repository root.
 * @param {Record<string, string | undefined>} options.env Parsed root `.env`.
 * @param {boolean} [options.check] Report only: validate, render nothing, create nothing.
 * @param {(message: string) => void} [options.log]
 * @param {(message: string) => void} [options.warn]
 * @returns {{ problems: string[]; warnings: string[]; created: string[] }}
 */
export function prepareProduction({ root, env, check = false, log = () => {}, warn = () => {} }) {
  const { problems, warnings } = checkProductionEnv(env);
  for (const message of warnings) warn(message);
  if (check || problems.length > 0) return { problems, warnings, created: [] };

  const state = ensureProductionState(log);

  const publicHost = env.SEAMNEX_PUBLIC_HOSTNAME;
  const idpHost = env.SEAMNEX_IDP_HOSTNAME;

  const realm = renderProductionRealmFromRepo(root, { publicHost });
  const realmPath = join(root, 'temp', 'realm', 'prod', 'realm.json');
  mkdirSync(dirname(realmPath), { recursive: true });
  writeFileSync(realmPath, `${JSON.stringify(realm, null, 2)}\n`);
  log('rendered the production realm → temp/realm/prod/realm.json');

  const routes = renderPlatformRoutesFromRepo(root, { publicHost, idpHost });
  const routesPath = `${PRODUCTION_TRAEFIK_DIR}/platform.yml`;
  mkdirSync(dirname(routesPath), { recursive: true });
  writeFileSync(routesPath, routes);
  log(`rendered the platform routers → ${routesPath}`);

  const edgeStatic = renderTraefikStaticFromRepo(root, {
    acmeEmail: env.SEAMNEX_TRAEFIK_ACME_EMAIL ?? '',
    acmeCaServer: env.SEAMNEX_TRAEFIK_ACME_CASERVER ?? '',
  });
  mkdirSync(PRODUCTION_TRAEFIK_STATIC_DIR, { recursive: true });
  writeFileSync(PRODUCTION_TRAEFIK_STATIC_FILE, edgeStatic);
  log(`rendered the edge static configuration → ${PRODUCTION_TRAEFIK_STATIC_FILE}`);

  return { problems, warnings, created: state.created };
}
