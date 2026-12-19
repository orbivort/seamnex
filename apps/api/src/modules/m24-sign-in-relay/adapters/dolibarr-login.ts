import { createHash } from 'node:crypto';
import type { RelayFailure } from '../relay.contract';
import {
  absorbCookies,
  absolute,
  cookieHeader,
  emittedCookies,
  jarFromCookies,
  messageOf,
  newJar,
  pathOf,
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
 * ADR-BE-22 — D06-02 Dolibarr 24.0.4, driven over its own login form.
 *
 * The facts below were read from the pinned image (`index.php`, `main.inc.php`,
 * `core/login/functions_dolibarr.php` and the rendered login page):
 *
 *   * The login form is `POST /index.php?mainmenu=home` (its server-rendered action), carrying a
 *     hidden `token` equal to `newToken()` and `username`/`password` inputs. The token is stable
 *     for a session unless `MAIN_SECURITY_CSRF_TOKEN_RENEWAL_ON_EACH_CALL` is configured; a stale
 *     token answers with the `SecurityTokenHasExpired` warning and re-renders the login form.
 *   * A successful sign-in answers `200` with the application home page
 *     (`<body id="mainbody">`, title `Home - Dolibarr`), not a redirect. A wrong password, a
 *     disabled account (`statut = 0`) and a stale token all answer with the login page again
 *     (`<form id="login">`, `<title>Login @`), so the body decides between them and the driver
 *     never retries — a second attempt would count against the product's login-failure budget.
 *   * The session cookie is named `DOLSESSID_<instance prefix>`, so its name is read from
 *     `Set-Cookie` rather than assumed. The relay dials the container alias while the product is
 *     reached by its public `Host`; `X-Forwarded-Proto` carries the browser's scheme.
 *   * Dolibarr signs in with the `login` column, or with the `email` column when the submitted
 *     value contains `@` (`check_user_password_dolibarr`). The provisioning client uses that to
 *     map a platform login containing `@` onto a `@`-free product login while keeping the email
 *     address as the sign-in identifier.
 */

const LOGIN_PATH = '/index.php';

/** Max redirect hops `verify` follows before calling the chain a loop. */
const MAX_HOPS = 3;

/** Characters Dolibarr refuses in the login column (`getDolGlobalLoginBadCharUnauthorized`). */
const LOGIN_UNSAFE = /[^a-z0-9._-]/;

/**
 * The product-local login a platform login is stored under.
 *
 * Dolibarr's default `MAIN_LOGIN_BADCHARUNAUTHORIZED` includes `@` (and `, < > " '`), so a
 * platform login that already carries a domain cannot be stored in `llx_user.login` as-is. A
 * plain platform login is kept unchanged; an address-shaped or otherwise unsafe one is reduced to
 * safe characters plus a deterministic digest so two addresses sharing a local part never collide.
 * The provisioning client writes the address into `email`, which Dolibarr accepts as the username
 * during sign-in because it contains `@`.
 */
export function dolibarrUsername(login: string): string {
  const value = login.trim().toLowerCase();
  if (value.length > 0 && value.length <= 50 && !LOGIN_UNSAFE.test(value)) return value;

  const base = value
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 43);
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 6);
  return `${base.length > 0 ? base : 'user'}-${digest}`;
}

/** The product-local address derived from a platform login, or the login itself when it is one. */
export function dolibarrEmail(login: string, publicOrigin: string): string {
  const value = login.trim().toLowerCase();
  if (value.includes('@')) return value;
  return `${value}@${new URL(publicOrigin).hostname.toLowerCase()}`;
}

/** Form-shaped human challenges. Dolibarr ships optional CAPTCHA/TOTP screens; never automate. */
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

