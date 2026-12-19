import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../../src/config/config';
import { RedashApiClient } from '../../../../../src/modules/m24-sign-in-relay/adapters/redash-api';
import type {
  ProductProvisioningAdapter,
  ProductProvisioningTarget,
} from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D11-02 Redash 26.9.0 provisioning over its users API.
 *
 * The shapes below were read from the pinned 26.9.0 image (`handlers/users.py`):
 *
 *   * `POST /api/users` takes `{name, email}` and returns the created user plus `invite_link`
 *     unless `?no_invite` suppresses the mail; duplicate email answers `400`
 *     `{"message":"Email already taken."}`;
 *   * `POST /api/users/:id/reset_password` returns `{"reset_link": …}`;
 *   * invite and reset links render an unauthenticated form with a hidden `csrf_token` and a
 *     `password` field, answering `302` on success;
 *   * `POST /api/users/:id/disable` sets `disabled_at` and keeps the row;
 *   * `GET /api/users?q=…&page_size=25&disabled=false|true` returns a paginated
 *     `{count, page, page_size, results}` whose rows carry `email` and `groups` (`{id, name}`).
 */
const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));

vi.mock('../../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const target: ProductProvisioningTarget = {
  origin: 'http://redash:5000',
  publicOrigin: 'https://redash.seamnex.localhost:8443',
  credential: { kind: 'bearer', token: 'admin-api-key' },
};

const user = {
  login: 'jdoe',
  password: 'generated-password',
  firstName: 'Jane',
  lastName: 'Doe',
  email: null,
};

const EMAIL = 'jdoe@redash.seamnex.localhost';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

function redirect(location?: string, status = 302): Response {
  const headers = new Headers();
  if (location !== undefined) headers.set('location', location);
  return new Response('', { status, headers });
}

function passwordPage(token = 'link-csrf'): Response {
  return html(
    `<html><body><form action="/invite/token" method="post">
      <input type="hidden" name="csrf_token" value="${token}">
      <input type="password" name="password" value="">
    </form></body></html>`,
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

const client: ProductProvisioningAdapter = new RedashApiClient({
  SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
} as unknown as AppConfig);

afterEach(() => {
  productFetchMock.mockReset();
});

describe('RedashApiClient descriptor', () => {
  it('declares an administrator API key with the bearer slot and a setup onboarding hook', () => {
    expect(client.name).toBe('redash');
    expect(client.credentialKind).toBe('bearer');
    expect(client.passwordVariables).toBeUndefined();
    expect(client.adminOnboarding?.passwordSecretName).toBe('REDASH_ADMIN_PASSWORD');
    expect(typeof client.adminOnboarding?.bootstrap).toBe('function');
  });

  it('routes the onboarding hook through the Redash bootstrap implementation', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('setup offline'));

    const result = await client.adminOnboarding?.bootstrap(
      {
        origin: target.origin,
        publicOrigin: target.publicOrigin,
        adminPassword: 'generated-admin-password',
        adminPasswordIsNew: true,
        siteName: 'redash',
      },
      { timeoutMs: 1_000 },
    );

    expect(result).toMatchObject({ ok: false });
    expect(productFetchMock).toHaveBeenCalledOnce();
  });
});

