#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { renderProductionRealmFromRepo } from './lib/realm.mjs';

/**
 * Write the production realm `keycloak-config-cli` applies (ADR-BE-46).
 *
 * The bootstrap renders the same file from `lib/realm.mjs` before `compose up`; this script is how an
 * operator inspects what a host will import without starting Keycloak, or repairs it by hand:
 *
 *   node scripts/render-realm.mjs             # temp/realm/prod/realm.json
 *   node scripts/render-realm.mjs --check     # temp/agent/realm.json, changes nothing live
 *   node scripts/render-realm.mjs --out <path>
 *
 * The output is generated: editing it by hand is pointless because the next bootstrap overwrites it,
 * and the file it comes from is `platform/realm/realm.json`.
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
  (check ? join('temp', 'agent', 'realm.json') : join('temp', 'realm', 'prod', 'realm.json'));

const publicHost = argument('--public-host') ?? process.env.SEAMNEX_PUBLIC_HOSTNAME;

try {
  const realm = renderProductionRealmFromRepo(root, { publicHost });
  const absolute = join(root, outPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(realm, null, 2)}\n`);

  const client = realm.clients.find((entry) => entry.clientId === 'seamnex-platform-ui');
  process.stdout.write(
    `[realm] ${relative(root, absolute)} — realm "${realm.realm}", redirect URIs ` +
      `${client.redirectUris.join(', ')}\n`,
  );
} catch (error) {
  process.stderr.write(`[realm] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