export const dolibarrLogin: ProductLoginAdapter = {
  name: 'dolibarr',

  async signIn(input: ProductLoginInput, options: DriverOptions): Promise<ProductLoginResult> {
    const jar = newJar();
    const call = makeCall(jar, input, options.timeoutMs, options.fetch ?? productFetch);

    // ---- ① Fetch the form and read Dolibarr's session token -----------------------------------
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
    if (first.status !== 200) {
      return failed('product_unavailable', `login page answered ${first.status}`);
    }

    const html = await text(first);
    if (hasChallenge(html)) return failed('human_challenge', 'the login page presents a challenge');
    const token = tokenFrom(html);
    const action = loginAction(html);
    if (!hasLoginForm(html) || token === null) {
      return failed(
        'form_changed',
        `the login page no longer carries Dolibarr's form and token${html.length === 0 ? ' (empty body)' : ''}`,
      );
    }

    // ---- ② Submit -----------------------------------------------------------------------------
    let submitted: Response;
    try {
      submitted = await call(action ?? LOGIN_PATH, {
        method: 'POST',
        body: new URLSearchParams({
          token,
          actionlogin: 'login',
          loginfunction: 'loginfunction',
          username: input.username.trim().toLowerCase(),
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

    if (submitted.status >= 500 || submitted.status === 429) {
      return failed('product_unavailable', `login answered ${submitted.status}`);
    }
    if (submitted.status >= 300 && submitted.status < 400) {
      const location = submitted.headers.get('location');
      if (location === null) {
        return failed('product_unavailable', 'login redirected without a location');
      }
      return confirm(call, jar, pathOf(location, input.publicOrigin), input);
    }
    if (submitted.status === 401 || submitted.status === 403) {
      return failed('credential_rejected', 'the product refused the sign-in');
    }
    if (submitted.status !== 200) {
      return failed('form_changed', `login answered ${submitted.status} instead of the home page`);
    }

    const body = await text(submitted);
    if (hasChallenge(body)) return failed('human_challenge', 'the login page presents a challenge');
    if (body.includes('SecurityTokenHasExpired')) {
      return failed('csrf_stale', 'the product rejected the form token');
    }
    if (hasLoginForm(body)) {
      return failed('credential_rejected', 'the product refused the sign-in');
    }
    if (!isSignedIn(body)) {
      return failed('form_changed', 'the sign-in answer was not the product home page');
    }
    if (jar.values.size === 0) {
      return failed('session_unconfirmed', 'the product set no session cookie');
    }
    return { ok: true, cookies: emittedCookies(jar) };
  },

  async verify(input: SessionVerifyInput, options: DriverOptions): Promise<SessionCheck> {
    const jar = jarFromCookies(input.cookies);
    if (jar.values.size === 0) return { ok: false, reason: 'session_unconfirmed' };

    const call = makeCall(jar, input, options.timeoutMs, options.fetch ?? productFetch);
    let path = LOGIN_PATH;
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      let response: Response;
      try {
        response = await call(path, { method: 'GET' });
      } catch {
        return { ok: false, reason: 'product_unavailable' };
      }
      absorbCookies(response, jar);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (location === null) return { ok: false, reason: 'session_unconfirmed' };
        const next = pathOf(location, input.publicOrigin);
        if (next === path) return { ok: false, reason: 'session_unconfirmed' };
        path = next;
        continue;
      }
      if (response.status !== 200) return { ok: false, reason: 'session_unconfirmed' };

      const body = await text(response);
      if (hasChallenge(body)) return { ok: false, reason: 'session_unconfirmed' };
      if (hasLoginForm(body) || !isSignedIn(body)) {
        return { ok: false, reason: 'session_unconfirmed' };
      }
      return { ok: true, cookies: emittedCookies(jar) };
    }
    return { ok: false, reason: 'session_unconfirmed' };
  },
};

/**
 * Walk a post-login redirect and require the application home page. A `200` that renders the
 * login form is the product refusing the session it was handed, not a signed-in page.
 */
async function confirm(
  call: Call,
  jar: CookieJar,
  startPath: string,
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
): Promise<ProductLoginResult> {
  let path = startPath;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    let response: Response;
    try {
      response = await call(path, { method: 'GET' });
    } catch (error) {
      return failed('product_unavailable', `the product could not be read: ${messageOf(error)}`);
    }
    absorbCookies(response, jar);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) return failed('session_unconfirmed', 'the product redirected nowhere');
      const next = pathOf(location, input.publicOrigin);
      if (next === path) {
        return failed('session_unconfirmed', 'the product redirected in a loop');
      }
      path = next;
      continue;
    }
    if (response.status !== 200) {
      return failed('session_unconfirmed', `the product answered ${response.status}`);
    }
    const body = await text(response);
    if (hasChallenge(body)) return failed('human_challenge', 'the product presented a challenge');
    if (hasLoginForm(body)) {
      return failed('session_unconfirmed', 'the product still shows its login form');
    }
    if (!isSignedIn(body)) {
      return failed('session_unconfirmed', 'the product answered without its home page');
    }
    if (jar.values.size === 0) {
      return failed('session_unconfirmed', 'the product set no session cookie');
    }
    return { ok: true, cookies: emittedCookies(jar) };
  }
  return failed('session_unconfirmed', 'the product redirected in a loop');
}

