import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../../config/config.module';
import type { AppConfig } from '../../../config/config';
import { productFetch } from '../product-http';
import { cookieHeader, jarFromCookies, messageOf, pathOf } from './shared';
import { krayinEmail, krayinLogin } from './krayin-login';
import type {
  CreatedProductUser,
  FoundProductUser,
  ProductApiResult,
  ProductProvisioningAdapter,
  ProductProvisioningTarget,
} from '../provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D01-02 Krayin CRM 2.2.0 provisioning through its admin surface.
 *
 * Krayin's open-source core publishes no supported inbound REST API (the catalogue note records
 * that explicitly). What it does expose is the same Laravel admin endpoints its own Vue console
 * calls, authenticated by the seeded administrator's session and a CSRF token. This client drives
 * those endpoints the way the console does rather than reaching into the bundled MySQL database:
 *
 *   1. Sign the administrator in through `krayinLogin` (the same adapter the relay uses for people)
 *      and cache the session cookies plus one rendered `_token` for the length of a sweep.
 *   2. Manage roles through `/admin/settings/roles/*` and users through `/admin/settings/users/*`,
 *      parsing the forms and JSON the product already returns.
 *   3. Create a non-administrator `Relay` role whose only permission is `dashboard` — Krayin logs
 *      out a custom role with an empty permission list, so dashboard is the least privilege that
 *      can hold a session.
 *   4. Preserve the account's name, address, role and view permission on rotation and locking.
 *      Disabling sets `status = 0` through the update endpoint, which keeps the row and its history
 *      while both the login controller and the auth middleware refuse the account.
 *
 * The login is the derived email address `krayinEmail(...)`, matching `krayin-login.ts`; a mapping's
 * stored `login` remains the platform's username so the relay's collision and audit checks read the
 * same value across products.
 */

const LOGIN_PATH = '/admin/login';
const ROLES_PATH = '/admin/settings/roles';
const USERS_PATH = '/admin/settings/users';

const RELAY_ROLE_NAME = 'Relay';
const RELAY_ROLE_DESCRIPTION = 'Relay-managed sign-in accounts';
const RELAY_ROLE_PERMISSIONS = ['dashboard'] as const;

/** How long the administrator session and role lookup are trusted before asking again. */
const SESSION_TTL_MS = 10 * 60 * 1_000;
const ROLE_TTL_MS = 10 * 60 * 1_000;

type AdminSession = {
  readonly cookie: string;
  readonly token: string;
  readonly expiresAt: number;
};

type RoleRef = { readonly id: string; readonly admin: boolean };

type EditableUser = {
  readonly name: string;
  readonly email: string;
  readonly roleId: string;
  readonly status: string;
  readonly viewPermission: string;
  /** Read from the account's role so a collision with an administrator is never adopted. */
  readonly admin: boolean;
};

type RawResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly location: string | null;
      readonly text: string;
    }
  | { readonly ok: false; readonly status: number; readonly detail: string };

type FormFields = Readonly<Record<string, string | readonly string[]>>;

@Injectable()
export class KrayinApiClient implements ProductProvisioningAdapter {
  readonly name = 'krayin';
  readonly credentialKind = 'password' as const;
  readonly passwordVariables = {
    username: 'KRAYIN_ADMIN_EMAIL',
    password: 'KRAYIN_ADMIN_PASSWORD',
  };

  private readonly logger = new Logger('m24-krayin-api');
  /** Keyed by internal origin: one instance's administrator session never answers for another. */
  private readonly sessions = new Map<string, AdminSession>();
  /** The Relay role per origin; validated once so an administrator role is never assigned. */
  private readonly roles = new Map<string, { readonly id: string; readonly expiresAt: number }>();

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
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const role = await this.role(target);
    if (!role.ok) return role;

    const email = krayinEmail(user.login, target.publicOrigin);
    const name = `${user.firstName} ${user.lastName}`.trim() || email;
    const created = await this.send<{ data?: { id?: unknown } }>(
      target,
      'POST',
      `${USERS_PATH}/create`,
      {
        name,
        email,
        password: user.password,
        confirm_password: user.password,
        role_id: role.value.id,
        status: '1',
        view_permission: 'individual',
      },
    );
    if (!created.ok) return created;

