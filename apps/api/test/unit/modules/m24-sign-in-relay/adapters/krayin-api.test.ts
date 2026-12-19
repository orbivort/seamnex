import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../../src/config/config';
import { KrayinApiClient } from '../../../../../src/modules/m24-sign-in-relay/adapters/krayin-api';
import type { ProductProvisioningTarget } from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D01-02 Krayin CRM provisioning through its own admin endpoints.
 *
 * Krayin's open-source core publishes no supported inbound REST API, so this client performs the
 * same form/JSON calls its Vue console makes. The shapes below were read from the running 2.2.0
 * instance:
 *
 *   * `/admin/settings/roles/create` is a form route: a `302` with an HTML redirect body on
 *     success, and the role listing is the datagrid JSON `{records: [...]}` with
 *     `permission_type: 'custom' | 'all'`;
 *   * `/admin/settings/users/create` returns `{data: {id, ...}}`;
 *   * `/admin/settings/users/edit/{id}` returns `{data: {name, email, role_id, status,
 *     view_permission, role: {permission_type}}}` and the `PUT` update needs every field;
 *   * listing filters live under `filters[...]` and exact matching is enforced again on the row.
 */
const { productFetchMock, signInMock } = vi.hoisted(() => ({
  productFetchMock: vi.fn(),
  signInMock: vi.fn(),
}));