type Call = (
  path: string,
  init: { method: 'GET' | 'POST'; body?: URLSearchParams },
) => Promise<Response>;

function makeCall(
  jar: CookieJar,
  input: Pick<ProductLoginInput, 'origin' | 'publicOrigin'>,
  timeoutMs: number,
  doFetch: DriverOptions['fetch'],
): Call {
  const transport = doFetch ?? (productFetch as typeof globalThis.fetch);
  return (path, init) =>
    transport(absolute(path, input.origin), {
      method: init.method,
      redirect: 'manual',
      headers: {
        host: new URL(input.publicOrigin).host,
        'x-forwarded-proto': new URL(input.publicOrigin).protocol.replace(':', ''),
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
}

/** The hidden `token` input (or the meta tag) Dolibarr renders; attribute order can vary. */
export function tokenFrom(html: string): string | null {
  const input = /<input[^>]*\bname=["']token["'][^>]*>/i.exec(html)?.[0];
  const inputValue = input === undefined ? undefined : /\bvalue=["']([^"']+)["']/i.exec(input)?.[1];
  if (inputValue !== undefined && inputValue.length > 0) return inputValue;

  const meta = /<meta[^>]*\bname=["']anti-csrf-newtoken["'][^>]*>/i.exec(html)?.[0];
  const metaValue = meta === undefined ? undefined : /\bcontent=["']([^"']+)["']/i.exec(meta)?.[1];
  return metaValue !== undefined && metaValue.length > 0 ? metaValue : null;
}

/** The server-rendered `action` of the login form, resolved to a path the relay can dial. */
function loginAction(html: string): string | null {
  const tag = loginFormTag(html);
  if (tag === null) return null;
  const action = /\baction=["']([^"']+)["']/i.exec(tag)?.[1];
  return action === undefined || action.length === 0 ? null : action;
}

function loginFormTag(html: string): string | null {
  return /<form[^>]*\bid=["']login["'][^>]*>/i.exec(html)?.[0] ?? null;
}

/**
 * The login form itself: id `login`, both credential fields and the token field. The identity is
 * what keeps a user-card or settings form from being mistaken for the login page.
 */
function hasLoginForm(html: string): boolean {
  return (
    loginFormTag(html) !== null &&
    /\bname=["']username["']/i.test(html) &&
    /\bname=["']password["']/i.test(html)
  );
}

/** The signed-in application body; the login page uses `class="body bodylogin"` instead. */
function isSignedIn(html: string): boolean {
  return /<body[^>]*\bid=["']mainbody["']/i.test(html);
}

function hasChallenge(html: string): boolean {
  return CHALLENGE_MARKERS.some((marker) => html.includes(marker));
}

function failed(reason: RelayFailure, detail: string): ProductLoginResult {
  return { ok: false, reason, detail };
}