    const id = idOf(created.value?.data?.id);
    if (id === null) {
      return { ok: false, status: 0, detail: 'the product created no user record' };
    }
    return { ok: true, value: { id, login: user.login } };
  }

  async resetPassword(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<null>> {
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const current = await this.user(target, userId);
    if (!current.ok) return current;
    const updated = await this.send<unknown>(
      target,
      'PUT',
      `${USERS_PATH}/edit/${encodeURIComponent(userId)}`,
      {
        name: current.value.name,
        email: current.value.email,
        password,
        confirm_password: password,
        role_id: current.value.roleId,
        status: current.value.status,
        view_permission: current.value.viewPermission,
      },
    );
    return updated.ok ? { ok: true, value: null } : updated;
  }

  async disableUser(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<null>> {
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const current = await this.user(target, userId);
    if (!current.ok) return current;
    const updated = await this.send<unknown>(
      target,
      'PUT',
      `${USERS_PATH}/edit/${encodeURIComponent(userId)}`,
      {
        name: current.value.name,
        email: current.value.email,
        role_id: current.value.roleId,
        status: '0',
        view_permission: current.value.viewPermission,
      },
    );
    return updated.ok ? { ok: true, value: null } : updated;
  }

  async findUserByLogin(
    target: ProductProvisioningTarget,
    login: string,
  ): Promise<ProductApiResult<FoundProductUser | null>> {
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const email = krayinEmail(login, target.publicOrigin);
    const query = new URLSearchParams({
      'filters[email]': email,
      'pagination[per_page]': '100',
    });
    const listed = await this.send<{ records?: { id?: unknown; email?: unknown }[] }>(
      target,
      'GET',
      `${USERS_PATH}?${query.toString()}`,
      undefined,
    );
    if (!listed.ok) return listed;

    const row = (listed.value?.records ?? []).find(
      (candidate) =>
        typeof candidate.email === 'string' &&
        candidate.email.toLowerCase() === email.toLowerCase(),
    );
    const id = row === undefined ? null : idOf(row.id);
    if (id === null) return { ok: true, value: null };

    const described = await this.user(target, id);
    if (!described.ok) return described;

    /*
     * `admin` has to be read from the account, not assumed from the role's name: the collision
     * guard refuses to re-password an account with administrator rights, and Krayin's seeded role
     * is the only one with `permission_type === 'all'`.
     */
    return { ok: true, value: { id, admin: described.value.admin } };
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * The non-administrator role provisioned accounts receive, created on first use.
   *
   * A custom role with no permissions is logged out by Krayin's `Bouncer` middleware, so `dashboard`
   * is the single permission that makes the account able to hold a session and nothing more. A
   * role under the same name that is an administrator is refused rather than assigned.
   */
  private async role(target: ProductProvisioningTarget): Promise<ProductApiResult<RoleRef>> {
    const cached = this.roles.get(target.origin);
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return { ok: true, value: { id: cached.id, admin: false } };
    }

    const listed = await this.findRole(target);
    if (!listed.ok) return listed;

    let role = listed.value;
    if (role === null) {
      const created = await this.send<unknown>(target, 'POST', `${ROLES_PATH}/create`, {
        name: RELAY_ROLE_NAME,
        description: RELAY_ROLE_DESCRIPTION,
        permission_type: 'custom',
        'permissions[]': RELAY_ROLE_PERMISSIONS,
      });
      if (!created.ok) return created;

      // Two passes can race to create the role; read again rather than calling the pass failed.
      const retry = await this.findRole(target);
      if (!retry.ok) return retry;
      role = retry.value;
    }

    if (role === null) {
      return {
        ok: false,
        status: 0,
        detail: `the product did not expose a ${RELAY_ROLE_NAME} role`,
      };
    }
    if (role.admin) {
      return {
        ok: false,
        status: 0,
        detail: `the product's ${RELAY_ROLE_NAME} role is an administrator; the relay will not assign it`,
      };
    }

    this.roles.set(target.origin, { id: role.id, expiresAt: Date.now() + ROLE_TTL_MS });
    return { ok: true, value: role };
  }

  private async findRole(
    target: ProductProvisioningTarget,
  ): Promise<ProductApiResult<RoleRef | null>> {
    const query = new URLSearchParams({
      'filters[name]': RELAY_ROLE_NAME,
      'pagination[per_page]': '100',
    });
    const listed = await this.send<{
      records?: { id?: unknown; name?: unknown; permission_type?: unknown }[];
    }>(target, 'GET', `${ROLES_PATH}?${query.toString()}`, undefined);
    if (!listed.ok) return listed;

    const matches = (listed.value?.records ?? []).filter(
      (row) =>
        typeof row.name === 'string' && row.name.toLowerCase() === RELAY_ROLE_NAME.toLowerCase(),
    );
    if (matches.length === 0) return { ok: true, value: null };

    const admin = matches.some((row) => row.permission_type === 'all');
    const id = idOf(matches[0]?.id);
    if (id === null) {
      return { ok: false, status: 0, detail: 'the product exposed the Relay role without an id' };
    }
    return { ok: true, value: { id, admin } };
  }

  /**
   * The fields the update endpoint insists on. A partial update is not accepted by the controller,
   * so reading the record first is what makes rotation and disabling possible at all.
   */
  private async user(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<EditableUser>> {
    const detail = await this.editPayload(target, userId);
    if (!detail.ok) return detail;
    const data = detail.value.data;
    if (!isRecord(data)) {
      return { ok: false, status: 0, detail: 'the product described no user record' };
    }
    const name = data.name;
    const email = data.email;
    const roleId = idOf(data.role_id ?? (isRecord(data.role) ? data.role.id : null));
    const viewPermission = data.view_permission;
    const permissionType = isRecord(data.role) ? data.role.permission_type : null;
    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      roleId === null ||
      typeof viewPermission !== 'string'
    ) {
      return {
        ok: false,
        status: 0,
        detail: 'the product described the account without the fields an update requires',
      };
    }
    if (typeof permissionType !== 'string') {
      return {
        ok: false,
        status: 0,
        detail: 'the product described the account without its role',
      };
    }
    const status = data.status === true || data.status === 1 || data.status === '1' ? '1' : '0';
    return {
      ok: true,
      value: {
        name,
        email,
        roleId,
        status,
        viewPermission,
        admin: permissionType === 'all',
      },
    };
  }

  private async editPayload(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<{ data?: Record<string, unknown> }>> {
    return this.send<{ data?: Record<string, unknown> }>(
      target,
      'GET',
      `${USERS_PATH}/edit/${encodeURIComponent(userId)}`,
      undefined,
    );
  }

  /** One form request with the administrator session, re-established once if the product drops it. */
  private async send<T>(
    target: ProductProvisioningTarget,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    fields: FormFields | undefined,
  ): Promise<ProductApiResult<T>> {
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const first = await this.request(target, method, path, fields);
    if (!first.ok) return first;

    // A session that expired between passes is a cache miss, not a product failure. The request
    // was refused before any controller ran (login redirect or CSRF 419), so one retry is safe.
    if (isAuthFailure(first, target.publicOrigin)) {
      this.sessions.delete(target.origin);
      const retry = await this.request(target, method, path, fields);
      if (!retry.ok) return retry;
      return this.interpret<T>(retry, target.publicOrigin, method);
    }
    return this.interpret<T>(first, target.publicOrigin, method);
  }

  private interpret<T>(
    raw: { readonly status: number; readonly location: string | null; readonly text: string },
    publicOrigin: string,
    method: 'GET' | 'POST' | 'PUT',
  ): ProductApiResult<T> {
    if (isLoginRedirect(raw, publicOrigin)) {
      return {
        ok: false,
        status: raw.status,
        detail: 'the administrator session was redirected to the login page',
      };
    }
    if (raw.status >= 400) {
      return { ok: false, status: raw.status, detail: errorDetail(raw.status, raw.text) };
    }
    /*
     * A Laravel redirect (`roles/create`, `users/create`) carries an HTML body even when success
     * is the redirect itself. A redirect on a write is the controller accepting the form; a
     * redirect on a read is not an answer, so the two are kept apart instead of parsing HTML.
     */
    if (raw.status >= 300 && raw.status < 400) {
      if (method === 'GET') {
        return {
          ok: false,
          status: raw.status,
          detail: 'the product redirected instead of answering',
        };
      }
      return { ok: true, value: undefined as T };
    }
    if (raw.text.trim().length === 0) return { ok: true, value: undefined as T };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.text);
    } catch {
      return { ok: false, status: raw.status, detail: 'the product answered non-JSON' };
    }
    return { ok: true, value: parsed as T };
  }

  private async request(
    target: ProductProvisioningTarget,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    fields: FormFields | undefined,
  ): Promise<RawResult> {
    let session: AdminSession;
    try {
      session = await this.session(target);
    } catch (error) {
      return {
        ok: false,
        status: 0,
        detail: `the administrator could not sign in: ${messageOf(error)}`,
      };
    }

    const body = fields === undefined ? undefined : formBody(session.token, fields);
    let response: Response;
    try {
      response = await productFetch(`${target.origin}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          host: new URL(target.publicOrigin).host,
          'x-forwarded-proto': new URL(target.publicOrigin).protocol.replace(':', ''),
          'x-requested-with': 'XMLHttpRequest',
          accept: 'application/json',
          cookie: session.cookie,
          ...(body === undefined
            ? {}
            : {
                'content-type': 'application/x-www-form-urlencoded',
                origin: target.publicOrigin,
                referer: `${target.publicOrigin}${path}`,
              }),
        },
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        detail: `the product could not be reached: ${messageOf(error)}`,
      };
    }

    const location = response.headers.get('location');
    const text = await response.text().catch(() => '');
    return { ok: true, status: response.status, location, text };
  }

  /**
   * Sign the administrator in through the product's own form and read a CSRF token from a rendered
   * admin page. The session is held in this process only and never written to storage.
   */
  private async session(target: ProductProvisioningTarget): Promise<AdminSession> {
    const cached = this.sessions.get(target.origin);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached;
    if (target.credential.kind !== 'password') throw new Error('no administrator login pair');
    this.sessions.delete(target.origin);

    const result = await krayinLogin.signIn(
      {
        origin: target.origin,
        publicOrigin: target.publicOrigin,
        username: target.credential.username,
        credential: target.credential.password,
      },
      { timeoutMs: this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS },
    );
    if (!result.ok) {
      this.logger.warn(`the Krayin administrator sign-in failed: ${result.reason}`);
      throw new Error(result.reason);
    }
    const cookie = cookieHeader(jarFromCookies(result.cookies).values);
    if (cookie.length === 0) throw new Error('session_unconfirmed');

    const token = await this.csrfToken(target, cookie);
    const session: AdminSession = {
      cookie,
      token,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    this.sessions.set(target.origin, session);
    return session;
  }

  private async csrfToken(target: ProductProvisioningTarget, cookie: string): Promise<string> {
    let response: Response;
    try {
      response = await productFetch(`${target.origin}${ROLES_PATH}/create`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          host: new URL(target.publicOrigin).host,
          'x-forwarded-proto': new URL(target.publicOrigin).protocol.replace(':', ''),
          accept: 'text/html',
          cookie,
        },
        signal: AbortSignal.timeout(this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`the admin page could not be read: ${messageOf(error)}`, { cause: error });
    }
    if (response.status !== 200) {
      throw new Error(`the admin page answered ${response.status}`);
    }
    const token = csrfToken(await response.text().catch(() => ''));
    if (token === null) throw new Error('the admin page carried no CSRF token');
    return token;
  }
}

function wrongCredential(target: ProductProvisioningTarget): string | null {
  return target.credential.kind === 'password'
    ? null
    : 'this client takes an administrator login pair, and the target carried a token';
}

function formBody(token: string, fields: FormFields): URLSearchParams {
  const body = new URLSearchParams();
  body.set('_token', token);
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') body.set(key, value);
    else for (const item of value) body.append(key, item);
  }
  return body;
}

function isAuthFailure(
  raw: { readonly status: number; readonly location: string | null },
  publicOrigin: string,
): boolean {
  if (raw.status === 419 || raw.status === 401) return true;
  return isLoginRedirect(raw, publicOrigin);
}

function isLoginRedirect(
  raw: { readonly status: number; readonly location: string | null },
  publicOrigin: string,
): boolean {
  if (raw.status < 300 || raw.status >= 400 || raw.location === null) return false;
  return pathOf(raw.location, publicOrigin).startsWith(LOGIN_PATH);
}

function csrfToken(html: string): string | null {
  const byName = /<input[^>]*name=["']_token["'][^>]*value=["']([^"']+)["'][^>]*>/i.exec(html)?.[1];
  if (byName !== undefined && byName.length > 0) return byName;
  const byValue = /<input[^>]*value=["']([^"']+)["'][^>]*name=["']_token["'][^>]*>/i.exec(
    html,
  )?.[1];
  return byValue !== undefined && byValue.length > 0 ? byValue : null;
}

function idOf(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorDetail(status: number, body: string): string {
  if (body.trim().length === 0) return `answered ${status}`;
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed)) {
      if (typeof parsed.message === 'string' && parsed.message.length > 0) {
        return `answered ${status}: ${parsed.message}`;
      }
      if (isRecord(parsed.errors)) {
        for (const messages of Object.values(parsed.errors)) {
          if (Array.isArray(messages) && typeof messages[0] === 'string') {
            return `answered ${status}: ${messages[0]}`;
          }
        }
      }
    }
  } catch {
    // Non-JSON error page: the status is the actionable part.
  }
  return `answered ${status}`;
}
