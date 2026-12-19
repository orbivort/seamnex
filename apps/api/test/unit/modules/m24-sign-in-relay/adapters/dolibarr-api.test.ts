import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../../src/config/config';
import { DolibarrApiClient } from '../../../../../src/modules/m24-sign-in-relay/adapters/dolibarr-api';
import type { ProductProvisioningTarget } from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D06-02 Dolibarr 24.0.4 provisioning through its own user card.
 *
 * The shapes below were read from the pinned 24.0.4 image:
 *
 *   * `/user/card.php` create posts `action=add`, `token`, `entity=1`, name fields, login, email,
 *     password and `admin=0`, and answers `302 /user/card.php?id=<id>`; duplicate login or email
 *     re-renders the form with `$.jnotify("… already exists.", "error")`;
 *   * `/user/card.php?id=<id>&action=edit` renders `<form name="updateuser">` with the fields an
 *     update must send back, plus a hidden `admin` input for a superadmin and a `<select name=
 *     "admin">` otherwise; update success answers `200` without the edit form;
 *   * disabling posts `action=confirm_disable&confirm=yes` and answers `302 /user/card.php?id=`;
 *   * `/user/list.php?search_login=…&search_status=-1` is a substring search, so the matching
 *     row's login link text is compared exactly before its id is adopted.
 *
 * A platform login that contains `@` is stored under `dolibarrUsername()` because Dolibarr
 * rejects `@` in `llx_user.login`; its email column carries the address sign-in resolves.
 */
const { productFetchMock, signInMock } = vi.hoisted(() => ({
  productFetchMock: vi.fn(),
  signInMock: vi.fn(),
}));

