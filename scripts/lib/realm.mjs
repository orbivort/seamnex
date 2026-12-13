import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertHostname } from './hostname.mjs';

/**
 * Render the production Keycloak realm from the one tracked realm (ADR-BE-46).
 *
 * The development stack applies `platform/realm/realm.json` and `users-dev.json` together. A
 * production host must apply neither as shipped: the redirect URIs name `localhost:5173/5174`, and
 * the users file provisions `dev-*` accounts whose passwords are their usernames.
 *
 * Duplicating the realm into a second 180-line file was the alternative, and it is the wrong one: the
 * next realm change (the MFA default, for example) would have to be made twice, and the copy nobody
 * opened is the one that would drift. So the tracked realm stays the single source, and this function
 * replaces exactly the two client fields that name an origin — nothing else. A future edit to roles,
 * groups, flows or clients reaches both environments by construction.
 *
 * The users file is never rendered: production accounts are real people, created in the realm and
 * granted a realm role; the first administrator comes from `KC_BOOTSTRAP_ADMIN_*`.
 */

export const REALM_FILE = 'platform/realm/realm.json';
export const UI_CLIENT_ID = 'seamnex-platform-ui';

/**
 * @param {unknown} realm Parsed `realm.json`.
 * @param {{ publicHost: string }} hosts
 * @returns {Record<string, unknown>} A deep copy with the platform UI client's origins replaced.
 */
export function renderProductionRealm(realm, hosts) {
  const publicHost = assertHostname(hosts.publicHost, 'SEAMNEX_PUBLIC_HOSTNAME');

  if (realm === null || typeof realm !== 'object' || Array.isArray(realm)) {
    throw new Error(`${REALM_FILE} is not a realm object`);
  }
  const copy = structuredClone(realm);
  const clients = copy.clients;
  if (!Array.isArray(clients)) {
    throw new Error(
      `${REALM_FILE} has no "clients" array; the renderer cannot find the platform client`,
    );
  }

  const client = clients.find((entry) => entry?.clientId === UI_CLIENT_ID);
  if (client === undefined) {
    throw new Error(
      `${REALM_FILE} has no client "${UI_CLIENT_ID}"; a production realm without it cannot sign a ` +
        'browser in',
    );
  }
  if (!Array.isArray(client.redirectUris) || !Array.isArray(client.webOrigins)) {
    throw new Error(
      `${REALM_FILE}: client "${UI_CLIENT_ID}" must declare redirectUris and webOrigins arrays; the ` +
        'renderer replaces them, and an absent field means the realm shape changed',
    );
  }

  // Both browser surfaces share one origin, so both exact paths are registered. The portal lives
  // under `/portal/`, which is its router basename.
  client.redirectUris = [`https://${publicHost}/sign-in`, `https://${publicHost}/portal/sign-in`];
  client.webOrigins = [`https://${publicHost}`];

  return copy;
}

/** Reads the tracked realm and renders it. */
export function renderProductionRealmFromRepo(root, hosts) {
  return renderProductionRealm(JSON.parse(readFileSync(join(root, REALM_FILE), 'utf8')), hosts);
}
