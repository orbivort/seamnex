import { productFetch } from '../product-http';
import { metabaseEmail } from './metabase-login';
import type { AdminOnboardingInput, AdminOnboardingResult } from '../provisioning-adapter';

/**
 * ADR-BE-22 §Onboarding — D11-01 Metabase, from a product with no administrator to a usable API key.
 *
 * Metabase is the first relayed product that cannot be provisioned from a credential the deploy
 * seeds: its first run is an unauthenticated `/setup` wizard that exists only while no user does,
 * and the open-source image accepts no environment variable for an administrator. Until somebody
 * completes that wizard there is no account to sign in with, so the platform used to stop at
 * `admin_credential_missing` and leave the operator a manual step.
 *
 * This module takes that step, and only that step:
 *
 *   1. `GET /api/session/properties` — is there a user yet, and what is the setup token;
 *   2. `POST /api/setup` (fresh) or `POST /api/session` (an earlier attempt already set it up);
 *   3. `GET /api/permissions/group` — the Administrators group;
 *   4. `GET /api/api-key`, revoke any key already named `seamnex-relay`, then `POST /api/api-key` —
 *      a key in that group, which is what the provisioning client sends. The revoke is the recovery
 *      path: v0.65 refuses a duplicate name, and this flow runs when the platform no longer holds
 *      the key it created earlier.
 *
 * Two rules keep it from overreaching:
 *
 *   * **It never takes over someone else's instance.** If the product already has an administrator
 *     and the password offered is one this platform just generated, the attempt stops at
 *     `admin_exists` without submitting anything. Only a password an earlier attempt stored is
 *     presented, which is how the platform recovers after its own key was lost.
 *   * **No password is ever returned, logged or put in a detail.** The caller stores it as an
 *     instance secret before this module runs; the result carries the key and the address only.
 *
 * The calls are not retried here. A refused password is a verdict, and a product that did not answer
 * is the caller's quiet-period decision (`bootstrapHoldMs`), exactly as the OpenProject bootstrap
 * splits them.
 */

const PROPERTIES_PATH = '/api/session/properties';
const SETUP_PATH = '/api/setup';
const SESSION_PATH = '/api/session';
const GROUPS_PATH = '/api/permissions/group';
const API_KEY_PATH = '/api/api-key';

/** The key's name in the product's own list; v0.65 refuses a second key with the same name. */
const KEY_NAME = 'seamnex-relay';

/** The administrator's display name inside the product. */
const ADMIN_FIRST_NAME = 'Seamnex';
const ADMIN_LAST_NAME = 'Administrator';

type Answer =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly status: number; readonly detail: string };

type Failure = Extract<AdminOnboardingResult, { ok: false }>;
type Session = { readonly ok: true; readonly session: string };

/**
 * A product that already has an administrator is refused without a sign-in attempt. Submitting a
 * freshly generated password there would burn the product's throttle budget on an account the
 * platform does not own, and a success would be a takeover of somebody else's instance.
 */
const ADMIN_EXISTS: Failure = {
  ok: false,
  reason: 'admin_exists',
  detail:
    'the product already has an administrator the platform did not create; a person must store a token minted from that account',
};

