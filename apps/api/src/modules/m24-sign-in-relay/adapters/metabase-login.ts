import type { RelayFailure } from '../relay.contract';
import {
  absorbCookies,
  cookieHeader,
  emittedCookies,
  jarFromCookies,
  messageOf,
  newJar,
} from './shared';
import { productFetch } from '../product-http';
import type {
  DriverOptions,
  ProductLoginInput,
  ProductLoginResult,
  SessionCheck,
} from '../product-login.driver';
import type { ProductLoginAdapter, SessionVerifyInput } from '../login-adapter';

/**
 * ADR-BE-22 — D11-01 Metabase 0.57.3, driven through its JSON session API.
 *
 * Metabase is the first relayed product with no form to fetch: `POST /api/session` takes a JSON
 * `{username, password}` where `username` is the account's **email**, answers `{"id": "…"}`, and
 * writes the `metabase.SESSION` cookie in the same response (`src/metabase/request/cookies.clj`).
 * That removes the form/CSRF step the other drivers need, but adds two product facts this file has
 * to own:
 *
 *   * **The login is an email, not a username.** The provisioning path derives a product-local
 *     address from the platform login (`<login>@<public host>`), so signing in has to derive the same
 *     address. A login that already contains `@` is used unchanged.
 *   * **The session cookie is the credential the browser needs.** `metabase.SESSION` is `HttpOnly`
 *     and `Path=/`; the launch hop re-emits the product's `Set-Cookie` values. A response that
 *     carries only the id (a future release, or a proxy that strips cookies) is still usable because
 *     the adapter can reconstruct that one cookie from the id.
 *
 * The OSS edition has no second factor, and its password login is the only no-licence path: SSO is
 * a Pro/Enterprise feature. A deployment that enables LDAP or SSO, or disables password login,
 * changes the contract; this adapter then fails closed and the launch falls back to the product's
 * own page rather than retrying a credential the product no longer accepts.
 *
 * `mb-disable-session-throttle` and the default throttlers (`src/metabase/session/api.clj`) limit
 * failed attempts per username and per IP. The relay's own three-failure breaker sits inside that
 * budget; this adapter deliberately never retries.
 */

const SESSION_PATH = '/api/session';
const CURRENT_USER_PATH = '/api/user/current';
const SESSION_COOKIE = 'metabase.SESSION';

/**
 * The address Metabase uses as the login.
 *
 * Derived from the public host, not from the directory: the platform mints a product-local account
 * for the person (NFR-4.13), and the same derivation is used by the provisioning client so the
 * account it creates is the account it signs in as.
 */
export function metabaseEmail(login: string, publicOrigin: string): string {
  const value = login.trim().toLowerCase();
  if (value.includes('@')) return value;
  return `${value}@${new URL(publicOrigin).hostname.toLowerCase()}`;
}

export const metabaseLogin: ProductLoginAdapter = {
  name: 'metabase',

  async signIn(input: ProductLoginInput, options: DriverOptions): Promise<ProductLoginResult> {
    const email = metabaseEmail(input.username, input.publicOrigin);
    const jar = newJar();
    const doFetch = options.fetch ?? (productFetch as typeof globalThis.fetch);

    let response: Response;
    try {
      response = await doFetch(`${input.origin}${SESSION_PATH}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          // The container alias is not a name Metabase was configured for; the edge's view is.
          host: new URL(input.publicOrigin).host,
          'x-forwarded-proto': new URL(input.publicOrigin).protocol.replace(':', ''),
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ username: email, password: input.credential }),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      return failed('product_unavailable', `the product could not be reached: ${messageOf(error)}`);
    }

    // A refused password and a disabled account both answer 401; the relay treats either as the
    // credential being wrong, which is the fail-closed verdict and never a reason to retry.
    if (response.status === 401) {
      return failed('credential_rejected', 'the product refused the credential');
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
      return failed('form_changed', `the sign-in endpoint answered ${response.status}`);
    }

    absorbCookies(response, jar);
    const body = await jsonObject(response);
    const id = typeof body?.['id'] === 'string' && body.id.length > 0 ? body.id : null;

    if (jar.values.has(SESSION_COOKIE)) {
      return { ok: true, cookies: emittedCookies(jar) };
    }
    if (id === null) {
      return failed(
        'session_unconfirmed',
        'the product returned neither a session cookie nor a session id',
      );
    }

    /*
     * The response normally sets the cookie itself. Reconstructing it is deliberately the fallback,
     * not the primary path: the product decides `SameSite` and `Secure`, and only the product's own
     * header is guaranteed to match what its middleware later reads. The fallback keeps a stripped
     * `Set-Cookie` from turning every launch into the login page, while keeping the cookie attributes
     * the browser needs to send it back to the product.
     */
    const secure = new URL(input.publicOrigin).protocol === 'https:';
    jar.values.set(SESSION_COOKIE, id);
    jar.raw.set(
      SESSION_COOKIE,
      `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
    );
    return { ok: true, cookies: emittedCookies(jar) };
  },

  async verify(input: SessionVerifyInput, options: DriverOptions): Promise<SessionCheck> {
    const expected = metabaseEmail(input.username, input.publicOrigin);
    const jar = jarFromCookies(input.cookies);
    const doFetch = options.fetch ?? (productFetch as typeof globalThis.fetch);

    let response: Response;
    try {
      response = await doFetch(`${input.origin}${CURRENT_USER_PATH}`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          host: new URL(input.publicOrigin).host,
          'x-forwarded-proto': new URL(input.publicOrigin).protocol.replace(':', ''),
          accept: 'application/json',
          cookie: cookieHeader(jar.values),
        },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch {
      return { ok: false, reason: 'product_unavailable' };
    }

    if (response.status === 401) return { ok: false, reason: 'credential_rejected' };
    if (response.status >= 500) return { ok: false, reason: 'product_unavailable' };
    if (response.status !== 200) return { ok: false, reason: 'session_unconfirmed' };

    const body = await jsonObject(response);
    const actual = typeof body?.['email'] === 'string' ? body.email.toLowerCase() : null;
    if (actual === null) return { ok: false, reason: 'session_unconfirmed' };
    if (actual !== expected) {
      /*
       * A cookie for another principal must not be planted as this person's session. The exchange
       * resolves the submitted email, so this should be impossible; the check is the structural
       * control the ADR asks for, not an expectation about the product's behaviour.
       */
      return { ok: false, reason: 'session_unconfirmed' };
    }
    return { ok: true, cookies: emittedCookies(jar) };
  },
};

function failed(reason: RelayFailure, detail: string): ProductLoginResult {
  return { ok: false, reason, detail };
}

async function jsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text().catch(() => '');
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