describe('RedashApiClient.createUser', () => {
  it('creates the account without mail, then sets its password through the invitation link', async () => {
    productFetchMock
      .mockResolvedValueOnce(
        json({ id: 7, invite_link: 'https://redash.seamnex.localhost:8443/invite/abc123' }),
      )
      .mockResolvedValueOnce(passwordPage('invite-csrf'))
      .mockResolvedValueOnce(redirect('/default/'));

    const result = await client.createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '7', login: 'jdoe' } });
    expect(JSON.stringify(result)).not.toContain(user.password);

    const create = call(0);
    expect(create.url).toBe('http://redash:5000/api/users?no_invite');
    expect(create.init.method).toBe('POST');
    expect(create.headers.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(create.headers.get('x-forwarded-proto')).toBe('https');
    expect(create.headers.get('accept')).toBe('application/json');
    expect(create.headers.get('authorization')).toBe('Key admin-api-key');
    expect(create.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(create.body)).toEqual({ name: 'Jane Doe', email: EMAIL });

    const inviteGet = call(1);
    expect(inviteGet.url).toBe('http://redash:5000/invite/abc123');
    expect(inviteGet.init.method).toBe('GET');
    expect(inviteGet.headers.get('accept')).toBe('text/html');
    expect(inviteGet.headers.get('cookie')).toBeNull();

    const invitePost = call(2);
    expect(invitePost.url).toBe('http://redash:5000/invite/abc123');
    expect(invitePost.init.method).toBe('POST');
    expect(invitePost.headers.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(invitePost.headers.get('x-forwarded-proto')).toBe('https');
    expect(invitePost.headers.get('accept')).toBe('text/html');
    expect(invitePost.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(invitePost.headers.get('origin')).toBe(target.publicOrigin);
    expect(invitePost.headers.get('referer')).toBe('http://redash:5000/invite/abc123');
    const body = new URLSearchParams(invitePost.body);
    expect(body.get('csrf_token')).toBe('invite-csrf');
    expect(body.get('password')).toBe('generated-password');
  });

  it('falls back to a reset link when create answers without an invitation link', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 7 }))
      .mockResolvedValueOnce(
        json({ reset_link: 'https://redash.seamnex.localhost:8443/reset/tok456' }),
      )
      .mockResolvedValueOnce(passwordPage('reset-csrf'))
      .mockResolvedValueOnce(redirect('/'));

    const result = await client.createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '7', login: 'jdoe' } });
    const reset = call(1);
    expect(reset.url).toBe('http://redash:5000/api/users/7/reset_password');
    expect(reset.init.method).toBe('POST');
    expect(reset.headers.get('authorization')).toBe('Key admin-api-key');
    expect(reset.headers.get('content-type')).toBeNull();
    expect(reset.init.body).toBeUndefined();
    expect(call(2).url).toBe('http://redash:5000/reset/tok456');
    expect(call(3).url).toBe('http://redash:5000/reset/tok456');
    const body = new URLSearchParams(call(3).body);
    expect(body.get('csrf_token')).toBe('reset-csrf');
    expect(body.get('password')).toBe('generated-password');
  });

  it('derives the email from an address-shaped login and falls back to it for an empty name', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 8, invite_link: '/invite/rel' }))
      .mockResolvedValueOnce(passwordPage())
      .mockResolvedValueOnce(redirect('/'));

    const result = await client.createUser(target, {
      ...user,
      login: 'Jane@Example.test',
      firstName: '',
      lastName: '',
      email: 'ignored@directory.example',
    });

    expect(result).toEqual({ ok: true, value: { id: '8', login: 'Jane@Example.test' } });
    expect(JSON.parse(call(0).body)).toEqual({
      name: 'Jane@Example.test',
      email: 'jane@example.test',
    });
    expect(call(1).url).toBe('http://redash:5000/invite/rel');
  });

  it('returns the product refusal for a duplicate email and redacts the password in details', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ message: 'Email already taken.' }, 400))
      .mockResolvedValueOnce(json({ message: `Password ${user.password} is too weak` }, 400));

    const duplicate = await client.createUser(target, user);
    expect(duplicate).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400: Email already taken.',
    });

    const weak = await client.createUser(target, user);
    expect(weak).toMatchObject({ ok: false, status: 400 });
    if (!weak.ok) {
      expect(weak.detail).toBe('answered 400: Password ******** is too weak');
      expect(weak.detail).not.toContain(user.password);
    }
  });

  it('reads the first message from an errors map and falls back to the status', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ errors: { email: '', name: 'is required' } }, 400))
      .mockResolvedValueOnce(json({}, 422));

    expect(await client.createUser(target, user)).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400: is required',
    });
    expect(await client.createUser(target, user)).toEqual({
      ok: false,
      status: 422,
      detail: 'answered 422',
    });
  });

  it('fails without adopting when the create answer carries no user id', async () => {
    productFetchMock.mockResolvedValueOnce(json({ invite_link: '/invite/x' }));

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: 'the product created no user record',
    });
    expect(productFetchMock).toHaveBeenCalledOnce();
  });

  it('names the created user when the reset fallback produces no link or is refused', async () => {
    productFetchMock.mockResolvedValueOnce(json({ id: 7 })).mockResolvedValueOnce(json({}));

    const noLink = await client.createUser(target, user);
    expect(noLink).toEqual({
      ok: false,
      status: 0,
      detail:
        'the product created user 7 but produced no invitation link: the product returned no password reset link',
    });

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7 }))
      .mockResolvedValueOnce(json({ message: 'forbidden' }, 403));

    const refused = await client.createUser(target, user);
    expect(refused).toEqual({
      ok: false,
      status: 403,
      detail: 'the product created user 7 but produced no invitation link: answered 403: forbidden',
    });
  });

  it('fails without adopting when the password page or form is not accepted', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(html('<html><body>no token</body></html>'));

    const noToken = await client.createUser(target, user);
    expect(noToken).toEqual({
      ok: false,
      status: 0,
      detail:
        'the product created user 7 but did not accept its password: the password page carries no CSRF token',
    });

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(html('missing', 404));

    const missingPage = await client.createUser(target, user);
    expect(missingPage).toEqual({
      ok: false,
      status: 404,
      detail:
        'the product created user 7 but did not accept its password: the password link answered 404',
    });

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(passwordPage())
      .mockResolvedValueOnce(html('<html>Password is not acceptable</html>', 200));

    const refused = await client.createUser(target, user);
    expect(refused).toEqual({
      ok: false,
      status: 422,
      detail:
        'the product created user 7 but did not accept its password: the product did not accept the password',
    });

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(passwordPage())
      .mockResolvedValueOnce(redirect(undefined));

    const noLocation = await client.createUser(target, user);
    expect(noLocation).toEqual({
      ok: false,
      status: 302,
      detail:
        'the product created user 7 but did not accept its password: the product redirected without confirming the password',
    });

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(passwordPage())
      .mockResolvedValueOnce(json({}, 503));

    const unavailable = await client.createUser(target, user);
    expect(unavailable).toEqual({
      ok: false,
      status: 503,
      detail:
        'the product created user 7 but did not accept its password: the product answered 503',
    });
  });

  it('reports transport failures and redacts the password from the link flow', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const createUnavailable = await client.createUser(target, user);
    expect(createUnavailable).toEqual({
      ok: false,
      status: 0,
      detail: 'the product could not be reached: connect ECONNREFUSED',
    });

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockRejectedValueOnce(new Error(`link failed for ${user.password}`));

    const linkUnavailable = await client.createUser(target, user);
    expect(linkUnavailable).toMatchObject({ ok: false, status: 0 });
    if (!linkUnavailable.ok) {
      expect(linkUnavailable.detail).toContain('the password link could not be read');
      expect(linkUnavailable.detail).not.toContain(user.password);
    }

    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(passwordPage())
      .mockRejectedValueOnce(new Error(`submit failed for ${user.password}`));

    const submitUnavailable = await client.createUser(target, user);
    expect(submitUnavailable).toMatchObject({ ok: false, status: 0 });
    if (!submitUnavailable.ok) {
      expect(submitUnavailable.detail).toContain('the password form could not be submitted');
      expect(submitUnavailable.detail).not.toContain(user.password);
    }
  });

  it('treats a non-JSON create answer as a missing user record', async () => {
    productFetchMock.mockResolvedValueOnce(html('<html>oops</html>'));

    expect(await client.createUser(target, user)).toEqual({
      ok: false,
      status: 0,
      detail: 'the product created no user record',
    });
  });

  it('carries the cookie set by the password page into the form submission', async () => {
    const body =
      '<html><body><form action="/invite/token" method="post"><input type="hidden" name="csrf_token" value="invite-csrf"><input type="password" name="password" value=""></form></body></html>';
    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/abc' }))
      .mockResolvedValueOnce(
        new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/html',
            'set-cookie': 'session=pre-invite; Path=/; HttpOnly',
          },
        }),
      )
      .mockResolvedValueOnce(redirect('/'));

    const result = await client.createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '7', login: 'jdoe' } });
    expect(call(2).headers.get('cookie')).toContain('session=pre-invite');
  });

  it('keeps a non-200 password-form refusal status', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, invite_link: '/invite/x' }))
      .mockResolvedValueOnce(passwordPage())
      .mockResolvedValueOnce(new Response('bad request', { status: 400 }));

    expect(await client.createUser(target, user)).toEqual({
      ok: false,
      status: 400,
      detail:
        'the product created user 7 but did not accept its password: the product did not accept the password',
    });
  });
});

