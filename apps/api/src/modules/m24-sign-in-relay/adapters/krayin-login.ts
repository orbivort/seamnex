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
 * ADR-BE-22 — D01-02 Krayin CRM 2.2.0, driven over Laravel's own admin sign-in form.
 *
 * The mechanism matches the other form-driven adapters: fetch the login page, keep its cookies,
 * submit the CSRF token with the derived email and password, then confirm the application answers.
 * Krayin's observable facts come from `packages/Webkul/Admin`:
 *
 *   * The login form is `/admin/login`, rendered with Laravel's hidden `_token` input and the
 *     `email` and `password` fields (`SessionController::create` / `store`). The form action is
 *     server-rendered inside the Vue component wrapper, so its path is the freshness marker.
 *   * A refused password, a disabled account and a rejected CSRF token all land back on
 *     `/admin/login`; the controller fakes none of them apart. The driver therefore never retries —
 *     one failed attempt would otherwise count twice against the product's own login throttling.
 *   * Krayin signs in with the **email** column (`auth()->guard('user')->attempt`). The platform
 *     login can be a plain username, so both this adapter and the provisioning client use
 *     `krayinEmail()` to derive the same product-local address.
 *   * The session is a Laravel file session named `krayin_crm_session`, and the product is reached
 *     by the public `Host` while the relay dials the container alias. `X-Forwarded-Proto` carries
 *     the browser's scheme so `APP_URL`'s Secure-cookie decision matches the edge.
 *   * Confirmation is the product's own post-login redirect: an authenticated session is sent away
 *     from the login route, and the application page must answer `200` without the login form.
 */

const LOGIN_PATH = '/admin/login';

/** Max redirects one confirmation walk follows before calling the walk a loop. */
const MAX_HOPS = 4;

/**
 * Form-shaped human challenges. Krayin 2.2.0 ships no second factor, so this is a guard against a
 * future or third-party login screen; automating a challenge is refused outright.
 */
const CHALLENGE_MARKERS = [
  'name="otp"',
  'name="totp"',
  "name='totp'",
  'class="g-recaptcha"',
  'data-sitekey=',
] as const;

/**
 * The product-local address Krayin signs in with.
 *
 * Derived from the public host rather than the directory address (NFR-4.13): a platform login that
 * already carries `@` is used unchanged, otherwise the host makes it a valid email. The same helper
 * is used when provisioning the account, so the address created is the address signed in as.
 */
export function krayinEmail(login: string, publicOrigin: string): string {
  const value = login.trim().toLowerCase();
  if (value.includes('@')) return value;
  return `${value}@${new URL(publicOrigin).hostname.toLowerCase()}`;
}

