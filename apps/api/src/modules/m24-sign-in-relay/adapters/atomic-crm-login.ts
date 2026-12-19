import { redactValue } from '../../../common/logging/masking';
import { productFetch } from '../product-http';
import type {
  DriverOptions,
  ProductLoginInput,
  ProductLoginResult,
  SessionCheck,
} from '../product-login.driver';
import type { ProductLoginAdapter, SessionVerifyInput } from '../login-adapter';
import type { ProductStorageEntry, RelayFailure } from '../relay.contract';

/**
 * ADR-BE-22 — D01-03 Atomic CRM 2.0.0, signed in through GoTrue's password grant.
 *
 * Atomic CRM is a React SPA over Supabase. Its sign-in form is client-side: the browser posts
 * `{email, password}` to `/auth/v1/token?grant_type=password` through the same-origin nginx proxy
 * and keeps the returned Supabase session in `localStorage`, under the key `@supabase/supabase-js`
 * derives from the runtime `supabaseUrl` (`sb-<first hostname label>-auth-token`). There is no
 * server-rendered form and no session cookie to re-emit, so this adapter returns one browser-storage
 * entry instead of `Set-Cookie` values. The launch hop plants that entry on the product origin
 * before redirecting to `/`, exactly as it plants a cookie for the other relayed products.
 *
 * GoTrue requires the instance's opaque publishable key in the `apikey` header; nginx serves the
 * browser runtime config at `/config.js`, which is the same public value the SPA reads. The key is
 * fetched on each attempt because a recreated instance generates a new one while keeping its route.
 *
 * A wrong password, an unconfirmed account and a banned account are 400 responses with a known
 * `error_code`; they are refused without retrying so the prover's own throttling is never spent
 * twice. Session reuse is confirmed with `GET /auth/v1/user` and the address, not trusted from the
 * cached JSON: an expired or revoked token must not be replanted after a restart.
 */

const CONFIG_PATH = '/config.js';
const TOKEN_PATH = '/auth/v1/token?grant_type=password';
const USER_PATH = '/auth/v1/user';

type RuntimeConfig = {
  readonly supabaseUrl: string;
  readonly supabasePublishableKey: string;
};

type ConfigResult =
  | { readonly ok: true; readonly value: RuntimeConfig }
  | { readonly ok: false; readonly reason: RelayFailure; readonly detail: string };

/**
 * The product-local address Atomic CRM signs in with.
 *
 * Derived from the public host, matching `krayinEmail`/`metabaseEmail` and the provisioning path:
 * a login that already carries `@` is used unchanged, otherwise the route host makes it an email.
 */
export function atomicCrmEmail(login: string, publicOrigin: string): string {
  const value = login.trim().toLowerCase();
  if (value.includes('@')) return value;
  return `${value}@${new URL(publicOrigin).hostname.toLowerCase()}`;
}

/**
 * The `localStorage` key `@supabase/supabase-js` uses for a session at a Supabase URL.
 *
 * The client computes `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token` from the
 * runtime config, not from `window.location`. `ATOMIC_CRM_PUBLIC_URL` is derived from the instance
 * route for new deployments, but reading the key from the same config the SPA receives keeps the
 * handoff aligned even if an older deployment still publishes a catalog default.
 */
export function atomicCrmStorageKey(supabaseUrl: string): string {
  const label = new URL(supabaseUrl).hostname.toLowerCase().split('.')[0] ?? '';
  return `sb-${label}-auth-token`;
}

/** Parse the runtime config nginx serves for the SPA; malformed or keyless config is a changed shape. */
export function parseAtomicCrmRuntimeConfig(text: string): RuntimeConfig | null {
  const marker = 'window._atomicCrmConfig';
  const markerAt = text.indexOf(marker);
  if (markerAt === -1) return null;
  const start = text.indexOf('{', markerAt + marker.length);
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const source = parsed as Record<string, unknown>;
    const url = source['supabaseUrl'];
    const key = source['supabasePublishableKey'];
    if (typeof key !== 'string' || key.trim().length === 0) return null;
    if (typeof url !== 'string') return null;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return null;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
    return { supabaseUrl: url, supabasePublishableKey: key };
  } catch {
    return null;
  }
}

