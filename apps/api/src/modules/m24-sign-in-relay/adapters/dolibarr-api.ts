import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../../config/config.module';
import type { AppConfig } from '../../../config/config';
import { redactValue } from '../../../common/logging/masking';
import { productFetch } from '../product-http';
import { cookieHeader, jarFromCookies, messageOf, pathOf } from './shared';
import { dolibarrEmail, dolibarrLogin, dolibarrUsername, tokenFrom } from './dolibarr-login';
import type {
  CreatedProductUser,
  FoundProductUser,
  ProductApiResult,
  ProductProvisioningAdapter,
  ProductProvisioningTarget,
} from '../provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D06-02 Dolibarr 24.0.4 provisioning through its own user card.
 *
 * Dolibarr 24.0.4 publishes a REST API (`/api/index.php`), but its users endpoint does not expose
 * a supported way to set a password — the admin user card does. The platform therefore drives the
 * same admin screens its own console uses, authenticated by the seeded administrator's session
 * (`DOLI_ADMIN_LOGIN` / `DOLI_ADMIN_PASSWORD`):
 *
 *   1. Sign the administrator in through `dolibarrLogin` (the same driver the relay uses for
 *      people), keep the `DOLSESSID_*` cookie and read one rendered `token` per session.
 *   2. Create a non-administrative account through `POST /user/card.php` (`action=add`,
 *      `entity=1`); success answers `302 /user/card.php?id=<id>`. Dolibarr refuses duplicate login
 *      or email with a `jnotify(..., "error")` message containing `already exists`, mapped to `409`.
 *   3. Rotate by reading the edit card, then posting the full update form with the new password
 *      (`action=update`). `User::setPassword` moves `flagdelsessionsbefore`, which invalidates the
 *      account's old sessions. The form's current password is never parsed, logged or returned.
 *   4. Disable with `action=confirm_disable&confirm=yes`, which sets `statut = 0` and stops both
 *      new sign-ins and existing sessions while keeping the row's history.
 *
 * Dolibarr refuses `@` in `llx_user.login` and authenticates an `@`-shaped identifier against
 * `email` instead. A platform login is stored through `dolibarrUsername()` (unchanged when already
 * safe, otherwise a deterministic digest-suffixed local login) and its address lives in `email`,
 * so the relay's sign-in submits the mapping login and Dolibarr resolves the same account.
 */

const INDEX_PATH = '/index.php';
const CARD_PATH = '/user/card.php';
const LIST_PATH = '/user/list.php';
const SESSION_TTL_MS = 10 * 60 * 1_000;

type AdminSession = {
  readonly cookie: string;
  readonly token: string;
  readonly expiresAt: number;
};

type RawResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly location: string | null;
      readonly text: string;
    }
  | { readonly ok: false; readonly status: number; readonly detail: string };

type FormFields = Readonly<Record<string, string>>;

type EditableUser = {
  readonly lastname: string;
  readonly firstname: string;
  readonly login: string;
  readonly email: string;
  readonly entity: string;
  readonly admin: boolean;
};

@Injectable()
export class DolibarrApiClient implements ProductProvisioningAdapter {
  readonly name = 'dolibarr';
  readonly credentialKind = 'password' as const;
  readonly passwordVariables = {
    username: 'DOLI_ADMIN_LOGIN',
    password: 'DOLI_ADMIN_PASSWORD',
  };

  private readonly logger = new Logger('m24-dolibarr-api');
  /** Keyed by internal origin: one instance's administrator session never answers for another. */
  private readonly sessions = new Map<string, AdminSession>();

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
    const productLogin = dolibarrUsername(user.login);
    /*
     * Dolibarr authenticates an address-shaped identifier against the email column, so an
     * address login has to keep the address verbatim in `email` and use the safe derived login in
     * `login`. A plain login is stored as-is and its derived address is only contact metadata.
     */
    const email = user.login.includes('@')
      ? dolibarrEmail(user.login, target.publicOrigin)
      : (user.email?.trim() ?? '') || dolibarrEmail(user.login, target.publicOrigin);

    const raw = await this.request(target, 'POST', CARD_PATH, {
      action: 'add',
      entity: '1',
      lastname: user.lastName,
      firstname: user.firstName,
      login: productLogin,
      email,
      password: user.password,
      admin: '0',
    });
    if (!raw.ok) return raw;