vi.mock('../../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

type DolibarrLoginModule = {
  readonly dolibarrUsername: (login: string) => string;
  readonly dolibarrEmail: (login: string, publicOrigin: string) => string;
  readonly tokenFrom: (html: string) => string | null;
};

vi.mock(
  '../../../../../src/modules/m24-sign-in-relay/adapters/dolibarr-login',
  async (importOriginal) => {
    const actual = (await importOriginal()) as DolibarrLoginModule;
    return {
      dolibarrUsername: actual.dolibarrUsername,
      dolibarrEmail: actual.dolibarrEmail,
      tokenFrom: actual.tokenFrom,
      dolibarrLogin: { name: 'dolibarr', signIn: signInMock, verify: vi.fn() },
    };
  },
);

const target: ProductProvisioningTarget = {
  origin: 'http://dolibarr:80',
  publicOrigin: 'https://dolibarr-crm1.seamnex.localhost:8443',
  credential: { kind: 'password', username: 'admin', password: 'admin-secret' },
};

const user = {
  login: 'jdoe',
  password: 'generated-password',
  firstName: 'Jane',
  lastName: 'Doe',
  email: null,
};

const ADMIN_SESSION_COOKIE = 'DOLSESSID_abc=admin-session; path=/; HttpOnly; SameSite=Lax';

let client: DolibarrApiClient;

beforeEach(() => {
  client = new DolibarrApiClient({ SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000 } as unknown as AppConfig);
  signInMock.mockResolvedValue({ ok: true, cookies: [ADMIN_SESSION_COOKIE] });
});

afterEach(() => {
  productFetchMock.mockReset();
  signInMock.mockReset();
});

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

function redirect(location: string, status = 302): Response {
  return new Response('', { status, headers: { location } });
}

function homePage(token = 'csrf-admin'): Response {
  return html(
    `<html><head><title>Home - Dolibarr 24.0.4</title></head>
<body id="mainbody"><input type="hidden" name="token" value="${token}"></body></html>`,
  );
}

function listPage(rows: { id: string; login: string }[]): Response {
  const body = rows
    .map(
      (row) =>
        `<tr data-rowid="${row.id}" class="oddeven row-with-select"><td><a href="/user/card.php?id=${row.id}&save_lastsearch_values=1" class="classforajaxtooltip"><span class="nopadding usertext">${row.login}</span></a></td></tr>`,
    )
    .join('');
  return html(
    `<html><head><title>Users</title></head><body><table class="tagtable nobottomiftotal liste">${body}</table></body></html>`,
  );
}

function editPage(
  overrides: {
    id?: string;
    lastname?: string;
    firstname?: string;
    login?: string;
    email?: string;
    entity?: string;
    admin?: 'no' | 'yes' | 'hidden';
    token?: string;
  } = {},
): Response {
  const id = overrides.id ?? '2';
  const lastname = overrides.lastname ?? 'Probe';
  const firstname = overrides.firstname ?? 'Relay';
  const login = overrides.login ?? 'relayprobe1';
  const email = overrides.email ?? 'relayprobe1@example.test';
  const entity = overrides.entity ?? '1';
  const token = overrides.token ?? 'csrf-admin';
  const adminField =
    overrides.admin === 'hidden'
      ? '<input type="hidden" name="admin" value="1">'
      : `<select class="flat yesno width75" id="admin" name="admin">
          <option value="1"${overrides.admin === 'yes' ? ' selected' : ''}>Yes</option>
          <option value="0"${overrides.admin === 'yes' ? '' : ' selected'}>No</option>
        </select>`;
  return html(
    `<html><head><title>Probe, Relay - Card</title></head><body id="mainbody">
<form action="/user/card.php?id=${id}" method="POST" name="updateuser" enctype="multipart/form-data">
  <input type="hidden" name="token" value="${token}">
  <input type="hidden" name="action" value="update">
  <input type="hidden" name="entity" value="${entity}">
  <input type="text" name="lastname" value="${lastname}">
  <input type="text" name="firstname" value="${firstname}">
  <input type="text" name="login" value="${login}">
  <input type="text" name="email" value="${email}">
  <input type="password" name="password" value="current-secret">
  ${adminField}
</form>
</body></html>`,
  );
}

function updatedPage(): Response {
  return html(
    '<html><body id="mainbody"><script>$.jnotify("User modified successfully", "mesgs", true,{});</script></body></html>',
  );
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

describe('DolibarrApiClient descriptor', () => {
  it('declares the administrator login pair and its instance variables', () => {
    expect(client.name).toBe('dolibarr');
    expect(client.credentialKind).toBe('password');
    expect(client.passwordVariables).toEqual({
      username: 'DOLI_ADMIN_LOGIN',
      password: 'DOLI_ADMIN_PASSWORD',
    });
  });
});

describe('DolibarrApiClient.createUser', () => {
  it('creates a non-administrative account through the user card and reads the id from the redirect', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=9'));

    const result = await client.createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '9', login: 'jdoe' } });
    expect(signInMock).toHaveBeenCalledWith(
      {
        origin: target.origin,
        publicOrigin: target.publicOrigin,
        username: 'admin',
        credential: 'admin-secret',
      },
      { timeoutMs: 1_000 },
    );

    expect(call(0).url).toBe('http://dolibarr:80/index.php');
    expect(call(0).init.method).toBe('GET');
    expect(call(0).headers.get('host')).toBe('dolibarr-crm1.seamnex.localhost:8443');
    expect(call(0).headers.get('x-forwarded-proto')).toBe('https');
    expect(call(0).headers.get('cookie')).toContain('DOLSESSID_abc=admin-session');

    const create = call(1);
    expect(create.url).toBe('http://dolibarr:80/user/card.php');
    expect(create.init.method).toBe('POST');
    const body = new URLSearchParams(create.body);
    expect(body.get('token')).toBe('csrf-admin');
    expect(body.get('action')).toBe('add');
    expect(body.get('entity')).toBe('1');
    expect(body.get('lastname')).toBe('Doe');
    expect(body.get('firstname')).toBe('Jane');
    expect(body.get('login')).toBe('jdoe');
    expect(body.get('email')).toBe('jdoe@dolibarr-crm1.seamnex.localhost');
    expect(body.get('password')).toBe('generated-password');
    expect(body.get('admin')).toBe('0');
    expect(create.headers.get('cookie')).toContain('DOLSESSID_abc=admin-session');
    expect(JSON.stringify(result)).not.toContain(user.password);
  });

  it('maps an address-shaped login to a @-free product login while keeping the address as email', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=10'));

    const result = await client.createUser(target, {
      ...user,
      login: 'jane@example.test',
      email: null,
    });

    expect(result).toEqual({ ok: true, value: { id: '10', login: 'jane@example.test' } });
    const body = new URLSearchParams(call(1).body);
    const productLogin = body.get('login') ?? '';
    expect(productLogin).toBe('jane-example.test-7ee664');
    expect(productLogin).not.toContain('@');
    expect(body.get('email')).toBe('jane@example.test');
  });

  it('maps a duplicate login or email refusal to a 409 collision', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(
        html(
          `<html><body id="mainbody"><script>$.jnotify("Email jdoe@dolibarr-crm1.seamnex.localhost already exists.", "error", true,{ remove: function (){} } );</script></body></html>`,
        ),
      );

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 409,
      detail: 'the product already has an account with this login or email',
    });
  });

  it('surfaces another form refusal without echoing the generated password', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(
        html(
          `<html><body id="mainbody"><script>$.jnotify("Password ${user.password} is refused", "error", true,{});</script></body></html>`,
        ),
      );

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({ ok: false, status: 422 });
    if (!result.ok) {
      expect(result.detail).toContain('the product refused to create the account');
      expect(result.detail).not.toContain(user.password);
    }
  });

  it('fails when the redirect carries no user id or the product answers an error status', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/user/card.php'));

    const noId = await client.createUser(target, user);
    expect(noId).toEqual({
      ok: false,
      status: 302,
      detail: 'the product created no user record',
    });

    const fresh = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock.mockResolvedValueOnce(homePage()).mockResolvedValueOnce(html('oops', 500));

    const serverError = await fresh.createUser(target, user);
    expect(serverError).toEqual({ ok: false, status: 500, detail: 'answered 500' });
  });

  it('reuses the cached admin session and CSRF token across operations', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=9'))
      .mockResolvedValueOnce(redirect('/user/card.php?id=10'));

    await expect(client.createUser(target, user)).resolves.toEqual({
      ok: true,
      value: { id: '9', login: 'jdoe' },
    });
    await expect(client.createUser(target, { ...user, login: 'asmith' })).resolves.toEqual({
      ok: true,
      value: { id: '10', login: 'asmith' },
    });

    expect(signInMock).toHaveBeenCalledTimes(1);
    expect(productFetchMock).toHaveBeenCalledTimes(3);
    expect(call(2).url).toBe('http://dolibarr:80/user/card.php');
  });
});