vi.mock('../../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

type KrayinLoginModule = {
  readonly krayinEmail: (login: string, publicOrigin: string) => string;
};

vi.mock(
  '../../../../../src/modules/m24-sign-in-relay/adapters/krayin-login',
  async (importOriginal) => {
    const actual = (await importOriginal()) as KrayinLoginModule;
    return {
      krayinEmail: actual.krayinEmail,
      krayinLogin: { name: 'krayin', signIn: signInMock, verify: vi.fn() },
    };
  },
);

const target: ProductProvisioningTarget = {
  origin: 'http://krayin:80',
  publicOrigin: 'https://krayin-crm1.seamnex.localhost:8443',
  credential: { kind: 'password', username: 'crm.admin@example.com', password: 'admin-secret' },
};

const derivedEmail = 'jdoe@krayin-crm1.seamnex.localhost';

const user = {
  login: 'jdoe',
  password: 'generated-password',
  firstName: 'Jane',
  lastName: 'Doe',
  email: null,
};

const ADMIN_SESSION_COOKIE =
  'krayin_crm_session=admin-session; path=/; secure; httponly; samesite=lax';

let client: KrayinApiClient;

beforeEach(() => {
  client = new KrayinApiClient({ SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000 } as unknown as AppConfig);
  signInMock.mockResolvedValue({
    ok: true,
    cookies: ['XSRF-TOKEN=admin-xsrf; path=/', ADMIN_SESSION_COOKIE],
  });
});

afterEach(() => {
  productFetchMock.mockReset();
  signInMock.mockReset();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function redirect(location: string, status = 302): Response {
  // Symfony/Laravel redirects carry an HTML body; the client must not try to parse it as JSON.
  return new Response(
    `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url='${location}'" /></head></html>`,
    { status, headers: { location, 'content-type': 'text/html' } },
  );
}

function tokenPage(token = 'csrf-admin'): Response {
  return new Response(
    `<html><body><form method="POST" action="/admin/settings/roles/create">
      <input type="hidden" name="_token" value="${token}" autocomplete="off">
    </form></body></html>`,
    { status: 200, headers: { 'content-type': 'text/html' } },
  );
}

function roles(records: { id: number; name: string; permission_type: string }[]): Response {
  return json({ records, meta: { total: records.length } });
}

function userEdit(overrides: Record<string, unknown> = {}): Response {
  return json({
    data: {
      id: 9,
      name: 'Jane Doe',
      email: derivedEmail,
      role_id: 4,
      status: 1,
      view_permission: 'individual',
      role: { id: 4, name: 'Relay', permission_type: 'custom' },
      ...overrides,
    },
  });
}

function call(index: number): { url: string; init: RequestInit; headers: Headers; body: string } {
  const entry = productFetchMock.mock.calls[index] as [string, RequestInit];
  return {
    url: String(entry[0]),
    init: entry[1],
    headers: new Headers(entry[1].headers),
    body:
      entry[1].body instanceof URLSearchParams
        ? entry[1].body.toString()
        : typeof entry[1].body === 'string'
          ? entry[1].body
          : '',
  };
}

describe('KrayinApiClient descriptor', () => {
  it('declares the administrator login pair and its instance variables', () => {
    expect(client.name).toBe('krayin');
    expect(client.credentialKind).toBe('password');
    expect(client.passwordVariables).toEqual({
      username: 'KRAYIN_ADMIN_EMAIL',
      password: 'KRAYIN_ADMIN_PASSWORD',
    });
  });
});

describe('KrayinApiClient.createUser', () => {
  it('creates a dashboard-only Relay role, then the account with the derived email', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([]))
      .mockResolvedValueOnce(redirect('/admin/settings/roles'))
      .mockResolvedValueOnce(roles([{ id: 4, name: 'Relay', permission_type: 'custom' }]))
      .mockResolvedValueOnce(json({ data: { id: 9 }, message: 'created' }));

    const result = await client.createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '9', login: 'jdoe' } });
    expect(signInMock).toHaveBeenCalledWith(
      {
        origin: target.origin,
        publicOrigin: target.publicOrigin,
        username: 'crm.admin@example.com',
        credential: 'admin-secret',
      },
      { timeoutMs: 1_000 },
    );

    // Session bootstrap reads a rendered admin page for the CSRF token.
    expect(call(0).url).toBe('http://krayin:80/admin/settings/roles/create');
    expect(call(0).init.method).toBe('GET');
    expect(call(0).headers.get('host')).toBe('krayin-crm1.seamnex.localhost:8443');
    expect(call(0).headers.get('x-forwarded-proto')).toBe('https');
    expect(call(0).headers.get('cookie')).toContain('krayin_crm_session=admin-session');

    // Role lookup is exact on the Relay name; the role created is custom with dashboard only.
    expect(call(1).url).toBe(
      'http://krayin:80/admin/settings/roles?filters%5Bname%5D=Relay&pagination%5Bper_page%5D=100',
    );
    expect(call(2).url).toBe('http://krayin:80/admin/settings/roles/create');
    expect(call(2).init.method).toBe('POST');
    const roleBody = new URLSearchParams(call(2).body);
    expect(roleBody.get('_token')).toBe('csrf-admin');
    expect(roleBody.get('name')).toBe('Relay');
    expect(roleBody.get('description')).toBe('Relay-managed sign-in accounts');
    expect(roleBody.get('permission_type')).toBe('custom');
    expect(roleBody.getAll('permissions[]')).toEqual(['dashboard']);

    const create = call(4);
    expect(create.url).toBe('http://krayin:80/admin/settings/users/create');
    expect(create.init.method).toBe('POST');
    const body = new URLSearchParams(create.body);
    expect(body.get('_token')).toBe('csrf-admin');
    expect(body.get('name')).toBe('Jane Doe');
    expect(body.get('email')).toBe(derivedEmail);
    expect(body.get('password')).toBe('generated-password');
    expect(body.get('confirm_password')).toBe('generated-password');
    expect(body.get('role_id')).toBe('4');
    expect(body.get('status')).toBe('1');
    expect(body.get('view_permission')).toBe('individual');
    expect(create.headers.get('cookie')).toContain('krayin_crm_session=admin-session');
    expect(JSON.stringify(result)).not.toContain(user.password);
  });

  it('reuses and caches an existing non-administrator Relay role and admin session', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([{ id: 4, name: 'Relay', permission_type: 'custom' }]))
      .mockResolvedValueOnce(json({ data: { id: 9 } }))
      .mockResolvedValueOnce(json({ data: { id: 10 } }));

    await expect(client.createUser(target, user)).resolves.toEqual({
      ok: true,
      value: { id: '9', login: 'jdoe' },
    });
    await expect(client.createUser(target, { ...user, login: 'asmith' })).resolves.toEqual({
      ok: true,
      value: { id: '10', login: 'asmith' },
    });

    // One sign-in, one role listing, two user creates: no second login or role lookup.
    expect(signInMock).toHaveBeenCalledTimes(1);
    expect(productFetchMock).toHaveBeenCalledTimes(4);
    expect(call(2).url).toBe('http://krayin:80/admin/settings/users/create');
    expect(call(3).url).toBe('http://krayin:80/admin/settings/users/create');
    expect(new URLSearchParams(call(3).body).get('role_id')).toBe('4');
  });

  it('refuses to assign a Relay role that is an administrator', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([{ id: 4, name: 'Relay', permission_type: 'all' }]));

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('administrator');
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });

  it('adopts a role another pass created when its own create does not expose a new role', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([]))
      .mockResolvedValueOnce(redirect('/admin/settings/roles'))
      .mockResolvedValueOnce(roles([{ id: 5, name: 'Relay', permission_type: 'custom' }]))
      .mockResolvedValueOnce(json({ data: { id: 7 } }));

    const result = await client.createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '7', login: 'jdoe' } });
    expect(new URLSearchParams(call(4).body).get('role_id')).toBe('5');
  });
});