    if (raw.status >= 300 && raw.status < 400) {
      const id = userIdFromLocation(raw.location, target.publicOrigin);
      if (id === null) {
        return {
          ok: false,
          status: raw.status,
          detail: 'the product created no user record',
        };
      }
      return { ok: true, value: { id, login: user.login } };
    }
    if (raw.status >= 400) {
      return { ok: false, status: raw.status, detail: `answered ${raw.status}` };
    }
    if (raw.status !== 200) {
      return { ok: false, status: raw.status, detail: `the product answered ${raw.status}` };
    }

    const error = jnotifyError(raw.text, user.password);
    if (error !== null && /already exists/i.test(error)) {
      return {
        ok: false,
        status: 409,
        detail: 'the product already has an account with this login or email',
      };
    }
    return {
      ok: false,
      status: 422,
      detail:
        error === null
          ? 'the product refused to create the account'
          : `the product refused to create the account: ${error}`,
    };
  }

  async resetPassword(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<null>> {
    const current = await this.readEdit(target, userId);
    if (!current.ok) return current;
    if (current.value.admin) {
      return {
        ok: false,
        status: 0,
        detail: 'the product account has administrator rights and is not re-passworded',
      };
    }

    const raw = await this.request(target, 'POST', cardPath(userId), {
      action: 'update',
      entity: current.value.entity,
      lastname: current.value.lastname,
      firstname: current.value.firstname,
      login: current.value.login,
      email: current.value.email,
      password,
      admin: '0',
    });
    if (!raw.ok) return raw;

    if (raw.status >= 300 && raw.status < 400) {
      if (userIdFromLocation(raw.location, target.publicOrigin) === userId) {
        return { ok: true, value: null };
      }
      return {
        ok: false,
        status: raw.status,
        detail: 'the product redirected without confirming the update',
      };
    }
    if (raw.status !== 200) {
      return { ok: false, status: raw.status, detail: `answered ${raw.status}` };
    }

    const error = jnotifyError(raw.text, password);
    if (error !== null) {
      return {
        ok: false,
        status: 422,
        detail: `the product refused the update: ${error}`,
      };
    }
    if (hasUpdateForm(raw.text)) {
      return {
        ok: false,
        status: 422,
        detail: 'the product did not confirm the update',
      };
    }
    if (!isSignedInPage(raw.text)) {
      return {
        ok: false,
        status: 0,
        detail: 'the product answered without its account page',
      };
    }
    return { ok: true, value: null };
  }

  async disableUser(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<null>> {
    const current = await this.readEdit(target, userId);
    if (!current.ok) return current;
    if (current.value.admin) {
      return {
        ok: false,
        status: 0,
        detail: 'the product account has administrator rights and is not disabled',
      };
    }

    const raw = await this.request(target, 'POST', cardPath(userId), {
      action: 'confirm_disable',
      confirm: 'yes',
    });
    if (!raw.ok) return raw;

    if (raw.status >= 300 && raw.status < 400) {
      if (userIdFromLocation(raw.location, target.publicOrigin) === userId) {
        return { ok: true, value: null };
      }
      return {
        ok: false,
        status: raw.status,
        detail: 'the product redirected without confirming the disable',
      };
    }
    if (raw.status >= 400) {
      return { ok: false, status: raw.status, detail: `answered ${raw.status}` };
    }

    const error = jnotifyError(raw.text, '');
    return {
      ok: false,
      status: raw.status,
      detail:
        error === null
          ? 'the product did not disable the account'
          : `the product refused to disable the account: ${error}`,
    };
  }

  async findUserByLogin(
    target: ProductProvisioningTarget,
    login: string,
  ): Promise<ProductApiResult<FoundProductUser | null>> {
    const productLogin = dolibarrUsername(login);
    const query = new URLSearchParams({
      search_login: productLogin,
      search_status: '-1',
    });
    const raw = await this.request(target, 'GET', `${LIST_PATH}?${query.toString()}`);
    if (!raw.ok) return raw;
    if (raw.status >= 400) {
      return { ok: false, status: raw.status, detail: `answered ${raw.status}` };
    }
    if (raw.status !== 200) {
      return {
        ok: false,
        status: raw.status,
        detail: 'the product redirected instead of answering',
      };
    }

    const id = listedUserId(raw.text, productLogin);
    if (id === null) return { ok: true, value: null };

    const described = await this.readEdit(target, id);
    if (!described.ok) return described;
    return { ok: true, value: { id, admin: described.value.admin } };
  }

  // ---------------------------------------------------------------------------------------------

  /** The administrator session, re-established once if the product drops it between passes. */
  private async request(
    target: ProductProvisioningTarget,
    method: 'GET' | 'POST',
    path: string,
    fields?: FormFields,
  ): Promise<RawResult> {
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const first = await this.once(target, method, path, fields);
    if (!first.ok) return first;
    if (!isAuthFailure(first, target.publicOrigin)) return first;

    this.sessions.delete(target.origin);
    const retry = await this.once(target, method, path, fields);
    if (!retry.ok) return retry;
    if (isAuthFailure(retry, target.publicOrigin)) {
      return {
        ok: false,
        status: retry.status,
        detail: 'the administrator session was redirected to the login page',
      };
    }
    return retry;
  }

  private async once(
    target: ProductProvisioningTarget,
    method: 'GET' | 'POST',
    path: string,
    fields?: FormFields,
  ): Promise<RawResult> {
    let session: AdminSession;
    try {
      session = await this.session(target);
    } catch (error) {
      return {
        ok: false,
        status: 0,
        detail: `the administrator could not sign in: ${redactSecret(error, target)}`,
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
          accept: 'text/html',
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
        detail: `the product could not be reached: ${redactSecret(error, target)}`,
      };
    }

    const location = response.headers.get('location');
    const text = await response.text().catch(() => '');
    return { ok: true, status: response.status, location, text };
  }

  /**
   * Sign the administrator in through the product's own form and read a CSRF token from the home
   * page. The session lives in this process only and is never written to storage.
   */
  private async session(target: ProductProvisioningTarget): Promise<AdminSession> {
    const cached = this.sessions.get(target.origin);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached;
    if (target.credential.kind !== 'password') throw new Error('no administrator login pair');
    this.sessions.delete(target.origin);

    const result = await dolibarrLogin.signIn(
      {
        origin: target.origin,
        publicOrigin: target.publicOrigin,
        username: target.credential.username,
        credential: target.credential.password,
      },
      { timeoutMs: this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS },
    );
    if (!result.ok) {
      this.logger.warn(`the Dolibarr administrator sign-in failed: ${result.reason}`);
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
      response = await productFetch(`${target.origin}${INDEX_PATH}`, {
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
    const token = tokenFrom(await response.text().catch(() => ''));
    if (token === null) throw new Error('the admin page carried no CSRF token');
    return token;
  }

  /**
   * The editable fields an update has to send back. Dolibarr's user update accepts a partial POST
   * only by clearing the fields it omits, so reading the card first is what preserves them.
   */
  private async readEdit(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<EditableUser>> {
    const raw = await this.request(
      target,
      'GET',
      `${CARD_PATH}?id=${encodeURIComponent(userId)}&action=edit`,
    );
    if (!raw.ok) return raw;
    if (raw.status >= 400) {
      return { ok: false, status: raw.status, detail: `answered ${raw.status}` };
    }
    if (raw.status !== 200) {
      return {
        ok: false,
        status: raw.status,
        detail: 'the product redirected instead of describing the account',
      };
    }
    if (!hasUpdateForm(raw.text)) {
      return { ok: false, status: 0, detail: 'the product described no editable account' };
    }

    const region = updateFormRegion(raw.text) ?? raw.text;
    const lastname = inputValue(region, 'lastname');
    const firstname = inputValue(region, 'firstname');
    const login = inputValue(region, 'login');
    const email = inputValue(region, 'email');
    const entity = inputValue(region, 'entity') ?? '1';
    const admin = adminFlag(region);
    if (lastname === null || firstname === null || login === null || email === null) {
      return {
        ok: false,
        status: 0,
        detail: 'the product described the account without the fields an update requires',
      };
    }
    if (admin === null) {
      return {
        ok: false,
        status: 0,
        detail: 'the product described the account without an administrator flag',
      };
    }
    return {
      ok: true,
      value: { lastname, firstname, login, email, entity, admin },
    };
  }
}

function wrongCredential(target: ProductProvisioningTarget): string | null {
  return target.credential.kind === 'password'
    ? null
    : 'this client takes an administrator login pair, and the target carried a token';
}

function cardPath(userId: string): string {
  return `${CARD_PATH}?id=${encodeURIComponent(userId)}`;
}

function formBody(token: string, fields: FormFields): URLSearchParams {
  const body = new URLSearchParams();
  body.set('token', token);
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
}

/**
 * A redirect to the login route, an answer that renders the login form, or the product's expired
 * token warning all mean the cached admin session is no longer accepted. Retrying once with a fresh
 * sign-in is safe: each of these refusals happens before the card controller runs.
 */
function isAuthFailure(
  raw: { status: number; location: string | null; text: string },
  publicOrigin: string,
): boolean {
  if (raw.status >= 300 && raw.status < 400 && raw.location !== null) {
    const path = pathOf(raw.location, publicOrigin);
    if (path === INDEX_PATH || path.startsWith(`${INDEX_PATH}?`)) return true;
  }
  if (raw.text.includes('SecurityTokenHasExpired')) return true;
  return hasLoginForm(raw.text);
}

function hasLoginForm(html: string): boolean {
  return (
    /<form[^>]*\bid=["']login["'][^>]*>/i.test(html) &&
    /\bname=["']username["']/i.test(html) &&
    /\bname=["']password["']/i.test(html)
  );
}

function isSignedInPage(html: string): boolean {
  return /<body[^>]*\bid=["']mainbody["']/i.test(html);
}

/** The `id` carried in `/user/card.php?id=<id>`, or `null` when the location is another page. */
function userIdFromLocation(location: string | null, publicOrigin: string): string | null {
  if (location === null) return null;
  const path = pathOf(location, publicOrigin);
  try {
    const url = new URL(path, publicOrigin);
    if (url.pathname !== CARD_PATH) return null;
    const id = url.searchParams.get('id');
    return id !== null && /^\d+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * The matching user row in `/user/list.php?search_login=…`. The search is a substring match in
 * Dolibarr, so the row's own login link text is compared exactly before its id is adopted.
 */
function listedUserId(html: string, productLogin: string): string | null {
  const rowPattern = /<tr[^>]*\bdata-rowid=["'](\d+)["'][^>]*>([\s\S]*?)<\/tr>/gi;
  for (const row of html.matchAll(rowPattern)) {
    const id = row[1];
    if (id === undefined) continue;
    const body = row[2] ?? '';
    const link = new RegExp(
      `<a[^>]*href=["'][^"']*\\/user\\/card\\.php\\?id=${id}(?:[^"']*)["'][^>]*>([\\s\\S]*?)<\\/a>`,
      'i',
    ).exec(body);
    if (link === null) continue;
    const inner = link[1];
    if (inner === undefined) continue;
    const login = inner
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (login === productLogin.toLowerCase()) return id;
  }
  return null;
}

function hasUpdateForm(html: string): boolean {
  return /<form[^>]*\bname=["']updateuser["']/i.test(html);
}

function updateFormRegion(html: string): string | null {
  const match =
    /<form[^>]*\bname=["']updateuser["'][^>]*>([\s\S]*?)<\/form>/i.exec(html)?.[1] ?? null;
  return match === null ? null : match;
}

/**
 * A card form input's rendered value. An input present without a `value` attribute is empty; a
 * missing input is `null`, which lets the caller treat a changed form as a failure.
 */
function inputValue(html: string, name: string): string | null {
  const tag = new RegExp(`<input[^>]*\\bname=["']${name}["'][^>]*>`, 'i').exec(html)?.[0];
  if (tag === undefined) return null;
  const value = /\bvalue=["']([^"']*)["']/i.exec(tag)?.[1];
  return value ?? '';
}

function adminFlag(html: string): boolean | null {
  const input = /<input[^>]*\bname=["']admin["'][^>]*>/i.exec(html)?.[0];
  if (input !== undefined) {
    const value = /\bvalue=["']([^"']*)["']/i.exec(input)?.[1];
    return value === undefined ? null : value.trim() === '1';
  }
  const select =
    /<select[^>]*\bname=["']admin["'][^>]*>([\s\S]*?)<\/select>/i.exec(html)?.[1] ?? null;
  if (select === null) return null;
  for (const option of select.match(/<option[^>]*>/gi) ?? []) {
    if (!/\bselected\b/i.test(option)) continue;
    const value = /\bvalue=["']([^"']*)["']/i.exec(option)?.[1];
    return value === undefined ? null : value.trim() === '1';
  }
  return null;
}

/** Dolibarr reports form failures through `$.jnotify(..., "error")`; keep only that message. */
function jnotifyError(html: string, secret: string): string | null {
  const messages: string[] = [];
  const pattern = /\$\.jnotify\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*["']([^"']+)["']/g;
  for (const match of html.matchAll(pattern)) {
    if (match[2] !== 'error') continue;
    const raw = match[1];
    if (raw === undefined) continue;
    const message = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\s+/g, ' ').trim();
    if (message.length === 0) continue;
    messages.push(redactValue(message, secret).slice(0, 200));
  }
  return messages.length === 0 ? null : messages.join('; ');
}

function redactSecret(error: unknown, target: ProductProvisioningTarget): string {
  const raw = messageOf(error);
  return target.credential.kind === 'password' ? redactValue(raw, target.credential.password) : raw;
}