export async function bootstrapMetabaseAdmin(
  input: AdminOnboardingInput,
  options: { readonly timeoutMs: number },
): Promise<AdminOnboardingResult> {
  const adminEmail = metabaseEmail('admin', input.publicOrigin);
  const headers = baseHeaders(input.publicOrigin);

  const properties = await call(input.origin, PROPERTIES_PATH, {
    method: 'GET',
    headers,
    timeoutMs: options.timeoutMs,
  });
  if (!properties.ok) return failureOf(properties);

  const listed = recordOf(properties.body);
  const setupComplete = listed?.['has-user-setup'] === true;
  let session: string;

  if (setupComplete) {
    if (input.adminPasswordIsNew) return ADMIN_EXISTS;
    const signedIn = await signIn(input, adminEmail, headers, options.timeoutMs);
    if (!signedIn.ok) return signedIn;
    session = signedIn.session;
  } else {
    const token = listed?.['setup-token'];
    if (typeof token !== 'string' || token.length === 0) {
      return { ok: false, reason: 'form_changed', detail: 'the product reports no setup token' };
    }

    const completed = await completeSetup(input, adminEmail, token, headers, options.timeoutMs);
    if (completed.ok) {
      session = completed.session;
    } else {
      /*
       * Setup can complete between the two calls — another process, or a person who was already on
       * the wizard. Re-read the properties once: if the product now has a user, this attempt is the
       * one that lost the race, and only a stored password may be presented.
       */
      const after = await call(input.origin, PROPERTIES_PATH, {
        method: 'GET',
        headers,
        timeoutMs: options.timeoutMs,
      });
      if (!(after.ok && recordOf(after.body)?.['has-user-setup'] === true)) return completed;
      if (input.adminPasswordIsNew) return ADMIN_EXISTS;

      const signedIn = await signIn(input, adminEmail, headers, options.timeoutMs);
      if (!signedIn.ok) return signedIn;
      session = signedIn.session;
    }
  }

  const group = await administratorsGroup(input.origin, session, headers, options.timeoutMs);
  if (!group.ok) return group;

  /*
   * v0.65 answers `400 An API key with this name already exists`, and this flow runs precisely when
   * the platform no longer holds a key — a restored database, or a key revoked in the product. The
   * key left behind under the platform's reserved name is therefore an orphan: revoke it, then mint
   * the replacement. Nothing else is touched, and the name is one the platform owns.
   */
  const revoked = await revokeExistingKeys(input.origin, session, headers, options.timeoutMs);
  if (!revoked.ok) return revoked;

  const key = await createKey(input.origin, group.id, session, headers, options.timeoutMs);
  if (!key.ok) return key;

  return { ok: true, token: key.token, adminEmail };
}

