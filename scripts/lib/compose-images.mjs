import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The `image:` references a compose file names, grouped by service.
 *
 * Three readers need this: the image-pin gate (`scripts/check-images.mjs`), the dev/prod parity gate
 * (`scripts/check-compose-parity.mjs`), and this module's own callers. One parser means both gates
 * agree about what a "service" is, which is the property that makes a parity claim meaningful.
 *
 * A compose service is a two-space key; its properties are four-space keys. Both patterns are
 * anchored to that indentation so an `image:` under anything else (an anchor body, a volume) cannot
 * be mistaken for a service's own reference.
 */
const IMAGE_LINE = /^\s*image:\s*['"]?([^'"\s#]+)['"]?/;
const SERVICE_LINE = /^ {2}([A-Za-z0-9._-]+):\s*$/;
const BUILD_LINE = /^ {4}build:/;

/**
 * @param {string} root Repository root.
 * @param {string} file Repo-relative path of the compose file.
 * @returns {{ file: string, services: { name: string, line: number, builds: boolean, images: { line: number, ref: string }[] }[] }}
 */
export function collectComposeServices(root, file) {
  const path = join(root, file);
  if (!existsSync(path)) return { file, services: [] };

  const services = [];
  let current = null;
  const flush = () => {
    if (current === null) return;
    services.push(current);
    current = null;
  };

  readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .forEach((text, index) => {
      if (SERVICE_LINE.test(text)) {
        flush();
        current = {
          name: SERVICE_LINE.exec(text)?.[1] ?? '',
          line: index + 1,
          builds: false,
          images: [],
        };
        return;
      }
      if (current === null) return;
      if (BUILD_LINE.test(text)) current.builds = true;
      const match = IMAGE_LINE.exec(text);
      if (match?.[1] !== undefined) current.images.push({ line: index + 1, ref: match[1] });
    });
  flush();
  return { file, services };
}

/**
 * Every compose `image:` in a file, tagged with whether its own service declares `build:`.
 *
 * `build:` may appear after `image:` (`api` declares them in that order), so the file is read into
 * service blocks rather than line by line.
 *
 * @param {string} root Repository root.
 * @param {string} file Repo-relative path of the compose file.
 * @returns {{ file: string, line: number, ref: string, builds: boolean }[]}
 */
export function collectComposeImages(root, file) {
  return collectComposeServices(root, file).services.flatMap((service) =>
    service.images.map((image) => ({
      file,
      line: image.line,
      ref: image.ref,
      builds: service.builds,
    })),
  );
}