describe('DolibarrApiClient.findUserByLogin', () => {
  it('finds an exact login row and reads administrator status from the edit card', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(
        listPage([
          { id: '8', login: 'jdoe2' },
          { id: '2', login: 'jdoe' },
        ]),
      )
      .mockResolvedValueOnce(editPage({ id: '2', login: 'jdoe', admin: 'no' }));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: { id: '2', admin: false } });
    expect(call(1).url).toBe('http://dolibarr:80/user/list.php?search_login=jdoe&search_status=-1');
    expect(call(2).url).toBe('http://dolibarr:80/user/card.php?id=2&action=edit');
  });

  it('reads administrator rights from either the select or the hidden superadmin field', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '3', login: 'relayadmin' }]))
      .mockResolvedValueOnce(editPage({ id: '3', login: 'relayadmin', admin: 'yes' }));

    await expect(client.findUserByLogin(target, 'relayadmin')).resolves.toEqual({
      ok: true,
      value: { id: '3', admin: true },
    });

    const fresh = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '1', login: 'admin' }]))
      .mockResolvedValueOnce(editPage({ id: '1', login: 'admin', admin: 'hidden' }));

    await expect(fresh.findUserByLogin(target, 'admin')).resolves.toEqual({
      ok: true,
      value: { id: '1', admin: true },
    });
  });

  it('searches with the derived product login for an address-shaped platform login', async () => {
    productFetchMock.mockResolvedValueOnce(homePage()).mockResolvedValueOnce(listPage([]));

    await expect(client.findUserByLogin(target, 'jane@example.test')).resolves.toEqual({
      ok: true,
      value: null,
    });

    const query = new URL(call(1).url);
    expect(query.pathname).toBe('/user/list.php');
    expect(query.searchParams.get('search_login')).toBe('jane-example.test-7ee664');
    expect(query.searchParams.get('search_status')).toBe('-1');
  });

  it('answers null when only a non-exact row matches the substring search', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '8', login: 'jdoe2' }]));

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails when the edit card no longer describes the fields or the admin flag', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
      .mockResolvedValueOnce(
        html(
          '<html><body id="mainbody"><form name="updateuser"><input type="hidden" name="action" value="update"></form></body></html>',
        ),
      );

    const missing = await client.findUserByLogin(target, 'jdoe');
    expect(missing).toMatchObject({ ok: false, status: 0 });
    if (!missing.ok) expect(missing.detail).toContain('without the fields');

    const fresh = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
      .mockResolvedValueOnce(
        html(
          `<html><body id="mainbody"><form name="updateuser">
            <input name="lastname" value="Probe">
            <input name="firstname" value="Relay">
            <input name="login" value="jdoe">
            <input name="email" value="jdoe@example.test">
          </form></body></html>`,
        ),
      );

    const noAdmin = await fresh.findUserByLogin(target, 'jdoe');
    expect(noAdmin).toMatchObject({ ok: false, status: 0 });
    if (!noAdmin.ok) expect(noAdmin.detail).toContain('administrator flag');
  });
});

