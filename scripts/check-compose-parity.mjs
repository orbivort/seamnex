#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectComposeServices } from './lib/compose-images.mjs';
import { MANIFEST_FILE, loadImageManifest } from './image-manifest.mjs';

/**
 * Dev/prod compose parity (NFR-6.1).
 *
 * Two stacks in one repository are two places to bump a pin, and a tag that moves in one file is how
 * "the host runs something the review never saw" starts. `docker/images.json` names the references,
 * but a compose file holds a literal — so the literal is what this gate compares:
 *
 *   1. a service present in both stacks runs the same *registry* reference, byte for byte;
 *   2. an image one stack builds is built by the other too, and never pulled there instead — the
 *      local tags differ on purpose (`seamnex-dev-api` vs `seamnex-api`), so they are not compared;
 *   3. a production-only reference (`prodStack`) is never named by the development stack.
 *
 * It deliberately says nothing about *which* services exist: the production stack legitimately has
 * `backup-runner` and `web`, and the development stack has `dns`.
 *
 *   pnpm check:compose
 */

const root = resolve(process.cwd());
const DEV_COMPOSE = 'docker/compose.dev.yml';
const PROD_COMPOSE = 'docker/compose.prod.yml';

const problems = [];

function servicesOf(file) {
  try {
    // A missing compose file is a packaging error: the package has no production topology.
    readFileSync(join(root, file), 'utf8');
  } catch {
    problems.push(`${file} is missing; the production package has no stack to run`);
    return new Map();
  }
  return new Map(
    collectComposeServices(root, file).services.map((service) => [
      service.name,
      // A service may declare several `image:` keys only if the file is broken; the gate compares
      // the set, so a duplicate is reported rather than silently taking the last one.
      {
        builds: service.builds,
        refs: service.images.map((image) => image.ref),
        line: service.line,
      },
    ]),
  );
}

const dev = servicesOf(DEV_COMPOSE);
const prod = servicesOf(PROD_COMPOSE);

/**
 * Names built anywhere in a file. A role like `deploy-worker` reuses the image `api` builds without
 * declaring a build of its own, so local-ness is a property of the name, exactly as
 * `scripts/check-images.mjs` treats it.
 */
function localNames(services) {
  return new Set(
    [...services.values()].filter((service) => service.builds).flatMap((service) => service.refs),
  );
}

const devLocal = localNames(dev);
const prodLocal = localNames(prod);

for (const [name, devService] of dev) {
  const prodService = prod.get(name);
  if (prodService === undefined) continue;

  if (devService.builds !== prodService.builds) {
    problems.push(
      `${name}: ${DEV_COMPOSE} ${devService.builds ? 'builds' : 'pulls'} this image and ` +
        `${PROD_COMPOSE} ${prodService.builds ? 'builds' : 'pulls'} it; the two stacks must agree ` +
        'about whether the image is local',
    );
    continue;
  }

  const devRefs = [...new Set(devService.refs)];
  const prodRefs = [...new Set(prodService.refs)];

  // Local-ness is per file, and the two files name their local image differently on purpose
  // (`seamnex-dev-api` vs `seamnex-api`), so it is decided for the service and not for the string.
  const devIsLocal = devService.builds || devRefs.some((ref) => devLocal.has(ref));
  const prodIsLocal = prodService.builds || prodRefs.some((ref) => prodLocal.has(ref));
  if (devIsLocal !== prodIsLocal) {
    problems.push(
      `${name}: ${DEV_COMPOSE}:${devService.line} ${devIsLocal ? 'builds' : 'pulls'} this image and ` +
        `${PROD_COMPOSE}:${prodService.line} ${prodIsLocal ? 'builds' : 'pulls'} it; the two stacks ` +
        'must agree about whether the image is local',
    );
    continue;
  }
  // Local tags are per stack by design; only a registry reference is a pin two files can share.
  if (devIsLocal) continue;

  for (const ref of devRefs) {
    if (!prodRefs.includes(ref)) {
      problems.push(
        `${name}: ${DEV_COMPOSE}:${devService.line} runs ${ref}, but ${PROD_COMPOSE} names ` +
          `${prodRefs.join(', ') || 'nothing'}. Bump both files in one commit.`,
      );
    }
  }
  for (const ref of prodRefs) {
    if (!devRefs.includes(ref)) {
      problems.push(
        `${name}: ${PROD_COMPOSE}:${prodService.line} runs ${ref}, but ${DEV_COMPOSE} names ` +
          `${devRefs.join(', ') || 'nothing'}. Bump both files in one commit.`,
      );
    }
  }
}

let manifest;
try {
  manifest = loadImageManifest(root);
} catch (error) {
  problems.push(error instanceof Error ? error.message : String(error));
}

if (manifest !== undefined) {
  const devRefs = new Set([...dev.values()].flatMap((service) => service.refs));

  // One direction only: `devStack` means "named by the development file", and a shared reference is
  // listed there once. What this catches is a production-only pin filed under `devStack` to silence
  // the other gate — `check-images` proves the reverse direction (every entry is used by its file).
  for (const reference of manifest.prodStack) {
    if (devRefs.has(reference)) {
      problems.push(
        `${MANIFEST_FILE} lists ${reference} under prodStack, but ${DEV_COMPOSE} runs it; ` +
          'the development stack is not a production surface',
      );
    }
  }
}

if (problems.length > 0) {
  console.error(`\n${problems.length} compose parity problem(s):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('Both stacks are reviewed assets; a pin that moves in one file is drift.');
  process.exit(1);
}

console.log(
  `${DEV_COMPOSE} and ${PROD_COMPOSE} agree on every shared service ` +
    `(${[...dev.keys()].filter((name) => prod.has(name)).length} compared); ` +
    `${manifest?.prodStack.length ?? 0} production-only reference(s).`,
);
