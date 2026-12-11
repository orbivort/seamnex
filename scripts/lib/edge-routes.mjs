import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertHostname } from './hostname.mjs';

/**
 * Render the platform's Traefik routers for one host (ADR-BE-46).
 *
 * Traefik's file provider reads YAML and nothing else — it does not interpolate the environment, and
 * the hostname is the one value a tracked file cannot carry. So the tracked file is a template and
 * this function substitutes the two names. Keeping it pure is what lets the caller write the result
 * where it belongs (the edge's watched directory) and a check mode render it elsewhere.
 *
 * The validation lives in `hostname.mjs`: `Host(\`https://app.example.com\`)` is a syntactically valid
 * rule that matches nothing, and the resulting 404 from the edge looks exactly like a router that
 * failed to load.
 */

export const TEMPLATE_FILE = 'docker/traefik/platform.routes.template.yml';

/**
 * @param {string} template Contents of `platform.routes.template.yml`.
 * @param {{ publicHost: string, idpHost: string }} hosts
 * @returns {string}
 */
export function renderPlatformRoutes(template, hosts) {
  const publicHost = assertHostname(hosts.publicHost, 'SEAMNEX_PUBLIC_HOSTNAME');
  const idpHost = assertHostname(hosts.idpHost, 'SEAMNEX_IDP_HOSTNAME');

  for (const placeholder of ['__PUBLIC_HOST__', '__IDP_HOST__']) {
    if (!template.includes(placeholder)) {
      throw new Error(
        `${TEMPLATE_FILE} no longer contains ${placeholder}; the renderer would produce a file ` +
          'that silently points at nothing',
      );
    }
  }
  if (publicHost === idpHost) {
    throw new Error(
      `SEAMNEX_PUBLIC_HOSTNAME and SEAMNEX_IDP_HOSTNAME are both ${publicHost}; the identity ` +
        'provider needs its own name or its router shadows the console',
    );
  }

  return template.replaceAll('__PUBLIC_HOST__', publicHost).replaceAll('__IDP_HOST__', idpHost);
}

/** Reads the tracked template and renders it. */
export function renderPlatformRoutesFromRepo(root, hosts) {
  return renderPlatformRoutes(readFileSync(join(root, TEMPLATE_FILE), 'utf8'), hosts);
}
