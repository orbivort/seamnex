import { redactValue } from '../../../common/logging/masking';
import { productFetch } from '../product-http';
import {
  absorbCookies,
  cookieHeader,
  jarFromCookies,
  messageOf,
  newJar,
  text,
  type CookieJar,
} from './shared';
import {
  fetchRedashSession,
  redashCsrfToken,
  redashEmail,
  redashSignInWithUser,
} from './redash-login';
import type { AdminOnboardingInput, AdminOnboardingResult } from '../provisioning-adapter';

/**
 * ADR-BE-22 §Onboarding — D11-02 Redash, from an empty instance to a usable administrator API key.
 *
 * Redash has no administrator credential declared by the catalogue's environment schema: its first
 * run is an unauthenticated `/setup` wizard that exists only while no organization does. The
 * platform therefore generates the first administrator's password, stores it as the instance
 * secret `REDASH_ADMIN_PASSWORD`, submits the product's own form, and reads the administrator's
 * API key from its user resource. The stored password is the break-glass credential and the way
 * back in when the key is lost.
 *
 * Two rules keep it from overreaching:
 *
 *   * **It never takes over someone else's instance.** A `302` from `/setup` means setup is already
 *     complete. If the password offered is one this platform just generated, the attempt stops at
 *     `admin_exists` without submitting anything; only a stored password is presented, which is
 *     how the platform recovers after its own key was lost.
 *   * **No password is ever returned, logged or put in a detail.** The caller stores it before this
 *     module runs; details carry statuses only, and any transport text is redacted.
 *
 * The calls are not retried here. A refused password is a verdict; an unreachable product is the
 * caller's quiet-period decision (`bootstrapHoldMs`).
 */

const SETUP_PATH = '/setup';
const USERS_PATH = '/api/users';
const ADMIN_NAME = 'Seamnex Administrator';

type Failure = Extract<AdminOnboardingResult, { ok: false }>;

type SetupPage =
  | { readonly ok: true; readonly state: 'complete' }
  | {
      readonly ok: true;
      readonly state: 'fresh';
      readonly token: string;
      readonly jar: CookieJar;
    }
  | Failure;

const ADMIN_EXISTS: Failure = {
  ok: false,
  reason: 'admin_exists',
  detail:
    'the product already has an administrator the platform did not create; a person must store an API key minted from that account',
};

export async function bootstrapRedashAdmin(
  input: AdminOnboardingInput,
  options: { readonly timeoutMs: number },
): Promise<AdminOnboardingResult> {
  const adminEmail = redashEmail('admin', input.publicOrigin);
  const page = await fetchSetupPage(input, options.timeoutMs);
  if (!page.ok) return page;

  if (page.state === 'complete') {
    if (input.adminPasswordIsNew) return ADMIN_EXISTS;
    return signInStoredAdmin(input, adminEmail, options.timeoutMs);
  }

  const posted = await postSetup(input, adminEmail, page.token, page.jar, options.timeoutMs);
  if (posted.ok) {
    return mintToken(input, adminEmail, posted.jar, options.timeoutMs);
  }
  if (posted.reason === 'product_unavailable') return posted;

  /*
   * Setup can complete between the GET and the POST — another process, or a person already on the
   * wizard. Re-read `/setup` once: if it now redirects, this attempt lost the race, and only a
   * password stored by an earlier attempt may be presented.
   */
  const after = await fetchSetupPage(input, options.timeoutMs);
  if (after.ok && after.state === 'complete') {
    if (input.adminPasswordIsNew) return ADMIN_EXISTS;
    return signInStoredAdmin(input, adminEmail, options.timeoutMs);
  }
  return posted;
}

