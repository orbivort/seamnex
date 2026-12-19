import type { RelayFailure } from '../relay.contract';
import {
  absorbCookies,
  absolute,
  cookieHeader,
  emittedCookies,
  jarFromCookies,
  messageOf,
  newJar,
  text,
  type CookieJar,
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
 * ADR-BE-22 — D11-02 Redash 26.9.0, driven over its own login form.
 *
 * The facts below were read from the pinned 26.9.0 image and measured on the pinned Compose
 * render set:
 *
 *   * `GET /login` renders `<form name="login">` with a hidden `csrf_token`, `email` and
 *     `password`; the form posts to `/login`.
 *   * A wrong password and a disabled account both re-render the login form with status `200`
 *     (`Wrong email or password.`), while success answers `302` to `/` and sets the `session`
 *     cookie from `Set-Cookie`.
 *   * The account is addressed by email (`User.email`, unique per organization). The provisioning
 *     client derives the same address from the platform login and public host, so the two stay
 *     aligned.
 *   * `GET /api/session` is the positive confirmation. Redash answers unauthenticated `/api/`
 *     requests with `404` rather than `401`, so the status is not enough: the returned `user.email`
 *     has to name the account whose sign-in was submitted.
 *   * Redash sets `session`, `csrf_token` (and optionally `remember_token`) cookies. The session
 *     cookie is permanent for the configured six-hour `SESSION_EXPIRY_TIME`; the driver captures
 *     whatever cookies `Set-Cookie` provides rather than assuming a configured cookie name.
 */

const LOGIN_PATH = '/login';
const SESSION_PATH = '/api/session';

const LOGIN_FORM = /<form[^>]*\bname=["']login["']/i;

/**
 * A `400` that reports a bad CSRF token is a stale form token, not a refused password. The form
 * itself always carries `name="csrf_token"`, so the wording of the error is what distinguishes it.
 */
const CSRF_FAILURE = /csrf[^<]*(?:missing|invalid|expired|mismatch|do not match)/i;

/** Form-shaped human challenges. Redash ships no second factor by default; a proxy may add one. */
const CHALLENGE_MARKERS = [
  'name="otp"',
  'name="totp"',
  "name='totp'",
  'name="two_factor"',
  'class="g-recaptcha"',
  'data-sitekey=',
  'name="captcha"',
  'name="g-recaptcha-response"',
  'class="h-captcha"',
  'cf-turnstile',
] as const;

export type RedashSignInResult =
  | {
      readonly ok: true;
      readonly cookies: readonly string[];
      readonly userId: string;
      readonly email: string;
    }
  | { readonly ok: false; readonly reason: RelayFailure; readonly detail: string };

export type RedashSessionResult =
  | { readonly ok: true; readonly userId: string; readonly email: string }
  | {
      readonly ok: false;
      readonly reason: 'unauthenticated' | 'session_unconfirmed' | 'product_unavailable';
      readonly detail: string;
    };

/**
 * The address Redash uses as the login.
 *
 * Derived from the public host, not from the directory: the platform mints a product-local account
 * for the person (NFR-4.13), and the provisioning client uses the same derivation so the account it
 * creates is the account the relay signs in as.
 */
export function redashEmail(login: string, publicOrigin: string): string {
  const value = login.trim().toLowerCase();
  if (value.includes('@')) return value;
  return `${value}@${new URL(publicOrigin).hostname.toLowerCase()}`;
}

/**
 * The hidden `csrf_token` input Redash renders on its login, setup, invite and reset pages. The
 * attribute order is not guaranteed, so the whole input tag is read before extracting `value`.
 */
export function redashCsrfToken(html: string): string | null {
  const input = /<input[^>]*\bname=["']csrf_token["'][^>]*>/i.exec(html)?.[0];
  if (input === undefined) return null;
  const value = /\bvalue=["']([^"']+)["']/i.exec(input)?.[1];
  return value !== undefined && value.length > 0 ? value : null;
}

export const redashLogin: ProductLoginAdapter = {
  name: 'redash',

  async signIn(input: ProductLoginInput, options: DriverOptions): Promise<ProductLoginResult> {
    const result = await redashSignInWithUser(input, options);
    return result.ok ? { ok: true, cookies: result.cookies } : result;
  },

  async verify(input: SessionVerifyInput, options: DriverOptions): Promise<SessionCheck> {
    const expected = redashEmail(input.username, input.publicOrigin);
    const jar = jarFromCookies(input.cookies);
    if (jar.values.size === 0) return { ok: false, reason: 'session_unconfirmed' };

    const result = await fetchRedashSession(input, jar, options.timeoutMs, options.fetch);
    if (!result.ok) {
      if (result.reason === 'product_unavailable') {
        return { ok: false, reason: 'product_unavailable' };
      }
      if (result.reason === 'unauthenticated') return { ok: false, reason: 'credential_rejected' };
      return { ok: false, reason: 'session_unconfirmed' };
    }
    if (result.email.toLowerCase() !== expected) {
      return { ok: false, reason: 'session_unconfirmed' };
    }
    return { ok: true, cookies: emittedCookies(jar) };
  },
};

/**
 * One complete form sign-in, keeping the authenticated principal's id for the provisioning
 * bootstrap, which needs the id to read the administrator's API key.
 */
export async function redashSignInWithUser(
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin' | 'username' | 'credential'>,
  options: DriverOptions,
): Promise<RedashSignInResult> {
  const doFetch = options.fetch ?? (productFetch as typeof globalThis.fetch);
  const jar = newJar();
  const call = makeCall(jar, input, options.timeoutMs, doFetch);
  const expectedEmail = redashEmail(input.username, input.publicOrigin);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let first: Response;
    try {
      first = await call(LOGIN_PATH, { method: 'GET' });
    } catch (error) {
      return failed('product_unavailable', `login page could not be fetched: ${messageOf(error)}`);
    }
    absorbCookies(first, jar);

    if (first.status >= 300 && first.status < 400) {
      return failed('form_changed', 'the login route answered with a redirect instead of the form');
    }
    if (first.status === 429 || first.status >= 500) {
      return failed('product_unavailable', `login page answered ${first.status}`);
    }
    if (first.status !== 200) {
      return failed('form_changed', `login page answered ${first.status}`);
    }

    const html = await text(first);
    if (hasChallenge(html)) {
      return failed('human_challenge', 'the login page presents a human challenge');
    }
    const token = redashCsrfToken(html);
    if (!hasLoginForm(html) || token === null) {
      return failed(
        'form_changed',
        `the login page no longer carries Redash's form and a CSRF token${html.length === 0 ? ' (empty body)' : ''}`,
      );
    }

    let submitted: Response;
    try {
      submitted = await call(LOGIN_PATH, {
        method: 'POST',
        body: new URLSearchParams({
          csrf_token: token,
          email: expectedEmail,
          password: input.credential,
        }),
      });
    } catch (error) {
      return failed(
        'product_unavailable',
        `login form could not be submitted: ${messageOf(error)}`,
      );
    }
    absorbCookies(submitted, jar);

    if (submitted.status === 429 || submitted.status >= 500) {
      return failed('product_unavailable', `login answered ${submitted.status}`);
    }
    if (submitted.status >= 300 && submitted.status < 400) {
      const location = submitted.headers.get('location');
      if (location === null) {
        return failed('product_unavailable', 'login redirected without a location');
      }
      const target = pathOnly(location, input.publicOrigin);
      if (target.startsWith('/setup')) {
        return failed('form_changed', 'the product routed the sign-in to its setup page');
      }
      if (target.startsWith('/login')) {
        return failed('credential_rejected', 'the product redirected back to its login form');
      }
      return confirmSession(input, jar, expectedEmail, options.timeoutMs, doFetch);
    }
    if (submitted.status === 401 || submitted.status === 403) {
      return failed('credential_rejected', 'the product refused the sign-in');
    }
    if (submitted.status === 400 || submitted.status === 422) {
      const body = await text(submitted);
      if (hasChallenge(body)) {
        return failed('human_challenge', 'the login page presents a human challenge');
      }
      if (CSRF_FAILURE.test(body)) {
        if (attempt === 0) continue;
        return failed('csrf_stale', 'the product rejected the form token twice');
      }
      if (hasLoginForm(body)) {
        return failed('credential_rejected', 'the product refused the sign-in');
      }
      return failed('form_changed', `login answered ${submitted.status}`);
    }
    if (submitted.status === 200) {
      const body = await text(submitted);
      if (hasChallenge(body)) {
        return failed('human_challenge', 'the login page presents a human challenge');
      }
      if (hasLoginForm(body)) {
        return failed('credential_rejected', 'the product refused the sign-in');
      }
      return failed('form_changed', 'the sign-in answer was not the product home redirect');
    }
    return failed('form_changed', `login answered ${submitted.status} instead of the home page`);
  }

  return failed('csrf_stale', 'the product rejected the form token twice');
}

/**
 * A positive confirmation: which principal does Redash think this jar belongs to?
 *
 * Unauthenticated `/api/` requests answer `404` (Redash's unauthorized handler for API paths) and
 * a valid session answers `200 {user: {id, email, ...}}`. Malformed answers are never confirmation.
 */
export async function fetchRedashSession(
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
  jar: CookieJar,
  timeoutMs: number,
  doFetch?: typeof globalThis.fetch,
): Promise<RedashSessionResult> {
  const transport = doFetch ?? (productFetch as typeof globalThis.fetch);
  let response: Response;
  try {
    const browser = new URL(input.publicOrigin);
    response = await transport(absolute(SESSION_PATH, input.origin), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        host: browser.host,
        'x-forwarded-proto': browser.protocol.replace(':', ''),
        accept: 'application/json',
        ...(jar.values.size === 0 ? {} : { cookie: cookieHeader(jar.values) }),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'product_unavailable',
      detail: `the session probe could not be read: ${messageOf(error)}`,
    };
  }
  absorbCookies(response, jar);

  if (response.status === 401 || response.status === 403 || response.status === 404) {
    return {
      ok: false,
      reason: 'unauthenticated',
      detail: `the session probe answered ${response.status}`,
    };
  }
  if (response.status === 429 || response.status >= 500) {
    return {
      ok: false,
      reason: 'product_unavailable',
      detail: `the product answered ${response.status}`,
    };
  }
  if (response.status !== 200) {
    return {
      ok: false,
      reason: 'session_unconfirmed',
      detail: `the session probe answered ${response.status}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await text(response));
  } catch {
    parsed = null;
  }
  const user = recordOf(recordOf(parsed)?.['user']);
  const email = typeof user?.['email'] === 'string' ? user['email'].toLowerCase() : null;
  const id = idOf(user);
  if (email === null || email.length === 0 || id === null) {
    return {
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product answered without a usable user record',
    };
  }
  return { ok: true, userId: id, email };
}

async function confirmSession(
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
  jar: CookieJar,
  expectedEmail: string,
  timeoutMs: number,
  doFetch: typeof globalThis.fetch,
): Promise<RedashSignInResult> {
  const session = await fetchRedashSession(input, jar, timeoutMs, doFetch);
  if (!session.ok) {
    if (session.reason === 'product_unavailable') {
      return failed('product_unavailable', session.detail);
    }
    return failed('session_unconfirmed', session.detail);
  }
  if (session.email.toLowerCase() !== expectedEmail) {
    return failed('session_unconfirmed', 'the product authenticated a different account');
  }
  return {
    ok: true,
    cookies: emittedCookies(jar),
    userId: session.userId,
    email: session.email,
  };
}

type Call = (
  path: string,
  init: { readonly method: 'GET' | 'POST'; readonly body?: URLSearchParams },
) => Promise<Response>;

function makeCall(
  jar: CookieJar,
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
  timeoutMs: number,
  doFetch: typeof globalThis.fetch,
): Call {
  return (path, init) => {
    const browser = new URL(input.publicOrigin);
    return doFetch(absolute(path, input.origin), {
      method: init.method,
      redirect: 'manual',
      headers: {
        host: browser.host,
        'x-forwarded-proto': browser.protocol.replace(':', ''),
        accept: 'text/html',
        ...(init.method === 'POST'
          ? {
              'content-type': 'application/x-www-form-urlencoded',
              origin: input.publicOrigin,
              referer: `${input.publicOrigin}${LOGIN_PATH}`,
            }
          : {}),
        ...(jar.values.size === 0 ? {} : { cookie: cookieHeader(jar.values) }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
}

function hasLoginForm(html: string): boolean {
  return (
    LOGIN_FORM.test(html) &&
    /\bname=["']email["']/i.test(html) &&
    /\bname=["']password["']/i.test(html)
  );
}

function hasChallenge(html: string): boolean {
  return CHALLENGE_MARKERS.some((marker) => html.includes(marker));
}

function pathOnly(location: string, publicOrigin: string): string {
  try {
    const url = new URL(location, publicOrigin);
    return `${url.pathname}${url.search}`;
  } catch {
    return location.startsWith('/') ? location : `/${location}`;
  }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function idOf(body: Record<string, unknown> | null): string | null {
  const id = body?.['id'];
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) return String(id);
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

function failed(reason: RelayFailure, detail: string): RedashSignInResult {
  return { ok: false, reason, detail };
}
