import { Inject, Injectable } from '@nestjs/common';
import { redactValue } from '../../../common/logging/masking';
import { APP_CONFIG } from '../../../config/config.module';
import type { AppConfig } from '../../../config/config';
import { productFetch } from '../product-http';
import { absorbCookies, absolute, cookieHeader, messageOf, newJar, text } from './shared';
import { bootstrapRedashAdmin } from './redash-bootstrap';
import { redashCsrfToken, redashEmail } from './redash-login';
import type {
  AdminOnboardingInput,
  AdminOnboardingResult,
  CreatedProductUser,
  FoundProductUser,
  ProductApiResult,
  ProductProvisioningAdapter,
  ProductProvisioningTarget,
} from '../provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D11-02 Redash 26.9.0 provisioning over its admin API.
 *
 * Redash's API authenticates with a per-user API key in `Authorization: Key <api_key>`. The
 * administrator's key is an instance secret (the platform's bearer token slot), and a fresh
 * deployment has no administrator at all — first-run `/setup` creates one — so the platform
 * completes setup with a generated password stored as `REDASH_ADMIN_PASSWORD` and reads the API
 * key from the administrator's own user resource.
 *
 * Three product facts shape the per-user lifecycle:
 *
 *   * **The login is the email.** Redash matches `User.email` exactly when signing in, so the
 *     account this client creates has to be the address `redash-login.ts` signs in as. Both use
 *     `redashEmail()`.
 *   * **Create does not accept a password.** `POST /api/users?no_invite` creates an invited,
 *     invitation-pending account in the default group and answers with an `invite_link`. The
 *     password is set by driving that link's own form (with its hidden CSRF token); when a
 *     deployment returns no link, the reset-link flow is the fallback.
 *   * **Rotation uses a reset link, and offboarding disables.** `POST /api/users/:id/reset_password`
 *     returns a `reset_link` whose form sets the new password; the product invalidates existing
 *     sessions when the password hash changes. `POST /api/users/:id/disable` sets `disabled_at`,
 *     which rejects both new sign-ins and existing sessions while keeping the row and its history.
 *
 * The create and reset links Redash returns name the public host; they are rewritten to the
 * internal origin before the driver dials them.
 */

const USERS_PATH = '/api/users';
const NO_INVITE_QUERY = 'no_invite';

@Injectable()
export class RedashApiClient implements ProductProvisioningAdapter {
  readonly name = 'redash';
  /** A per-user API key sent as `Authorization: Key …`; the admin key is the bearer slot. */
  readonly credentialKind = 'bearer' as const;

  /**
   * ADR-BE-22 §Onboarding — Redash has no administrator until `/setup` runs and the image accepts
   * no environment variable for one. The platform creates the account with a generated password
   * stored under `REDASH_ADMIN_PASSWORD`, then reads the API key through that administrator.
   */
  readonly adminOnboarding = {
    passwordSecretName: 'REDASH_ADMIN_PASSWORD',
    bootstrap: (
      input: AdminOnboardingInput,
      options: { readonly timeoutMs: number },
    ): Promise<AdminOnboardingResult> => bootstrapRedashAdmin(input, options),
  };

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async createUser(
    target: ProductProvisioningTarget,
    user: {
      readonly login: string;
      readonly password: string;
      readonly firstName: string;
      readonly lastName: string;
      readonly email: string | null;
    },
  ): Promise<ProductApiResult<CreatedProductUser>> {
    const email = redashEmail(user.login, target.publicOrigin);
    const name = `${user.firstName} ${user.lastName}`.trim() || user.login;
    const created = await this.send<{ id?: unknown; invite_link?: unknown }>(
      target,
      'POST',
      `${USERS_PATH}?${NO_INVITE_QUERY}`,
      { name, email },
      user.password,
    );
    if (!created.ok) return created;

    const id = idOf(created.value);
    if (id === null) {
      return { ok: false, status: 0, detail: 'the product created no user record' };
    }

    const inviteLink =
      typeof created.value?.['invite_link'] === 'string' && created.value['invite_link'].length > 0
        ? created.value['invite_link']
        : null;
    let link = inviteLink;
    if (link === null) {
      const reset = await this.requestResetLink(target, id, user.password);
      if (!reset.ok) {
        return {
          ok: false,
          status: reset.status,
          detail: `the product created user ${id} but produced no invitation link: ${reset.detail}`,
        };
      }
      link = reset.value;
    }

    const completed = await completePasswordLink(
      target,
      link,
      user.password,
      this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS,
    );
    if (!completed.ok) {
      return {
        ok: false,
        status: completed.status,
        detail: `the product created user ${id} but did not accept its password: ${completed.detail}`,
      };
    }
    return { ok: true, value: { id, login: user.login } };
  }