describe('KrayinApiClient.findUserByLogin', () => {
  it('finds an exact email match and reads admin rights from the role', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(
        json({
          records: [
            { id: 2, email: derivedEmail.toUpperCase() },
            { id: 8, email: `extra-${derivedEmail}` },
          ],
        }),
      )
      .mockResolvedValueOnce(userEdit({ id: 2 }))
      .mockResolvedValueOnce(
        json({
          records: [{ id: 3, email: derivedEmail }],
        }),
      )
      .mockResolvedValueOnce(
        userEdit({
          id: 3,
          role: { id: 1, name: 'Administrator', permission_type: 'all' },
        }),
      );

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '2', admin: false },
    });

    // The filter is exact on the account's product email; another row with that substring is not
    // adopted, and case differences in the product's answer do not hide the match.
    expect(call(1).url).toBe(
      'http://krayin:80/admin/settings/users?filters%5Bemail%5D=jdoe%40krayin-crm1.seamnex.localhost&pagination%5Bper_page%5D=100',
    );
    expect(call(2).url).toBe('http://krayin:80/admin/settings/users/edit/2');

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '3', admin: true },
    });
    expect(call(4).url).toBe('http://krayin:80/admin/settings/users/edit/3');
  });

  it('answers null when no exact row exists without reading any account', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ records: [{ id: 8, email: `jdoe2@example.test` }] }));

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads admin rights from the record role rather than the login name', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ records: [{ id: 2, email: derivedEmail }] }))
      .mockResolvedValueOnce(
        json({
          data: {
            name: 'Ada Admin',
            email: derivedEmail,
            role_id: 1,
            status: false,
            view_permission: 'global',
            role: { id: 1, permission_type: 'all' },
          },
        }),
      );

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '2', admin: true },
    });
  });
});