describe('DolibarrApiClient.resetPassword and disableUser', () => {
  it('reads the edit card and posts every field needed to rotate the password in place', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(updatedPage());

    const result = await client.resetPassword(target, '2', 'next-generated-password');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(1).url).toBe('http://dolibarr:80/user/card.php?id=2&action=edit');
    expect(call(2).url).toBe('http://dolibarr:80/user/card.php?id=2');
    expect(call(2).init.method).toBe('POST');
    const body = new URLSearchParams(call(2).body);
    expect(body.get('token')).toBe('csrf-admin');
    expect(body.get('action')).toBe('update');
    expect(body.get('entity')).toBe('1');
    expect(body.get('lastname')).toBe('Probe');
    expect(body.get('firstname')).toBe('Relay');
    expect(body.get('login')).toBe('relayprobe1');
    expect(body.get('email')).toBe('relayprobe1@example.test');
    expect(body.get('password')).toBe('next-generated-password');
    expect(body.get('admin')).toBe('0');
    expect(call(2).body).not.toContain('current-secret');
    expect(JSON.stringify(result)).not.toContain('next-generated-password');
  });

  it('refuses to re-password an administrator account', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage({ admin: 'yes' }));

    const result = await client.resetPassword(target, '2', 'next-generated-password');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('administrator');
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports a form refusal with redacted detail and unconfirmed edit forms as failures', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(
        html(
          `<html><body id="mainbody"><script>$.jnotify("Password next-generated-password is refused", "error", true,{});</script></body></html>`,
        ),
      );

    const refused = await client.resetPassword(target, '2', 'next-generated-password');
    expect(refused).toMatchObject({ ok: false, status: 422 });
    if (!refused.ok) {
      expect(refused.detail).toContain('the product refused the update');
      expect(refused.detail).not.toContain('next-generated-password');
    }

    const fresh = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(editPage());

    const unconfirmed = await fresh.resetPassword(target, '2', 'next-generated-password');
    expect(unconfirmed).toEqual({
      ok: false,
      status: 422,
      detail: 'the product did not confirm the update',
    });

    const noPage = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(html('<html>ok</html>'));

    const shape = await noPage.resetPassword(target, '2', 'next-generated-password');
    expect(shape).toEqual({
      ok: false,
      status: 0,
      detail: 'the product answered without its account page',
    });
  });

  it('disables the account with confirm_disable and requires a redirect back to the card', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=2'));

    const result = await client.disableUser(target, '2');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(1).url).toBe('http://dolibarr:80/user/card.php?id=2&action=edit');
    expect(call(2).url).toBe('http://dolibarr:80/user/card.php?id=2');
    const body = new URLSearchParams(call(2).body);
    expect(body.get('token')).toBe('csrf-admin');
    expect(body.get('action')).toBe('confirm_disable');
    expect(body.get('confirm')).toBe('yes');
  });

  it('refuses to disable an administrator and reports an unconfirmed disable', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage({ admin: 'hidden' }));

    const admin = await client.disableUser(target, '2');
    expect(admin).toMatchObject({ ok: false, status: 0 });
    if (!admin.ok) expect(admin.detail).toContain('administrator');
    expect(productFetchMock).toHaveBeenCalledTimes(2);

    const fresh = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(
        html(
          '<html><body id="mainbody"><script>$.jnotify("Only admin users can disable admin users", "error", true,{});</script></body></html>',
        ),
      );

    const refused = await fresh.disableUser(target, '2');
    expect(refused).toMatchObject({ ok: false, status: 200 });
    if (!refused.ok) expect(refused.detail).toContain('the product refused to disable');
  });
});