export const atomicCrmLogin: ProductLoginAdapter = {
  name: 'atomic-crm',

  async signIn(input: ProductLoginInput, options: DriverOptions): Promise<ProductLoginResult> {
    const email = atomicCrmEmail(input.username, input.publicOrigin);
    const config = await readRuntimeConfig(input, options);
    if (!config.ok) return failed(config.reason, config.detail);

    let response: Response;
    try {
      response = await request(input, options, TOKEN_PATH, {
        method: 'POST',
        headers: {
          apikey: config.value.supabasePublishableKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ email, password: input.credential }),
      });
    } catch (error) {
      return failed(
        'product_unavailable',
        `the product could not be reached: ${messageOf(error, input.credential)}`,
      );
    }

    if (response.status === 429) {
      return failed(
        'product_unavailable',
        'the product throttled the sign-in; retry after the product’s throttling window',
      );
    }
    if (response.status >= 500) {
      return failed('product_unavailable', `the product answered ${response.status}`);
    }
    if (response.status !== 200) {
      const body = await jsonObject(response);
      const code = errorCodeOf(body);
      if (response.status === 401 || response.status === 403) {
        return failed(
          'credential_rejected',
          `GoTrue refused the sign-in: ${code || response.status}`,
        );
      }
      if (response.status === 400 && CREDENTIAL_ERRORS.has(code)) {
        return failed('credential_rejected', `GoTrue refused the sign-in: ${code}`);
      }
      if (CREDENTIAL_ERRORS.has(code)) {
        return failed('credential_rejected', `GoTrue refused the sign-in: ${code}`);
      }
      return failed(
        'form_changed',
        `the sign-in endpoint answered ${response.status}${code ? `: ${code}` : ''}`,
      );
    }

    const body = await jsonObject(response);
    if (body === null) {
      return failed('session_unconfirmed', 'the product returned no session');
    }
    const session = sessionFrom(body, email);
    if (session === null) {
      return failed(
        'session_unconfirmed',
        'the product returned no usable session for the account',
      );
    }

    const storage: ProductStorageEntry = {
      key: atomicCrmStorageKey(config.value.supabaseUrl),
      value: JSON.stringify(session),
    };
    return { ok: true, cookies: [], storage: [storage] };
  },

  async verify(input: SessionVerifyInput, options: DriverOptions): Promise<SessionCheck> {
    const config = await readRuntimeConfig(input, options);
    if (!config.ok) return { ok: false, reason: config.reason };

    const key = atomicCrmStorageKey(config.value.supabaseUrl);
    const entry = input.storage?.find(
      (candidate) => candidate.key === key && typeof candidate.value === 'string',
    );
    if (entry === undefined) return { ok: false, reason: 'session_unconfirmed' };

    const session = parseSession(entry.value);
    if (session === null) return { ok: false, reason: 'session_unconfirmed' };

    const expected = atomicCrmEmail(input.username, input.publicOrigin);
    let response: Response;
    try {
      response = await request(input, options, USER_PATH, {
        method: 'GET',
        headers: {
          apikey: config.value.supabasePublishableKey,
          authorization: `Bearer ${session.access_token}`,
          accept: 'application/json',
        },
      });
    } catch {
      return { ok: false, reason: 'product_unavailable' };
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: 'session_unconfirmed' };
    }
    if (response.status >= 500 || response.status === 429) {
      return { ok: false, reason: 'product_unavailable' };
    }
    if (response.status !== 200) {
      return { ok: false, reason: 'session_unconfirmed' };
    }

    const body = await jsonObject(response);
    const actual = typeof body?.['email'] === 'string' ? body['email'].trim().toLowerCase() : null;
    if (actual === null || actual !== expected) {
      return { ok: false, reason: 'session_unconfirmed' };
    }
    return { ok: true, cookies: [], storage: [entry] };
  },
};