describe('KrayinApiClient.resetPassword and disableUser', () => {
  it('reads the account, then sends every field the update endpoint requires for rotation', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(userEdit())
      .mockResolvedValueOnce(json({ data: { id: 9 } }));

    const result = await client.resetPassword(target, '9', 'next-generated-password');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(1).url).toBe('http://krayin:80/admin/settings/users/edit/9');
    expect(call(2).url).toBe('http://krayin:80/admin/settings/users/edit/9');
    expect(call(2).init.method).toBe('PUT');
    const body = new URLSearchParams(call(2).body);
    expect(body.get('_token')).toBe('csrf-admin');
    expect(body.get('name')).toBe('Jane Doe');
    expect(body.get('email')).toBe(derivedEmail);
    expect(body.get('role_id')).toBe('4');
    expect(body.get('status')).toBe('1');
    expect(body.get('view_permission')).toBe('individual');
    expect(body.get('password')).toBe('next-generated-password');
    expect(body.get('confirm_password')).toBe('next-generated-password');
  });

  it('locks the account by status 0 while preserving the record and role', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(userEdit())
      .mockResolvedValueOnce(json({ data: { id: 9 } }));

    const result = await client.disableUser(target, '9');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(2).init.method).toBe('PUT');
    const body = new URLSearchParams(call(2).body);
    expect(body.get('status')).toBe('0');
    expect(body.get('password')).toBeNull();
    expect(body.get('name')).toBe('Jane Doe');
    expect(body.get('email')).toBe(derivedEmail);
    expect(body.get('role_id')).toBe('4');
    expect(body.get('view_permission')).toBe('individual');
  });

  it('stops when the product no longer describes the account fields', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ data: { name: 'Jane Doe', email: derivedEmail } }));

    const result = await client.resetPassword(target, '9', 'next-generated-password');

    expect(result).toMatchObject({ ok: false, status: 0 });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('KrayinApiClient session and error handling', () => {
  it('re-authenticates once when the administrator session is redirected to login', async () => {
    signInMock
      .mockResolvedValueOnce({ ok: true, cookies: [ADMIN_SESSION_COOKIE] })
      .mockResolvedValueOnce({ ok: true, cookies: [ADMIN_SESSION_COOKIE] });
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(redirect('/admin/login'))
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ records: [] }));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: null });
    expect(signInMock).toHaveBeenCalledTimes(2);
    expect(productFetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not loop beyond one retry when the session is still refused', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(redirect('/admin/login'))
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(redirect('/admin/login'));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 302 });
    if (!result.ok) expect(result.detail).toContain('login page');
    expect(signInMock).toHaveBeenCalledTimes(2);
    expect(productFetchMock).toHaveBeenCalledTimes(4);
  });

  it('surfaces a product validation message and refuses a non-JSON read', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(
        json({ message: 'The email has already been taken.', errors: {} }, 422),
      );

    const invalid = await client.findUserByLogin(target, 'jdoe');
    expect(invalid).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422: The email has already been taken.',
    });

    const fresh = new KrayinApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(new Response('<html>not json</html>', { status: 200 }));

    const nonJson = await fresh.findUserByLogin(target, 'jdoe');
    expect(nonJson).toMatchObject({ ok: false, status: 200 });
    if (!nonJson.ok) expect(nonJson.detail).toBe('the product answered non-JSON');
  });

  it('reports a rejected administrator sign-in instead of calling the product', async () => {
    signInMock.mockResolvedValue({ ok: false, reason: 'credential_rejected', detail: 'no' });

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('the administrator could not sign in');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('refuses a bearer credential without signing in or calling the product', async () => {
    const result = await client.findUserByLogin(
      { ...target, credential: { kind: 'bearer', token: 'token' } },
      'jdoe',
    );

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('administrator login pair');
    expect(signInMock).not.toHaveBeenCalled();
    expect(productFetchMock).not.toHaveBeenCalled();
  });
});

