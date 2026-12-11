import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/**
 * Which stack a script is operating on (ADR-BE-46).
 *
 * Every entry point used to name `docker/compose.dev.yml` literally, which was correct while there
 * was one stack and is the reason a production install could not reuse the install path: the
 * migration step, the Keycloak reconcile and the readiness probe all pointed at the development
 * file. One resolver keeps that choice in one place instead of five.
 *
 * `SEAMNEX_STACK` is the switch (`development` | `production`); `SEAMNEX_COMPOSE_FILE` remains an
 * escape hatch for a host that keeps its stack file elsewhere.
 */

export const DEV_COMPOSE = 'docker/compose.dev.yml';
export const PROD_COMPOSE = 'docker/compose.prod.yml';

/** @returns {'development' | 'production'} */
export function stackMode(env = process.env) {
  const raw = (env.SEAMNEX_STACK ?? 'development').trim().toLowerCase();
  if (raw === 'development' || raw === 'dev') return 'development';
  if (raw === 'production' || raw === 'prod') return 'production';
  throw new Error(
    `SEAMNEX_STACK must be development or production (found ${JSON.stringify(env.SEAMNEX_STACK)})`,
  );
}

/**
 * @returns {{ mode: 'development' | 'production', production: boolean, file: string, path: string }}
 */
export function resolveComposeFile(root, env = process.env) {
  const mode = stackMode(env);
  const override = (env.SEAMNEX_COMPOSE_FILE ?? '').trim();
  const file = override.length > 0 ? override : mode === 'production' ? PROD_COMPOSE : DEV_COMPOSE;
  const path = isAbsolute(file) ? file : resolve(root, file);
  if (!existsSync(path)) {
    throw new Error(
      `${file} does not exist; the stack a script was asked to operate on is not in this checkout`,
    );
  }
  return { mode, production: mode === 'production', file, path };
}
