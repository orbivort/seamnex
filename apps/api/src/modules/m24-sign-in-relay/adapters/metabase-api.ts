import { Inject, Injectable } from '@nestjs/common';
import { redactValue } from '../../../common/logging/masking';
import { APP_CONFIG } from '../../../config/config.module';
import type { AppConfig } from '../../../config/config';
import { productFetch } from '../product-http';
import { metabaseEmail } from './metabase-login';
import { bootstrapMetabaseAdmin } from './metabase-bootstrap';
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
 * ADR-BE-22 §Credentials — D11-01 Metabase 0.57.3 provisioning, over its own admin API.
 *
 * The credential is an Administrators-group **API key**, sent as `x-api-key`. That is the same shape
 * OpenProject uses (a bearer token the operator stores once) and it fits the existing
 * `PUT /instances/:id/admin-credential` surface without teaching the relay a second secret shape.
 * Unlike OpenProject, the key does not have to be pasted by a person: Metabase's first run has no
 * administrator at all, so the platform creates one through its own `/setup` and mints the key
 * (`adminOnboarding`, §Onboarding). A key an operator stores still wins and is never replaced.
 *
 * Two facts differ from every existing client and are the reason this file is not a copy:
 *
 *   1. **The login is the email.** Metabase matches `:%lower.email` when it signs in, so the account
 *      this client creates must also be the account `metabase-login.ts` signs in as. Both use
 *      `metabaseEmail()`; the platform login is not itself a Metabase username.
 *   2. **Create does not accept a password through this endpoint.** The v0.57.3 `POST /api/user`
 *      schema creates and invites the user; the generated password is a UUID nobody reads. The
 *      password is set in a second call (`PUT /api/user/:id/password`), which is also the rotation
 *      call. Creating without that second step would store a credential the product never accepted.
 *
 * An invitation event still fires on create. With SMTP disabled it is a no-op; with SMTP enabled it
 * may be delivered to the product-local address, which names a mailbox nobody reads. That is a
 * side effect of the product's own create path, not a credential the platform can suppress.
 */

const USERS_PATH = '/api/user';

@Injectable()
export class MetabaseApiClient implements ProductProvisioningAdapter {
  readonly name = 'metabase';
  /** An Administrators-group API key; the OSS edition's only machine credential. */
  readonly credentialKind = 'bearer' as const;

  /**
   * ADR-BE-22 §Onboarding — a Metabase deployment has no administrator until its `/setup` runs, and
   * the image accepts no environment variable for one. The platform therefore creates the account
   * with a generated password it stores under `MB_ADMIN_PASSWORD`, then mints the API key through
   * that session. The password is the break-glass credential and the way back in if the key is lost.
   */
  readonly adminOnboarding = {
    passwordSecretName: 'MB_ADMIN_PASSWORD',
    bootstrap: (
      input: AdminOnboardingInput,
      options: { timeoutMs: number },
    ): Promise<AdminOnboardingResult> => bootstrapMetabaseAdmin(input, options),
  };

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /**
   * `POST /api/user`, then `PUT /api/user/:id/password`.
   *
   * The second call is part of the create, not an optional follow-up: if it fails, the account
   * exists with a password the platform does not know and the mapping must not be marked active.
   * The error names the created id so an operator can remove it; the service still treats the pass
   * as failed and never adopts an account it cannot prove it owns.
   */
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
    const email = user.email ?? metabaseEmail(user.login, target.publicOrigin);
    const created = await this.send<{ id?: unknown }>(target, 'POST', USERS_PATH, {
      first_name: user.firstName,
      last_name: user.lastName,
      email,
    });
    if (!created.ok) return created;

    const id = idOf(created.value);
    if (id === null) {
      return { ok: false, status: 0, detail: 'the product created no user record' };
    }