  /** Rotate with the admin API's reset link; the product invalidates old sessions on the change. */
  async resetPassword(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<null>> {
    const link = await this.requestResetLink(target, userId, password);
    if (!link.ok) return link;
    return completePasswordLink(
      target,
      link.value,
      password,
      this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS,
    );
  }

  /** Deactivate the account; Redash keeps its row and rejects existing sessions immediately. */
  async disableUser(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<null>> {
    const result = await this.send<unknown>(
      target,
      'POST',
      `${USERS_PATH}/${encodeURIComponent(userId)}/disable`,
      undefined,
      undefined,
    );
    return result.ok ? { ok: true, value: null } : result;
  }

  /**
   * `GET /api/users?q=…` returns enabled users by default; disabled accounts are returned only
   * with `disabled=true`, so both lists are searched. `q` is a fuzzy filter (name and email), and
   * the exact email comparison after the call is what stops a lookup for `jdoe` adopting `jdoe2`.
   */
  async findUserByLogin(
    target: ProductProvisioningTarget,
    login: string,
  ): Promise<ProductApiResult<FoundProductUser | null>> {
    const email = redashEmail(login, target.publicOrigin);
    const enabled = await this.listUsers(target, email, false);
    if (!enabled.ok) return enabled;
    const foundEnabled = exactUser(enabled.value, email);
    if (foundEnabled !== null) return { ok: true, value: foundEnabled };

    const disabled = await this.listUsers(target, email, true);
    if (!disabled.ok) return disabled;
    return { ok: true, value: exactUser(disabled.value, email) };
  }

  // ---------------------------------------------------------------------------------------------

  private async requestResetLink(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<string>> {
    const result = await this.send<{ reset_link?: unknown }>(
      target,
      'POST',
      `${USERS_PATH}/${encodeURIComponent(userId)}/reset_password`,
      undefined,
      password,
    );
    if (!result.ok) return result;
    const link = result.value?.['reset_link'];
    if (typeof link !== 'string' || link.length === 0) {
      return { ok: false, status: 0, detail: 'the product returned no password reset link' };
    }
    return { ok: true, value: link };
  }

  private async listUsers(
    target: ProductProvisioningTarget,
    email: string,
    disabled: boolean,
  ): Promise<ProductApiResult<Record<string, unknown>[]>> {
    const query = new URLSearchParams({
      q: email,
      page_size: '25',
      disabled: disabled ? 'true' : 'false',
    });
    const result = await this.send<unknown>(
      target,
      'GET',
      `${USERS_PATH}?${query.toString()}`,
      undefined,
      undefined,
    );
    if (!result.ok) return result;
    return { ok: true, value: userRows(result.value) };
  }

  private async send<T>(
    target: ProductProvisioningTarget,
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | undefined,
    password: string | undefined,
  ): Promise<ProductApiResult<T>> {
    if (target.credential.kind !== 'bearer') {
      return {
        ok: false,
        status: 0,
        detail: 'this client takes an API key, and the target carried a login pair',
      };
    }

    const browser = new URL(target.publicOrigin);
    let response: Response;
    try {
      response = await productFetch(`${target.origin}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          // The public name is the one the product was configured with; the alias is not.
          host: browser.host,
          'x-forwarded-proto': browser.protocol.replace(':', ''),
          accept: 'application/json',
          authorization: `Key ${target.credential.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        detail: `the product could not be reached: ${messageOf(error)}`,
      };
    }

    const raw = await response.text().catch(() => '');
    if (response.status >= 400) {
      return {
        ok: false,
        status: response.status,
        detail: errorDetail(response.status, raw, password),
      };
    }
    if (raw.trim().length === 0) return { ok: true, value: null as T };

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    return { ok: true, value: parsed as T };
  }
}

/**
 * Read the link page's hidden token and submit the new password through Redash's own invite/reset
 * form. Both forms are unauthenticated and use the same `csrf_token` + `password` shape.
 */
async function completePasswordLink(
  target: ProductProvisioningTarget,
  link: string,
  password: string,
  timeoutMs: number,
): Promise<ProductApiResult<null>> {
  const jar = newJar();
  const url = absolute(link, target.origin);
  const browser = new URL(target.publicOrigin);

  let page: Response;
  try {
    page = await productFetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        host: browser.host,
        'x-forwarded-proto': browser.protocol.replace(':', ''),
        accept: 'text/html',
        ...(jar.values.size === 0 ? {} : { cookie: cookieHeader(jar.values) }),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      detail: `the password link could not be read: ${redactValue(messageOf(error), password)}`,
    };
  }
  absorbCookies(page, jar);

  if (page.status !== 200) {
    return {
      ok: false,
      status: page.status,
      detail: `the password link answered ${page.status}`,
    };
  }
  const html = await text(page);
  const token = redashCsrfToken(html);
  if (token === null) {
    return { ok: false, status: 0, detail: 'the password page carries no CSRF token' };
  }

  let submitted: Response;
  try {
    submitted = await productFetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        host: browser.host,
        'x-forwarded-proto': browser.protocol.replace(':', ''),
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded',
        origin: target.publicOrigin,
        referer: url,
        ...(jar.values.size === 0 ? {} : { cookie: cookieHeader(jar.values) }),
      },
      body: new URLSearchParams({ csrf_token: token, password }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      detail: `the password form could not be submitted: ${redactValue(messageOf(error), password)}`,
    };
  }
  absorbCookies(submitted, jar);

  if (submitted.status >= 300 && submitted.status < 400) {
    if (submitted.headers.get('location') === null) {
      return {
        ok: false,
        status: submitted.status,
        detail: 'the product redirected without confirming the password',
      };
    }
    return { ok: true, value: null };
  }
  if (submitted.status === 429 || submitted.status >= 500) {
    return {
      ok: false,
      status: submitted.status,
      detail: `the product answered ${submitted.status}`,
    };
  }
  return {
    ok: false,
    status: submitted.status === 200 ? 422 : submitted.status,
    detail: 'the product did not accept the password',
  };
}

function userRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  const results = recordOf(value)?.['results'];
  return Array.isArray(results) ? results.filter(isRecord) : [];
}

function exactUser(
  rows: readonly Record<string, unknown>[],
  email: string,
): FoundProductUser | null {
  for (const row of rows) {
    if (typeof row['email'] !== 'string') continue;
    if (row['email'].toLowerCase() !== email) continue;
    const id = idOf(row);
    if (id === null) continue;
    return { id, admin: isAdminRow(row) };
  }
  return null;
}

/**
 * The user list serializes `groups` as `{id, name}` objects. A response without readable group
 * names is treated as privileged so a changed shape can never lead to re-passwording an
 * administrator; the mapping's collision guard then still refuses adoption.
 */
function isAdminRow(row: Record<string, unknown>): boolean {
  const groups = row['groups'];
  if (!Array.isArray(groups)) return true;
  let readable = true;
  let admin = false;
  for (const group of groups) {
    const name = recordOf(group)?.['name'];
    if (typeof name !== 'string') {
      readable = false;
      continue;
    }
    if (name.toLowerCase() === 'admin') admin = true;
  }
  return admin || !readable;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return recordOf(value) !== null;
}

function idOf(body: Record<string, unknown> | null | undefined): string | null {
  const id = body?.['id'];
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) return String(id);
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

/**
 * Redash answers errors as `{message}`, and some versions return `{errors}` like Metabase. Only
 * the short message is kept, with the submitted password redacted before the length cut.
 */
function errorDetail(status: number, raw: string, password: string | undefined): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const body = recordOf(parsed);
  const direct = body?.['message'];
  let message = typeof direct === 'string' && direct.length > 0 ? direct : '';
  if (message.length === 0) {
    const errors = body?.['errors'];
    if (typeof errors === 'object' && errors !== null && !Array.isArray(errors)) {
      const first = Object.values(errors as Record<string, unknown>).find(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
      if (first !== undefined) message = first;
    }
  }
  if (message.length === 0) return `answered ${status}`;
  const redacted = password === undefined ? message : redactValue(message, password);
  return `answered ${status}: ${redacted.slice(0, 240)}`;
}