export const krayinLogin: ProductLoginAdapter = {
  name: 'krayin',

  async signIn(input: ProductLoginInput, options: DriverOptions): Promise<ProductLoginResult> {
    const email = krayinEmail(input.username, input.publicOrigin);
    const jar = newJar();
    const call = makeCall(jar, input, options.timeoutMs, options.fetch ?? productFetch);

    // ---- ① Fetch the form and read Laravel's CSRF token ---------------------------------------
    let first: Response;
    try {
      first = await call(LOGIN_PATH, { method: 'GET' });
    } catch (error) {
      return failed('product_unavailable', `login page could not be fetched: ${messageOf(error)}`);
    }
    absorbCookies(first, jar);

    /*
     * With an empty jar an authenticated session cannot explain a redirect; the login route has
     * moved or an interstitial answered instead. Guessing past it would submit to a page the
     * driver never read.
     */
    if (first.status >= 300 && first.status < 400) {
      return failed('form_changed', 'the login route answered with a redirect instead of the form');
    }
    if (first.status !== 200) {
      return failed('product_unavailable', `login page answered ${first.status}`);
    }

    const html = await text(first);
    if (hasChallenge(html)) return failed('human_challenge', 'the login page presents a challenge');
    const token = csrfToken(html);
    if (!hasLoginForm(html) || token === null) {
      return failed(
        'form_changed',
        `the login page no longer carries Krayin's form and CSRF token${html.length === 0 ? ' (empty body)' : ''}`,
      );
    }

    // ---- ② Submit -----------------------------------------------------------------------------
    let submitted: Response;
    try {
      submitted = await call(LOGIN_PATH, {
        method: 'POST',
        body: new URLSearchParams({
          _token: token,
          email,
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

    if (submitted.status >= 500) {
      return failed('product_unavailable', `login answered ${submitted.status}`);
    }
    // The web guard always redirects on success and on failure; a 2xx is a changed contract.
    if (submitted.status < 300 || submitted.status >= 400) {
      return failed('form_changed', `login answered ${submitted.status} instead of a redirect`);
    }

    const location = submitted.headers.get('location');
    if (location === null) {
      return failed('product_unavailable', 'login redirected without a location');
    }
    const target = pathOf(location, input.publicOrigin);

    /*
     * A refused password, an inactive account and a stale CSRF token all redirect back to the
     * login route. One attempt, then stop: there is no distinguishable retry that would not spend
     * a second login attempt on the person's account.
     */
    if (target.startsWith(LOGIN_PATH)) {
      return failed('credential_rejected', 'the product refused the sign-in');
    }

    // ---- ③ Confirm: the application answers with the jar the login produced -------------------
    return confirm(call, jar, target, input);
  },

  async verify(input: SessionVerifyInput, options: DriverOptions): Promise<SessionCheck> {
    const jar = jarFromCookies(input.cookies);
    if (jar.values.size === 0) return { ok: false, reason: 'session_unconfirmed' };

    const call = makeCall(jar, input, options.timeoutMs, options.fetch ?? productFetch);
    let response: Response;
    try {
      response = await call(LOGIN_PATH, { method: 'GET' });
    } catch {
      return { ok: false, reason: 'product_unavailable' };
    }
    absorbCookies(response, jar);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      const next = location === null ? '' : pathOf(location, input.publicOrigin);
      if (next.length > 0 && !next.startsWith(LOGIN_PATH)) {
        return { ok: true, cookies: emittedCookies(jar) };
      }
    }
    return { ok: false, reason: 'session_unconfirmed' };
  },
};

/**
 * Walk the post-login redirect and require the application page to answer.
 *
 * A 200 that still renders the login form is the product handing back the form — a session that
 * looks present and is not — so it fails here rather than in the browser.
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
      if (next.startsWith(LOGIN_PATH)) {
        return failed('session_unconfirmed', 'the product did not accept the session it was given');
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
        // The relay reaches the container alias; Laravel serves the public host the route names.
        host: new URL(input.publicOrigin).host,
        // The edge terminates TLS, and Laravel uses this to agree on Secure cookies and redirects.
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

/** The hidden `_token` input Laravel's `@csrf` renders; the attribute order can vary. */
function csrfToken(html: string): string | null {
  const byName = /<input[^>]*name=["']_token["'][^>]*value=["']([^"']+)["'][^>]*>/i.exec(html)?.[1];
  if (byName !== undefined && byName.length > 0) return byName;
  const byValue = /<input[^>]*value=["']([^"']+)["'][^>]*name=["']_token["'][^>]*>/i.exec(
    html,
  )?.[1];
  return byValue !== undefined && byValue.length > 0 ? byValue : null;
}

/**
 * The login form itself: the action points at the login route and carries both credential fields.
 *
 * The action check is what keeps a user-settings form with its own email/password inputs from
 * being mistaken for the login page during confirmation.
 */
function hasLoginForm(html: string): boolean {
  return (
    /<[^>]*action=["'][^"']*\/admin\/login["'][^>]*>/i.test(html) &&
    /<input[^>]*name=["']email["']/i.test(html) &&
    /<input[^>]*name=["']password["']/i.test(html)
  );
}

function hasChallenge(html: string): boolean {
  return CHALLENGE_MARKERS.some((marker) => html.includes(marker));
}

function failed(reason: RelayFailure, detail: string): ProductLoginResult {
  return { ok: false, reason, detail };
}