    const password = await this.send<unknown>(
      target,
      'PUT',
      `${USERS_PATH}/${encodeURIComponent(id)}/password`,
      { password: user.password },
    );
    if (!password.ok) {
      return {
        ok: false,
        status: password.status,
        detail: `the product created user ${id} but did not accept its password: ${password.detail}`,
      };
    }
    return { ok: true, value: { id, login: user.login } };
  }

  /** `PUT /api/user/:id/password` — an administrator key may omit `old_password`. */
  async resetPassword(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<null>> {
    const result = await this.send<unknown>(
      target,
      'PUT',
      `${USERS_PATH}/${encodeURIComponent(userId)}/password`,
      { password },
    );
    return result.ok ? { ok: true, value: null } : result;
  }

  /**
   * `DELETE /api/user/:id` deactivates rather than deletes, which is the right shape for offboarding:
   * the product keeps the person's history and the account stops accepting the credential.
   */
  async disableUser(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<null>> {
    const result = await this.send<unknown>(
      target,
      'DELETE',
      `${USERS_PATH}/${encodeURIComponent(userId)}`,
      undefined,
    );
    return result.ok ? { ok: true, value: null } : result;
  }

  /**
   * `GET /api/user?query=…&status=all`, then an exact email comparison.
   *
   * `query` is a fuzzy filter (first name, last name, email); adopting its first row would let a
   * lookup for `jdoe` adopt `jdoe2`. The exact comparison after the call is the collision guard the
   * relay relies on, and `status=all` is what lets a deactivated account be found so it is not
   * mistaken for a free address.
   */
  async findUserByLogin(
    target: ProductProvisioningTarget,
    login: string,
  ): Promise<ProductApiResult<FoundProductUser | null>> {
    const email = metabaseEmail(login, target.publicOrigin);
    const query = new URLSearchParams({ query: email, status: 'all', limit: '50' });
    const found = await this.send<unknown>(
      target,
      'GET',
      `${USERS_PATH}/?${query.toString()}`,
      undefined,
    );
    if (!found.ok) return found;

    const rows = userRows(found.value);
    const row = rows.find(
      (candidate) =>
        typeof candidate['email'] === 'string' && candidate['email'].toLowerCase() === email,
    );
    if (row === undefined) return { ok: true, value: null };
    const id = idOf(row);
    if (id === null) return { ok: true, value: null };
    return { ok: true, value: { id, admin: row['is_superuser'] === true } };
  }

  // ---------------------------------------------------------------------------------------------

  private async send<T>(
    target: ProductProvisioningTarget,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: Record<string, unknown> | undefined,
  ): Promise<ProductApiResult<T>> {
    if (target.credential.kind !== 'bearer') {
      return {
        ok: false,
        status: 0,
        detail: 'this client takes an API key, and the target carried a login pair',
      };
    }

    let response: Response;
    try {
      response = await productFetch(`${target.origin}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          // The public name is the one the product was configured with; the alias is not.
          host: new URL(target.publicOrigin).host,
          'x-forwarded-proto': new URL(target.publicOrigin).protocol.replace(':', ''),
          accept: 'application/json',
          'x-api-key': target.credential.token,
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

    if (response.status >= 400) {
      return {
        ok: false,
        status: response.status,
        detail: await errorOf(response, passwordOf(body)),
      };
    }
    if (response.status === 204) return { ok: true, value: null as T };

    const parsed = await json(response);
    if (parsed === null) return { ok: true, value: null as T };
    return { ok: true, value: parsed as T };
  }
}

/** A user id from either a numeric Metabase id or a stringified one. */
function idOf(body: Record<string, unknown> | null | undefined): string | null {
  const id = body?.['id'];
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) return String(id);
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

/**
 * `GET /api/user/` answers `{data, total, limit, offset}`; a bare array is tolerated so a deployment
 * that still serves the older shape is not a provisioning outage.
 */
function userRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (typeof value !== 'object' || value === null) return [];
  const data = (value as Record<string, unknown>)['data'];
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

async function json(response: Response): Promise<Record<string, unknown> | null> {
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

/**
 * A short refusal, with the submitted password removed before it can reach a log or an audit row.
 *
 * Metabase answers `{message, errors}`; `errors` is a map of field names to messages. The password is
 * never expected in the answer, but the value in hand is scrubbed anyway — the same rule every
 * provisioning client follows (ADR-BE-22 §Credentials, “exposure”).
 */
async function errorOf(response: Response, password: string | undefined): Promise<string> {
  const body = await json(response);
  const message = messageOfBody(body);
  return `answered ${response.status}${message.length === 0 ? '' : `: ${redactValue(message, password)}`}`;
}

function messageOfBody(body: Record<string, unknown> | null): string {
  const direct = body?.['message'];
  if (typeof direct === 'string' && direct.length > 0) return direct.slice(0, 240);
  const errors = body?.['errors'];
  if (typeof errors === 'object' && errors !== null) {
    const first = Object.values(errors as Record<string, unknown>).find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (first !== undefined) return first.slice(0, 240);
  }
  return '';
}

function passwordOf(body: Record<string, unknown> | undefined): string | undefined {
  const password = body?.['password'];
  return typeof password === 'string' && password.length > 0 ? password : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