const CREDENTIAL_ERRORS = new Set([
  'invalid_credentials',
  'invalid_grant',
  'email_not_confirmed',
  'user_banned',
  'user_banned_until',
]);
async function readRuntimeConfig(
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
  options: DriverOptions,
): Promise<ConfigResult> {
  let response: Response;
  try {
    response = await request(input, options, CONFIG_PATH, {
      method: 'GET',
      headers: { accept: 'text/javascript, application/javascript, */*' },
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'product_unavailable',
      detail: `the runtime config could not be fetched: ${messageOf(error)}`,
    };
  }
  if (response.status !== 200) {
    return {
      ok: false,
      reason: 'product_unavailable',
      detail: `the runtime config answered ${response.status}`,
    };
  }
  const text = await responseText(response);
  const parsed = parseAtomicCrmRuntimeConfig(text);
  if (parsed === null) {
    return {
      ok: false,
      reason: 'form_changed',
      detail: 'the runtime config no longer carries a Supabase URL and publishable key',
    };
  }
  return { ok: true, value: parsed };
}

async function request(
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
  options: DriverOptions,
  path: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers: Record<string, string>;
    readonly body?: string;
  },
): Promise<Response> {
  const doFetch = options.fetch ?? productFetch;
  const publicOrigin = new URL(input.publicOrigin);
  return doFetch(`${input.origin}${path}`, {
    method: init.method,
    redirect: 'manual',
    headers: {
      host: publicOrigin.host,
      'x-forwarded-proto': publicOrigin.protocol.replace(':', ''),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: init.body }),
    signal: AbortSignal.timeout(options.timeoutMs),
  });
}

type StoredSession = {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly expires_in: number;
  readonly expires_at: number;
  readonly token_type: string;
  readonly user: unknown;
};

function sessionFrom(body: Record<string, unknown>, expectedEmail: string): StoredSession | null {
  const parsed = parseSession(JSON.stringify(body), expectedEmail);
  return parsed;
}

function parseSession(raw: string, expectedEmail?: string): StoredSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const source = parsed as Record<string, unknown>;
  if (typeof source['access_token'] !== 'string' || source['access_token'].length === 0) {
    return null;
  }
  if (typeof source['refresh_token'] !== 'string' || source['refresh_token'].length === 0) {
    return null;
  }
  if (typeof source['token_type'] !== 'string') return null;
  const expiresIn = source['expires_in'];
  const expiresAt = source['expires_at'];
  const expires_in = typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? expiresIn : null;
  if (expires_in === null) return null;
  const expires_at =
    typeof expiresAt === 'number' && Number.isFinite(expiresAt)
      ? expiresAt
      : Math.floor(Date.now() / 1000) + expires_in;
  const user = source['user'];
  const userEmail =
    typeof user === 'object' &&
    user !== null &&
    typeof (user as Record<string, unknown>)['email'] === 'string'
      ? ((user as Record<string, unknown>)['email'] as string).trim().toLowerCase()
      : null;
  if (expectedEmail !== undefined && (userEmail === null || userEmail !== expectedEmail)) {
    return null;
  }
  return {
    access_token: source['access_token'],
    refresh_token: source['refresh_token'],
    expires_in,
    expires_at,
    token_type: source['token_type'],
    user,
  };
}

async function jsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const text = await responseText(response);
  if (text.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function responseText(response: Response): Promise<string> {
  return response.text().catch(() => '');
}

function messageOf(error: unknown, secret = ''): string {
  const raw = error instanceof Error ? error.message : String(error);
  return secret.length === 0 ? raw : redactValue(raw, secret);
}

function errorCodeOf(body: Record<string, unknown> | null): string {
  const raw = body?.['error_code'] ?? body?.['error'];
  return typeof raw === 'string' && /^[a-z0-9_]{1,64}$/i.test(raw) ? raw : '';
}

function failed(reason: RelayFailure, detail: string): ProductLoginResult {
  return { ok: false, reason, detail };
}
