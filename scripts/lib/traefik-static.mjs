import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Render the edge's static configuration for one host (ADR-BE-46).
 *
 * `--configFile` is exclusive: Traefik's own help says "If specified all other flags are ignored",
 * so `--certificatesresolvers.seamnex.acme.email` and `.caserver` never reached the provider — a
 * private-CA drill silently talked to Let's Encrypt while `LEGO_CA_CERTIFICATES` pointed at the
 * private endpoint, and the deployment looked like a certificate problem rather than a config one.
 * The tracked file is therefore a template and the two operator values are substituted here.
 *
 * The same file cannot carry comments at render time and cannot interpolate, so `prepareProduction`
 * writes the result where `docker/compose.prod.yml` mounts it — beside the rendered routers, for
 * the same reason (`edge-routes.mjs`).
 */

export const TEMPLATE_FILE = 'docker/traefik/traefik.prod.yml';

/** The directory Traefik uses when `.env` names no private CA. */
const PUBLIC_CA = 'https://acme-v02.api.letsencrypt.org/directory';

const PLACEHOLDERS = ['__SEAMNEX_TRAEFIK_ACME_EMAIL__', '__SEAMNEX_TRAEFIK_ACME_CASERVER__'];

/**
 * @param {string} template Contents of `docker/traefik/traefik.prod.yml`.
 * @param {{ acmeEmail: string, acmeCaServer: string }} values `.env` as the operator wrote it.
 * @returns {string}
 */
export function renderTraefikStatic(template, values) {
  for (const placeholder of PLACEHOLDERS) {
    if (!template.includes(placeholder)) {
      throw new Error(
        `${TEMPLATE_FILE} no longer contains ${placeholder}; the renderer would produce a file ` +
          'that silently loses the value it replaces',
      );
    }
  }

  /*
   * A double-quoted YAML scalar, produced the same way YAML escapes: an operator address that
   * carries `@`, `:` or `#` is one string rather than structure the parser rejects at boot. An empty
   * CA directory is the public case and is spelled out, because the provider's own default is not
   * something a rendered file should inherit silently.
   */
  return template
    .replaceAll(PLACEHOLDERS[0], JSON.stringify(values.acmeEmail.trim()))
    .replaceAll(PLACEHOLDERS[1], JSON.stringify(values.acmeCaServer.trim() || PUBLIC_CA));
}

/** Reads the tracked template and renders it. */
export function renderTraefikStaticFromRepo(root, values) {
  return renderTraefikStatic(readFileSync(join(root, TEMPLATE_FILE), 'utf8'), values);
}