describe('RedashApiClient.findUserByLogin', () => {
  it('finds an exact case-insensitive email match and reads administrator status from groups', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({
        count: 2,
        page: 1,
        page_size: 25,
        results: [
          { id: 8, email: 'jdoe2@redash.seamnex.localhost', groups: [{ id: 2, name: 'default' }] },
          {
            id: 7,
            email: 'JDOE@redash.seamnex.localhost',
            groups: [
              { id: 2, name: 'default' },
              { id: 3, name: 'viewers' },
            ],
          },
        ],
      }),
    );

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: { id: '7', admin: false } });
    expect(productFetchMock).toHaveBeenCalledTimes(1);
    const list = call(0);
    expect(list.url).toMatch(/^http:\/\/redash:5000\/api\/users\?/);
    const query = new URL(list.url);
    expect(query.searchParams.get('q')).toBe(EMAIL);
    expect(query.searchParams.get('page_size')).toBe('25');
    expect(query.searchParams.get('disabled')).toBe('false');
    expect(list.init.method).toBe('GET');
    expect(list.headers.get('authorization')).toBe('Key admin-api-key');
  });

  it('flags a row that belongs to an admin group', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({
        count: 1,
        results: [
          { id: 1, email: 'admin@redash.seamnex.localhost', groups: [{ id: 1, name: 'Admin' }] },
        ],
      }),
    );

    await expect(client.findUserByLogin(target, 'admin')).resolves.toEqual({
      ok: true,
      value: { id: '1', admin: true },
    });
  });

  it('treats unreadable or missing group information as privileged', async () => {
    productFetchMock.mockResolvedValueOnce(json({ count: 1, results: [{ id: 2, email: EMAIL }] }));
    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '2', admin: true },
    });

    productFetchMock.mockResolvedValueOnce(
      json({
        count: 1,
        results: [{ id: 3, email: EMAIL, groups: [{ id: 1, name: 'default' }, { id: 2 }] }],
      }),
    );
    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '3', admin: true },
    });
  });

  it('searches disabled users when no enabled row matches the exact email', async () => {
    productFetchMock
      .mockResolvedValueOnce(
        json({
          count: 1,
          results: [{ id: 8, email: 'jdoe2@redash.seamnex.localhost', groups: [] }],
        }),
      )
      .mockResolvedValueOnce(
        json({
          count: 1,
          results: [{ id: 9, email: EMAIL, groups: [{ id: 2, name: 'default' }] }],
        }),
      );

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: { id: '9', admin: false } });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(call(0).url).searchParams.get('disabled')).toBe('false');
    expect(new URL(call(1).url).searchParams.get('disabled')).toBe('true');
    expect(new URL(call(1).url).searchParams.get('q')).toBe(EMAIL);
  });

  it('answers null for a fuzzy substring match and does not double-derive an address login', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ count: 1, results: [{ id: 8, email: 'jdoe2@x.test' }] }))
      .mockResolvedValueOnce(json({ count: 0, results: [] }));

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });

    productFetchMock
      .mockResolvedValueOnce(json({ count: 0, results: [] }))
      .mockResolvedValueOnce(json({ count: 0, results: [] }));

    await expect(client.findUserByLogin(target, 'Jane@Example.test')).resolves.toEqual({
      ok: true,
      value: null,
    });
    const query = new URL(call(2).url);
    expect(query.searchParams.get('q')).toBe('jane@example.test');
  });

  it('stops at the enabled list when the product answers an error', async () => {
    productFetchMock.mockResolvedValueOnce(json({ message: 'boom' }, 500));

    expect(await client.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500: boom',
    });
    expect(productFetchMock).toHaveBeenCalledOnce();
  });

  it('stops when the disabled-user lookup fails', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ count: 0, results: [] }))
      .mockResolvedValueOnce(json({ message: 'boom' }, 500));

    expect(await client.findUserByLogin(target, 'jdoe')).toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500: boom',
    });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });

  it('accepts a bare array of user rows and skips rows without a usable email or id', async () => {
    productFetchMock.mockResolvedValueOnce(
      json([
        { id: 10, email: 42, groups: [] },
        { id: null, email: EMAIL, groups: [] },
        { id: '', email: EMAIL, groups: [] },
        { id: '9', email: EMAIL, groups: [] },
      ]),
    );

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: '9', admin: false },
    });
  });

  it('treats a results field that is not an array as an empty listing', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ count: 0, results: { not: 'an array' } }))
      .mockResolvedValueOnce(json({ count: 0, results: [] }));

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('RedashApiClient.resetPassword and disableUser', () => {
  it('requests a reset link and submits its form to rotate the password', async () => {
    productFetchMock
      .mockResolvedValueOnce(
        json({ reset_link: 'https://redash.seamnex.localhost:8443/reset/tok' }),
      )
      .mockResolvedValueOnce(passwordPage('reset-csrf'))
      .mockResolvedValueOnce(redirect('/'));

    const result = await client.resetPassword(target, '7', 'next-password');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(0).url).toBe('http://redash:5000/api/users/7/reset_password');
    expect(call(0).init.method).toBe('POST');
    expect(call(0).headers.get('authorization')).toBe('Key admin-api-key');
    expect(call(1).url).toBe('http://redash:5000/reset/tok');
    expect(call(2).url).toBe('http://redash:5000/reset/tok');
    expect(call(2).init.method).toBe('POST');
    const body = new URLSearchParams(call(2).body);
    expect(body.get('csrf_token')).toBe('reset-csrf');
    expect(body.get('password')).toBe('next-password');
    expect(JSON.stringify(result)).not.toContain('next-password');
  });

  it('reports a missing reset link or a refusal from the users API', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ message: 'Not found' }, 404));

    expect(await client.resetPassword(target, '7', 'next-password')).toEqual({
      ok: false,
      status: 0,
      detail: 'the product returned no password reset link',
    });
    expect(await client.resetPassword(target, '7', 'next-password')).toEqual({
      ok: false,
      status: 404,
      detail: 'answered 404: Not found',
    });
  });

  it('disables the account through the users API and accepts an empty answer', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 7, is_disabled: true }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    expect(await client.disableUser(target, '7')).toEqual({ ok: true, value: null });
    const disable = call(0);
    expect(disable.url).toBe('http://redash:5000/api/users/7/disable');
    expect(disable.init.method).toBe('POST');
    expect(disable.headers.get('authorization')).toBe('Key admin-api-key');
    expect(disable.headers.get('content-type')).toBeNull();
    expect(disable.init.body).toBeUndefined();

    expect(await client.disableUser(target, '7')).toEqual({ ok: true, value: null });
  });

  it('reports the product refusal when an account cannot be disabled', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({ message: 'You cannot disable your own account.' }, 403),
    );

    expect(await client.disableUser(target, '1')).toEqual({
      ok: false,
      status: 403,
      detail: 'answered 403: You cannot disable your own account.',
    });
  });
});