async function fetchSetupPage(input: AdminOnboardingInput, timeoutMs: number): Promise<SetupPage> {
  const jar = newJar();
  let response: Response;
  try {
    response = await productFetch(`${input.origin}${SETUP_PATH}`, {
      method: 'GET',
      redirect: 'manual',
      headers: baseHeaders(input.publicOrigin, 'text/html'),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return failure('product_unavailable', `the setup page could not be read: ${messageOf(error)}`);
  }

  if (response.status >= 300 && response.status < 400) {
    return { ok: true, state: 'complete' };
  }
  if (response.status === 429 || response.status >= 500) {
    return failure('product_unavailable', `the product answered ${response.status}`);
  }
  if (response.status !== 200) {
    return failure('form_changed', `the setup page answered ${response.status}`);
  }

  absorbCookies(response, jar);
  const html = await text(response);
  const token = redashCsrfToken(html);
  if (token === null || !/<form[^>]*\bname=["']create_account["']/i.test(html)) {
    return failure('form_changed', 'the setup page no longer carries its form and a CSRF token');
  }
  return { ok: true, state: 'fresh', token, jar };
}

async function postSetup(
  input: AdminOnboardingInput,
  adminEmail: string,
  token: string,
  jar: CookieJar,
  timeoutMs: number,
): Promise<{ readonly ok: true; readonly jar: CookieJar } | Failure> {
  let response: Response;
  try {
    response = await productFetch(`${input.origin}${SETUP_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...baseHeaders(input.publicOrigin, 'text/html'),
        'content-type': 'application/x-www-form-urlencoded',
        origin: input.publicOrigin,
        referer: `${input.publicOrigin}${SETUP_PATH}`,
        ...(jar.values.size === 0 ? {} : { cookie: cookieHeader(jar.values) }),
      },
      body: new URLSearchParams({
        csrf_token: token,
        name: ADMIN_NAME,
        email: adminEmail,
        password: input.adminPassword,
        org_name: input.siteName,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return failure(
      'product_unavailable',
      `the setup form could not be submitted: ${redactValue(messageOf(error), input.adminPassword)}`,
    );
  }
  absorbCookies(response, jar);

  if (response.status >= 300 && response.status < 400) return { ok: true, jar };
  if (response.status === 429 || response.status >= 500) {
    return failure('product_unavailable', `the product answered ${response.status}`);
  }
  return failure('form_changed', `the product refused the setup (answered ${response.status})`);
}

async function signInStoredAdmin(
  input: AdminOnboardingInput,
  adminEmail: string,
  timeoutMs: number,
): Promise<AdminOnboardingResult> {
  const signedIn = await redashSignInWithUser(
    {
      origin: input.origin,
      publicOrigin: input.publicOrigin,
      username: 'admin',
      credential: input.adminPassword,
    },
    { timeoutMs },
  );
  if (!signedIn.ok) {
    if (signedIn.reason === 'credential_rejected') {
      return failure(
        'credential_rejected',
        'the product refused the administrator password the platform stored',
      );
    }
    return failure(signedIn.reason, signedIn.detail);
  }
  const jar = jarFromCookies(signedIn.cookies);
  return fetchAdminApiKey(input, adminEmail, jar, signedIn.userId, timeoutMs);
}

async function mintToken(
  input: AdminOnboardingInput,
  adminEmail: string,
  jar: CookieJar,
  timeoutMs: number,
): Promise<AdminOnboardingResult> {
  const session = await fetchRedashSession(
    { origin: input.origin, publicOrigin: input.publicOrigin },
    jar,
    timeoutMs,
  );
  if (!session.ok) {
    if (session.reason === 'product_unavailable') {
      return failure('product_unavailable', session.detail);
    }
    return failure('session_unconfirmed', 'the product completed setup without a usable session');
  }
  if (session.email.toLowerCase() !== adminEmail) {
    return failure(
      'session_unconfirmed',
      'the product completed setup for a different account than the one requested',
    );
  }
  return fetchAdminApiKey(input, adminEmail, jar, session.userId, timeoutMs);
}

async function fetchAdminApiKey(
  input: AdminOnboardingInput,
  adminEmail: string,
  jar: CookieJar,
  userId: string,
  timeoutMs: number,
): Promise<AdminOnboardingResult> {
  const cookie = cookieHeader(jar.values);
  let response: Response;
  try {
    response = await productFetch(`${input.origin}${USERS_PATH}/${encodeURIComponent(userId)}`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        ...baseHeaders(input.publicOrigin, 'application/json'),
        ...(cookie.length === 0 ? {} : { cookie }),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return failure(
      'product_unavailable',
      `the administrator account could not be read: ${messageOf(error)}`,
    );
  }

  if (response.status === 429 || response.status >= 500) {
    return failure('product_unavailable', `the product answered ${response.status}`);
  }
  if (response.status !== 200) {
    return failure('session_unconfirmed', `the administrator account answered ${response.status}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await text(response));
  } catch {
    parsed = null;
  }
  const record =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const email = typeof record?.['email'] === 'string' ? record['email'].toLowerCase() : null;
  if (email !== null && email !== adminEmail) {
    return failure('session_unconfirmed', 'the product returned a different account');
  }
  const apiKey = record?.['api_key'];
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    return failure('form_changed', 'the administrator account carries no API key');
  }
  return { ok: true, token: apiKey, adminEmail };
}

function baseHeaders(publicOrigin: string, accept: string): Record<string, string> {
  const browser = new URL(publicOrigin);
  return {
    // The public name is the one the product was configured with; the alias is not.
    host: browser.host,
    'x-forwarded-proto': browser.protocol.replace(':', ''),
    accept,
  };
}

function failure(
  reason: Extract<AdminOnboardingResult, { ok: false }>['reason'],
  detail: string,
): Failure {
  return { ok: false, reason, detail };
}