async function completeSetup(
  input: AdminOnboardingInput,
  adminEmail: string,
  token: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Session | Failure> {
  const answer = await call(input.origin, SETUP_PATH, {
    method: 'POST',
    headers,
    timeoutMs,
    body: {
      token,
      user: {
        first_name: ADMIN_FIRST_NAME,
        last_name: ADMIN_LAST_NAME,
        email: adminEmail,
        password: input.adminPassword,
        site_name: input.siteName,
      },
      prefs: { site_name: input.siteName, site_locale: 'en', allow_tracking: false },
    },
  });
  if (!answer.ok) return failureOf(answer);

  const id = recordOf(answer.body)?.['id'];
  if (typeof id !== 'string' || id.length === 0) {
    return {
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product completed setup without a session',
    };
  }
  return { ok: true, session: id };
}

async function signIn(
  input: AdminOnboardingInput,
  adminEmail: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Session | Failure> {
  const answer = await call(input.origin, SESSION_PATH, {
    method: 'POST',
    headers,
    timeoutMs,
    body: { username: adminEmail, password: input.adminPassword },
  });
  if (!answer.ok) {
    if (answer.status === 401) {
      return {
        ok: false,
        reason: 'credential_rejected',
        detail: 'the product refused the administrator password the platform stored',
      };
    }
    return failureOf(answer);
  }

  const id = recordOf(answer.body)?.['id'];
  if (typeof id !== 'string' || id.length === 0) {
    return {
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product accepted the password without a session',
    };
  }
  return { ok: true, session: id };
}

async function administratorsGroup(
  origin: string,
  session: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ ok: true; id: number } | Failure> {
  const answer = await call(origin, GROUPS_PATH, {
    method: 'GET',
    headers: { ...headers, 'x-metabase-session': session },
    timeoutMs,
  });
  if (!answer.ok) return failureOf(answer);

  const rows = Array.isArray(answer.body) ? answer.body : [];
  const admin = rows.find((row): row is { id: number } => {
    const entry = recordOf(row);
    return entry?.['name'] === 'Administrators' && typeof entry['id'] === 'number';
  });
  if (admin === undefined) {
    return {
      ok: false,
      reason: 'form_changed',
      detail: 'the product lists no Administrators group',
    };
  }
  return { ok: true, id: admin.id };
}

/**
 * Revoke any key already carrying the platform's reserved name.
 *
 * The list is the product's own and is read with the administrator session; only an exact name
 * match is removed, so a key an operator created for something else is never touched. A product
 * that answers the list or a delete with an error is reported instead of being ignored: creating
 * the key would then fail anyway, and the reason would be less specific.
 */
async function revokeExistingKeys(
  origin: string,
  session: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ ok: true } | Failure> {
  const listed = await call(origin, API_KEY_PATH, {
    method: 'GET',
    headers: { ...headers, 'x-metabase-session': session },
    timeoutMs,
  });
  if (!listed.ok) return failureOf(listed);

  const rows = Array.isArray(listed.body) ? listed.body : [];
  for (const row of rows) {
    const entry = recordOf(row);
    if (entry === null || entry['name'] !== KEY_NAME) continue;
    const id = entry['id'];
    if (typeof id !== 'number' && typeof id !== 'string') continue;

    const removed = await call(origin, `${API_KEY_PATH}/${encodeURIComponent(String(id))}`, {
      method: 'DELETE',
      headers: { ...headers, 'x-metabase-session': session },
      timeoutMs,
    });
    if (!removed.ok) return failureOf(removed);
  }
  return { ok: true };
}

async function createKey(
  origin: string,
  groupId: number,
  session: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ ok: true; token: string } | Failure> {
  const answer = await call(origin, API_KEY_PATH, {
    method: 'POST',
    headers: { ...headers, 'x-metabase-session': session },
    timeoutMs,
    body: { name: KEY_NAME, group_id: groupId },
  });
  if (!answer.ok) return failureOf(answer);

  const token = recordOf(answer.body)?.['unmasked_key'];
  if (typeof token !== 'string' || token.length === 0) {
    return { ok: false, reason: 'form_changed', detail: 'the product created no key value' };
  }
  return { ok: true, token };
}

/**
 * One JSON call. A transport failure is status `0`, the same convention the provisioning client
 * uses, so the caller's quiet period can tell "not a verdict" from "the product answered".
 */
async function call(
  origin: string,
  path: string,
  options: {
    readonly method: 'GET' | 'POST' | 'DELETE';
    readonly headers: Record<string, string>;
    readonly timeoutMs: number;
    readonly body?: Record<string, unknown>;
  },
): Promise<Answer> {
  let response: Response;
  try {
    response = await productFetch(`${origin}${path}`, {
      method: options.method,
      redirect: 'manual',
      headers: {
        ...options.headers,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      detail: `the product could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const body = await parse(response);
  if (response.status >= 400) {
    return { ok: false, status: response.status, detail: messageOfBody(body) };
  }
  return { ok: true, body };
}

function failureOf(answer: Extract<Answer, { ok: false }>): Failure {
  if (answer.status === 0) {
    return { ok: false, reason: 'product_unavailable', detail: answer.detail };
  }
  const detail =
    answer.detail.length === 0
      ? `the product answered ${answer.status}`
      : `the product answered ${answer.status}: ${answer.detail}`;
  if (answer.status === 429 || answer.status >= 500) {
    return { ok: false, reason: 'product_unavailable', detail };
  }
  return { ok: false, reason: 'form_changed', detail };
}

function baseHeaders(publicOrigin: string): Record<string, string> {
  return {
    // The public name is the one the product was configured with; the alias is not.
    host: new URL(publicOrigin).host,
    'x-forwarded-proto': new URL(publicOrigin).protocol.replace(':', ''),
    accept: 'application/json',
  };
}

async function parse(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '');
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Metabase answers `{message}` or `{errors: {field: message}}`; anything longer is truncated. */
function messageOfBody(body: unknown): string {
  const record = recordOf(body);
  if (record === null) return '';
  const direct = record['message'];
  if (typeof direct === 'string' && direct.length > 0) return direct.slice(0, 240);
  const errors = record['errors'];
  if (typeof errors === 'object' && errors !== null && !Array.isArray(errors)) {
    const first = Object.values(errors as Record<string, unknown>).find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (first !== undefined) return first.slice(0, 240);
  }
  return '';
}