describe('RedashApiClient credential refusal and transport', () => {
  it('refuses a login pair for every verb without calling the product', async () => {
    const pair: ProductProvisioningTarget = {
      ...target,
      credential: { kind: 'password', username: 'admin', password: 'x' },
    };
    const verdicts = await Promise.all([
      client.createUser(pair, user),
      client.findUserByLogin(pair, 'jdoe'),
      client.resetPassword(pair, '7', 'next-password'),
      client.disableUser(pair, '7'),
    ]);

    for (const verdict of verdicts) {
      expect(verdict).toEqual({
        ok: false,
        status: 0,
        detail: 'this client takes an API key, and the target carried a login pair',
      });
    }
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('reports a product that cannot be reached', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    expect(await client.disableUser(target, '7')).toEqual({
      ok: false,
      status: 0,
      detail: 'the product could not be reached: connect ECONNREFUSED',
    });
  });

  it('swallows an unreadable response body and handles non-JSON error pages', async () => {
    productFetchMock.mockResolvedValueOnce({
      status: 204,
      text: () => Promise.reject(new Error('stream closed')),
    } as unknown as Response);
    await expect(client.disableUser(target, '7')).resolves.toEqual({ ok: true, value: null });

    productFetchMock.mockResolvedValueOnce(html('not json', 500));
    await expect(client.disableUser(target, '7')).resolves.toEqual({
      ok: false,
      status: 500,
      detail: 'answered 500',
    });

    productFetchMock.mockResolvedValueOnce(json(null, 400));
    await expect(client.disableUser(target, '7')).resolves.toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400',
    });
  });
});