describe('DolibarrApiClient session and error handling', () => {
  it('re-authenticates once when the administrator session is redirected to login', async () => {
    signInMock
      .mockResolvedValueOnce({ ok: true, cookies: [ADMIN_SESSION_COOKIE] })
      .mockResolvedValueOnce({ ok: true, cookies: [ADMIN_SESSION_COOKIE] });
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/index.php'))
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([]));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: null });
    expect(signInMock).toHaveBeenCalledTimes(2);
    expect(productFetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not loop beyond one retry when the session is still refused', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/index.php'))
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/index.php'));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 302 });
    if (!result.ok) expect(result.detail).toContain('login page');
    expect(signInMock).toHaveBeenCalledTimes(2);
    expect(productFetchMock).toHaveBeenCalledTimes(4);
  });

  it('re-authenticates once when the form token expired before the controller ran', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(
        html(
          '<html><body id="mainbody"><script>SecurityTokenHasExpiredSoActionHasBeenCanceledPleaseRetry</script></body></html>',
        ),
      )
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([]));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: null });
    expect(signInMock).toHaveBeenCalledTimes(2);
    expect(productFetchMock).toHaveBeenCalledTimes(4);
  });

  it('reports a rejected administrator sign-in instead of calling the product', async () => {
    signInMock.mockResolvedValue({ ok: false, reason: 'credential_rejected', detail: 'no' });

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('the administrator could not sign in');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('reports a missing token on the admin page and a transport failure', async () => {
    productFetchMock.mockResolvedValueOnce(
      html('<html><body id="mainbody"><div>no token here</div></body></html>'),
    );

    const noToken = await client.findUserByLogin(target, 'jdoe');
    expect(noToken).toMatchObject({ ok: false, status: 0 });
    if (!noToken.ok) expect(noToken.detail).toContain('carried no CSRF token');

    const fresh = new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const transport = await fresh.findUserByLogin(target, 'jdoe');
    expect(transport).toMatchObject({ ok: false, status: 0 });
    if (!transport.ok) expect(transport.detail).toContain('the product could not be reached');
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

describe('DolibarrApiClient edge cases', () => {
  function freshClient(): DolibarrApiClient {
    return new DolibarrApiClient({
      SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    } as unknown as AppConfig);
  }

  it('maps an unexpected create status and a refusal with no jnotify message', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(html('created with another status', 201));
    const oddStatus = await client.createUser(target, user);
    expect(oddStatus).toEqual({
      ok: false,
      status: 201,
      detail: 'the product answered 201',
    });

    for (const body of [
      '<html><body id="mainbody">nothing written</body></html>',
      '<html><body id="mainbody"><script>$.jnotify("   ", "error", true,{});</script></body></html>',
    ]) {
      const fresh = freshClient();
      productFetchMock.mockResolvedValueOnce(homePage()).mockResolvedValueOnce(html(body));
      const refused = await fresh.createUser(target, user);
      expect(refused).toEqual({
        ok: false,
        status: 422,
        detail: 'the product refused to create the account',
      });
    }
  });

  it('maps list failures, unexpected list statuses and incomplete user rows', async () => {
    productFetchMock.mockResolvedValueOnce(homePage()).mockResolvedValueOnce(html('no', 403));
    expect(await client.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 403,
      detail: 'answered 403',
    });

    const oddStatus = freshClient();
    productFetchMock.mockResolvedValueOnce(homePage()).mockResolvedValueOnce(html('ok', 201));
    expect(await oddStatus.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 201,
      detail: 'the product redirected instead of answering',
    });

    const rowWithoutLink = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(
        html(
          '<html><body><table><tr data-rowid="5"><td>no link here</td></tr></table></body></html>',
        ),
      );
    await expect(rowWithoutLink.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it('reports edit-card status failures, a missing edit form and missing fields', async () => {
    const list = listPage([{ id: '2', login: 'jdoe' }]);

    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(html('bad', 400));
    expect(await client.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400',
    });

    const odd = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
      .mockResolvedValueOnce(html('ok', 201));
    expect(await odd.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 201,
      detail: 'the product redirected instead of describing the account',
    });

    const noForm = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
      .mockResolvedValueOnce(html('<html><body id="mainbody">no form</body></html>'));
    expect(await noForm.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 0,
      detail: 'the product described no editable account',
    });
  });

  it('accepts an unclosed update form and inputs without value attributes', async () => {
    const unclosed = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
      .mockResolvedValueOnce(
        html(`<html><body id="mainbody"><form name="updateuser">
<input name="lastname" value="Doe">
<input name="firstname" value="Jane">
<input name="login" value="jdoe">
<input name="email" value="jdoe@example.test">
<select name="admin"><option value="0" selected>No</option></select>`),
      );
    await expect(unclosed.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '2', admin: false },
    });

    const noValueAttribute = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
      .mockResolvedValueOnce(
        html(`<html><body id="mainbody"><form name="updateuser">
<input name="lastname">
<input name="firstname" value="Jane">
<input name="login" value="jdoe">
<input name="email" value="jdoe@example.test">
<select name="admin"><option value="0" selected>No</option></select>
</form></body></html>`),
      );
    await expect(noValueAttribute.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '2', admin: false },
    });
  });

  it('refuses edit cards whose administrator flag cannot be read', async () => {
    const adminFields = [
      '<input name="admin">',
      '<select name="admin"></select>',
      '<select name="admin"><option selected>Yes</option></select>',
    ];
    for (const admin of adminFields) {
      const fresh = freshClient();
      productFetchMock
        .mockResolvedValueOnce(homePage())
        .mockResolvedValueOnce(listPage([{ id: '2', login: 'jdoe' }]))
        .mockResolvedValueOnce(
          html(`<html><body id="mainbody"><form name="updateuser">
<input name="lastname" value="Doe">
<input name="firstname" value="Jane">
<input name="login" value="jdoe">
<input name="email" value="jdoe@example.test">
${admin}
</form></body></html>`),
        );
      const result = await fresh.findUserByLogin(target, 'jdoe');
      expect(result).toMatchObject({ ok: false, status: 0 });
      if (!result.ok) expect(result.detail).toContain('administrator flag');
    }
  });

  it('re-authenticates when the application answers with its login form', async () => {
    const loginForm =
      '<html><body class="body bodylogin"><form id="login" name="login"><input name="username"><input name="password"></form></body></html>';
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(html(loginForm))
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(listPage([]));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: null });
    expect(signInMock).toHaveBeenCalledTimes(2);
  });

  it('returns a failed retry after a session loss without calling further', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(redirect('/index.php'))
      .mockResolvedValueOnce(homePage())
      .mockRejectedValueOnce(new Error('retry socket closed'));

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('retry socket closed');
  });

  it('stops when the administrator session carries no cookie', async () => {
    signInMock.mockResolvedValue({ ok: true, cookies: [] });

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('session_unconfirmed');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('maps password update failures and unconfirmed disable redirects', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockRejectedValueOnce(new Error('update socket closed'));
    const updateFailure = await client.resetPassword(target, '2', 'next-password');
    expect(updateFailure).toMatchObject({ ok: false, status: 0 });
    if (!updateFailure.ok) expect(updateFailure.detail).toContain('update socket closed');

    const oddStatus = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(html('failure', 500));
    expect(await oddStatus.resetPassword(target, '2', 'next-password')).toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500',
    });

    const nonMatchingId = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=3'));
    expect(await nonMatchingId.resetPassword(target, '2', 'next-password')).toEqual({
      ok: false,
      status: 302,
      detail: 'the product redirected without confirming the update',
    });

    const noLocation = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(new Response('', { status: 302 }));
    expect(await noLocation.resetPassword(target, '2', 'next-password')).toEqual({
      ok: false,
      status: 302,
      detail: 'the product redirected without confirming the update',
    });

    const otherPage = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(redirect('/other/page'));
    expect(await otherPage.resetPassword(target, '2', 'next-password')).toEqual({
      ok: false,
      status: 302,
      detail: 'the product redirected without confirming the update',
    });
  });

  it('accepts a password update redirect that names the same user', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=2'));

    await expect(client.resetPassword(target, '2', 'next-password')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it('maps disable request failures, error statuses and an unconfirmed 200 answer', async () => {
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockRejectedValueOnce(new Error('disable socket closed'));
    const transport = await client.disableUser(target, '2');
    expect(transport).toMatchObject({ ok: false, status: 0 });
    if (!transport.ok) expect(transport.detail).toContain('disable socket closed');

    const errorStatus = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(html('failure', 500));
    expect(await errorStatus.disableUser(target, '2')).toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500',
    });

    const unconfirmed = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(html('<html><body>still active</body></html>'));
    expect(await unconfirmed.disableUser(target, '2')).toEqual({
      ok: false,
      status: 200,
      detail: 'the product did not disable the account',
    });

    const wrongRedirect = freshClient();
    productFetchMock
      .mockResolvedValueOnce(homePage())
      .mockResolvedValueOnce(editPage())
      .mockResolvedValueOnce(redirect('/user/card.php?id=3'));
    expect(await wrongRedirect.disableUser(target, '2')).toEqual({
      ok: false,
      status: 302,
      detail: 'the product redirected without confirming the disable',
    });
  });

  it('reports administrator-page failures before the operation runs', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('admin page unreachable'));
    const unreachable = await client.findUserByLogin(target, 'jdoe');
    expect(unreachable).toMatchObject({ ok: false, status: 0 });
    if (!unreachable.ok) expect(unreachable.detail).toContain('admin page could not be read');

    const badStatus = freshClient();
    productFetchMock.mockResolvedValueOnce(html('down', 503));
    const unavailable = await badStatus.findUserByLogin(target, 'jdoe');
    expect(unavailable).toMatchObject({ ok: false, status: 0 });
    if (!unavailable.ok) expect(unavailable.detail).toContain('admin page answered 503');

    const unreadable = freshClient();
    productFetchMock.mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      text: () => Promise.reject(new Error('stream closed')),
    } as unknown as Response);
    const noToken = await unreadable.findUserByLogin(target, 'jdoe');
    expect(noToken).toMatchObject({ ok: false, status: 0 });
    if (!noToken.ok) expect(noToken.detail).toContain('carried no CSRF token');
  });

  it('treats an unreadable application body as empty output', async () => {
    productFetchMock.mockResolvedValueOnce(homePage()).mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      text: () => Promise.reject(new Error('body stream closed')),
    } as unknown as Response);

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });
});
