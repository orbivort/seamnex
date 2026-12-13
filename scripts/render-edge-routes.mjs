#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { renderPlatformRoutesFromRepo } from './lib/edge-routes.mjs';

/**
 * Write the platform routers the edge reads (ADR-BE-46).
 *
 * The bootstrap renders the same file from `lib/edge-routes.mjs` before `compose up`, into the edge's
 * watched directory; this script is the repair step when the public hostname changed and the console
 * answers 404 from the edge:
 *
 *   node scripts/render-edge-routes.mjs                  # temp/traefik/dynamic/platform.yml
 *   node scripts/render-edge-routes.mjs --check          # temp/agent/platform.yml, changes nothing live
 *   node scripts/render-edge-routes.mjs --out <path>
 *
 * Hosts come from `SEAMNEX_PUBLIC_HOSTNAME` and `SEAMNEX_IDP_HOSTNAME` (the root `.env` is read by
 * the bootstrap, not here — this is a file renderer, and a second environment reader is a second
 * precedence rule).
 */

const root = dirname(import.meta.dirname);
const argv = process.argv.slice(2);
const check = argv.includes('--check');

function argument(name) {
  const match = argv.find((value) => value.startsWith(`${name}=`));
  return match === undefined ? undefined : match.slice(name.length + 1);
}

const outPath =
  argument('--out') ??
  (check
    ? join('temp', 'agent', 'platform.yml')
    : join('temp', 'traefik', 'dynamic', 'platform.yml'));

const publicHost = argument('--public-host') ?? process.env.SEAMNEX_PUBLIC_HOSTNAME;
const idpHost = argument('--idp-host') ?? process.env.SEAMNEX_IDP_HOSTNAME;

try {
  const rendered = renderPlatformRoutesFromRepo(root, { publicHost, idpHost });
  const absolute = join(root, outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, rendered);
  process.stdout.write(
    `[edge] ${relative(root, absolute)} — ${publicHost} (console + api), ${idpHost} (identity)\n`,
  );
} catch (error) {
  process.stderr.write(`[edge] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