describe('KrayinApiClient edge cases', () => {
  function freshClient(): KrayinApiClient {
    return new KrayinApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
  }

  it('propagates role lookup and creation failures', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ message: 'role lookup failed' }, 500));
    expect(await client.createUser(target, user)).toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500: role lookup failed',
    });

    const createFailed = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([]))
      .mockResolvedValueOnce(json({ message: 'role refused' }, 422));
    expect(await createFailed.createUser(target, user)).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422: role refused',
    });

    const retryFailed = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([]))
      .mockResolvedValueOnce(redirect('/admin/settings/roles'))
      .mockResolvedValueOnce(json({ message: 'retry down' }, 500));
    expect(await retryFailed.createUser(target, user)).toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500: retry down',
    });

    const stillMissing = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([]))
      .mockResolvedValueOnce(redirect('/admin/settings/roles'))
      .mockResolvedValueOnce(roles([]));
    const missing = await stillMissing.createUser(target, user);
    expect(missing).toMatchObject({ ok: false, status: 0 });
    if (!missing.ok) expect(missing.detail).toContain('did not expose a Relay role');
  });

  it('treats a role listing without a records array and roles with unusable ids as failures', async () => {
    const noRecords = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(redirect('/admin/settings/roles'))
      .mockResolvedValueOnce(json({}));
    const missing = await noRecords.createUser(target, user);
    expect(missing).toMatchObject({ ok: false, status: 0 });
    if (!missing.ok) expect(missing.detail).toContain('did not expose a Relay role');

    for (const id of [null, '']) {
      const fresh = freshClient();
      productFetchMock
        .mockResolvedValueOnce(tokenPage())
        .mockResolvedValueOnce(
          json({ records: [{ id, name: 'Relay', permission_type: 'custom' }] }),
        );
      const result = await fresh.createUser(target, user);
      expect(result).toEqual({
        ok: false,
        status: 0,
        detail: 'the product exposed the Relay role without an id',
      });
    }
  });

  it('uses string ids, falls back to the email for an empty name and reports create failures', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(
        json({ records: [{ id: '4', name: 'Relay', permission_type: 'custom' }] }),
      )
      .mockResolvedValueOnce(json({ data: { id: ' 9 ' } }));
    const blankName = await client.createUser(target, { ...user, firstName: ' ', lastName: ' ' });
    expect(blankName).toEqual({ ok: true, value: { id: '9', login: 'jdoe' } });
    expect(new URLSearchParams(call(2).body).get('name')).toBe(derivedEmail);

    const createdRefused = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([{ id: 4, name: 'Relay', permission_type: 'custom' }]))
      .mockResolvedValueOnce(json({ message: 'invalid' }, 422));
    expect(await createdRefused.createUser(target, user)).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422: invalid',
    });

    const noId = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(roles([{ id: 4, name: 'Relay', permission_type: 'custom' }]))
      .mockResolvedValueOnce(json({ data: {} }));
    expect(await noId.createUser(target, user)).toEqual({
      ok: false,
      status: 0,
      detail: 'the product created no user record',
    });
  });

  it('propagates failures while disabling, finding and describing accounts', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ message: 'missing' }, 404));
    expect(await client.disableUser(target, '9')).toEqual({
      ok: false,
      status: 404,
      detail: 'answered 404: missing',
    });

    const disableFailed = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(userEdit())
      .mockResolvedValueOnce(json({ message: 'locked' }, 422));
    expect(await disableFailed.disableUser(target, '9')).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422: locked',
    });

    const describeFailed = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ records: [{ id: 2, email: derivedEmail }] }))
      .mockResolvedValueOnce(json({ message: 'missing' }, 404));
    expect(await describeFailed.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 404,
      detail: 'answered 404: missing',
    });

    const emptyListing = freshClient();
    productFetchMock.mockResolvedValueOnce(tokenPage()).mockResolvedValueOnce(json({}));
    await expect(emptyListing.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it('reports an update failure for resetPassword and malformed account records', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(userEdit())
      .mockResolvedValueOnce(json({ message: 'refused' }, 422));
    expect(await client.resetPassword(target, '9', 'next-password')).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422: refused',
    });

    const noRecord = freshClient();
    productFetchMock.mockResolvedValueOnce(tokenPage()).mockResolvedValueOnce(json({ data: null }));
    expect(await noRecord.resetPassword(target, '9', 'next-password')).toEqual({
      ok: false,
      status: 0,
      detail: 'the product described no user record',
    });

    const noRole = freshClient();
    productFetchMock.mockResolvedValueOnce(tokenPage()).mockResolvedValueOnce(
      json({
        data: {
          name: 'Jane Doe',
          email: derivedEmail,
          role_id: 4,
          view_permission: 'individual',
          status: 1,
        },
      }),
    );
    expect(await noRole.resetPassword(target, '9', 'next-password')).toEqual({
      ok: false,
      status: 0,
      detail: 'the product described the account without its role',
    });
  });

  it('derives the role id from the nested role when the flat field is missing', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(userEdit({ role_id: undefined }))
      .mockResolvedValueOnce(json({ data: { id: 9 } }));

    await expect(client.resetPassword(target, '9', 'next-password')).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(new URLSearchParams(call(2).body).get('role_id')).toBe('4');
  });

  it('returns a failed retry result when signing in again also fails', async () => {
    signInMock
      .mockResolvedValueOnce({
        ok: true,
        cookies: ['XSRF-TOKEN=admin-xsrf; path=/', ADMIN_SESSION_COOKIE],
      })
      .mockResolvedValueOnce({ ok: false, reason: 'credential_rejected', detail: 'no' });
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(redirect('/admin/login'));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('credential_rejected');
  });

  it('rejects redirects on reads and accepts an empty success body', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(redirect('/admin/settings/roles'));
    expect(await client.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 302,
      detail: 'the product redirected instead of answering',
    });

    const empty = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(new Response('', { status: 200 }));
    await expect(empty.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it('maps request transport failures and unreadable response bodies', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockRejectedValueOnce(new Error('list socket closed'));
    const transport = await client.findUserByLogin(target, 'jdoe');
    expect(transport).toMatchObject({ ok: false, status: 0 });
    if (!transport.ok) expect(transport.detail).toContain('list socket closed');

    const unreadable = freshClient();
    productFetchMock.mockResolvedValueOnce(tokenPage()).mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      text: () => Promise.reject(new Error('body stream closed')),
    } as unknown as Response);
    await expect(unreadable.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it('reports csrf-page transport, status and token failures', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('csrf socket closed'));
    const transport = await client.findUserByLogin(target, 'jdoe');
    expect(transport).toMatchObject({ ok: false, status: 0 });
    if (!transport.ok) expect(transport.detail).toContain('admin page could not be read');

    const badStatus = freshClient();
    productFetchMock.mockResolvedValueOnce(new Response('down', { status: 503 }));
    const status = await badStatus.findUserByLogin(target, 'jdoe');
    expect(status).toMatchObject({ ok: false, status: 0 });
    if (!status.ok) expect(status.detail).toContain('admin page answered 503');

    const unreadable = freshClient();
    productFetchMock.mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      text: () => Promise.reject(new Error('token stream closed')),
    } as unknown as Response);
    const noToken = await unreadable.findUserByLogin(target, 'jdoe');
    expect(noToken).toMatchObject({ ok: false, status: 0 });
    if (!noToken.ok) expect(noToken.detail).toContain('carried no CSRF token');
  });

  it('fails when the administrator session sets no cookie and retries a 419 once', async () => {
    signInMock.mockResolvedValueOnce({ ok: true, cookies: [] });
    const noCookie = await client.findUserByLogin(target, 'jdoe');
    expect(noCookie).toMatchObject({ ok: false, status: 0 });
    if (!noCookie.ok) expect(noCookie.detail).toContain('session_unconfirmed');
    expect(productFetchMock).not.toHaveBeenCalled();

    signInMock.mockResolvedValue({
      ok: true,
      cookies: ['XSRF-TOKEN=admin-xsrf; path=/', ADMIN_SESSION_COOKIE],
    });
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(new Response('', { status: 419 }))
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ records: [] }));

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(signInMock).toHaveBeenCalledTimes(3);
  });

  it('extracts the message from validation errors or different error-body shapes', async () => {
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(
        json({ errors: { email: ['The email has already been taken.'] } }, 422),
      );
    expect(await client.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422: The email has already been taken.',
    });

    const nonArrayErrors = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(json({ errors: { email: 'not-array', name: [123] } }, 400));
    expect(await nonArrayErrors.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400',
    });

    const emptyBody = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(new Response('', { status: 400 }));
    expect(await emptyBody.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400',
    });

    const nonJson = freshClient();
    productFetchMock
      .mockResolvedValueOnce(tokenPage())
      .mockResolvedValueOnce(new Response('<html>not json</html>', { status: 400 }));
    expect(await nonJson.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400',
    });
  });
});
