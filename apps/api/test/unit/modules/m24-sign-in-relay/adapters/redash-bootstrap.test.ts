import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootstrapRedashAdmin } from '../../../../../src/modules/m24-sign-in-relay/adapters/redash-bootstrap';
import type { AdminOnboardingInput } from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Onboarding — D11-02 Redash, from an empty instance to a usable administrator API key.
 *
 * The facts pinned here come from the pinned 26.9.0 image (`handlers/setup.py`,
 * `handlers/authentication.py` and `handlers/users.py`):
 *
 *   * `/setup` is an unauthenticated wizard only while no organization exists; it renders
 *     `<form name="create_account">` with a hidden `csrf_token`, and a completed installation
 *     answers `302`;
 *   * the submitted `{name, email, password, org_name}` creates the first administrator, signs
 *     them in and answers `302`, after which `/api/session` names their user id;
 *   * `GET /api/users/:id` returns the administrator's `api_key` only to an administrator or the
 *     owner;
 *   * once setup is complete the only safe recovery is signing in with a password an earlier
 *     attempt stored (`adminPasswordIsNew === false`).
 */

const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));

vi.mock('../../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const input: AdminOnboardingInput = {
  origin: 'http://redash:5000',
  publicOrigin: 'https://redash.seamnex.localhost:8443',
  adminPassword: 'generated-admin-password',
  adminPasswordIsNew: true,
  siteName: 'redash',
};

const stored: AdminOnboardingInput = {
  ...input,
  adminPassword: 'stored-admin-password',
  adminPasswordIsNew: false,
};

const options = { timeoutMs: 1_000 };
const ADMIN_EMAIL = 'admin@redash.seamnex.localhost';

const SETUP_PAGE = `<html><body>
<form action="/setup" method="post" name="create_account">
  <input type="hidden" name="csrf_token" value="setup-csrf" />
  <input type="text" name="name" value="">
  <input type="text" name="email" value="">
  <input type="password" name="password" value="">
  <input type="text" name="org_name" value="">
</form>
</body></html>`;

const LOGIN_PAGE = `<html><body>
<form action="/login" method="post" name="login">
  <input type="hidden" name="csrf_token" value="login-csrf" />
  <input type="text" name="email" value="">
  <input type="password" name="password" value="">
</form>
</body></html>`;

const PRE_SETUP_COOKIE = 'session=pre-setup; Path=/; HttpOnly';
const ADMIN_SESSION_COOKIE = 'session=admin-signed-in; Path=/; HttpOnly';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function html(body: string, status = 200, cookies: readonly string[] = []): Response {
  const headers = new Headers({ 'content-type': 'text/html' });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response(body, { status, headers });
}

function redirect(location: string, status = 302, cookies: readonly string[] = []): Response {
  const headers = new Headers({ location });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return new Response('', { status, headers });
}

function call(index: number): {
  url: string;
  init: RequestInit;
  headers: Headers;
  body: string;
} {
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

afterEach(() => {
  productFetchMock.mockReset();
});

describe('bootstrapRedashAdmin on a fresh instance', () => {
  it('completes setup with the stored break-glass password and reads the administrator API key', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE, 200, [PRE_SETUP_COOKIE]))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(json({ id: 1, email: ADMIN_EMAIL, api_key: 'redash-admin-key' }));

    const result = await bootstrapRedashAdmin(input, options);

    expect(result).toEqual({
      ok: true,
      token: 'redash-admin-key',
      adminEmail: ADMIN_EMAIL,
    });
    expect(JSON.stringify(result)).not.toContain(input.adminPassword);

    const setupGet = call(0);
    expect(setupGet.url).toBe('http://redash:5000/setup');
    expect(setupGet.init.method).toBe('GET');
    expect(setupGet.headers.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(setupGet.headers.get('x-forwarded-proto')).toBe('https');
    expect(setupGet.headers.get('accept')).toBe('text/html');
    expect(setupGet.headers.get('cookie')).toBeNull();

    const setupPost = call(1);
    expect(setupPost.url).toBe('http://redash:5000/setup');
    expect(setupPost.init.method).toBe('POST');
    const body = new URLSearchParams(setupPost.body);
    expect(body.get('csrf_token')).toBe('setup-csrf');
    expect(body.get('name')).toBe('Seamnex Administrator');
    expect(body.get('email')).toBe(ADMIN_EMAIL);
    expect(body.get('password')).toBe(input.adminPassword);
    expect(body.get('org_name')).toBe('redash');
    expect(setupPost.headers.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(setupPost.headers.get('x-forwarded-proto')).toBe('https');
    expect(setupPost.headers.get('accept')).toBe('text/html');
    expect(setupPost.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(setupPost.headers.get('origin')).toBe(input.publicOrigin);
    expect(setupPost.headers.get('referer')).toBe(`${input.publicOrigin}/setup`);
    expect(setupPost.headers.get('cookie')).toBe('session=pre-setup');

    const sessionGet = call(2);
    expect(sessionGet.url).toBe('http://redash:5000/api/session');
    expect(sessionGet.init.method).toBe('GET');
    expect(sessionGet.headers.get('accept')).toBe('application/json');
    expect(sessionGet.headers.get('cookie')).toBe('session=admin-signed-in');

    const userGet = call(3);
    expect(userGet.url).toBe('http://redash:5000/api/users/1');
    expect(userGet.init.method).toBe('GET');
    expect(userGet.headers.get('accept')).toBe('application/json');
    expect(userGet.headers.get('cookie')).toBe('session=admin-signed-in');
  });
});

describe('bootstrapRedashAdmin on an instance that is already set up', () => {
  it('refuses to submit a freshly generated password', async () => {
    productFetchMock.mockResolvedValueOnce(redirect('/'));

    const result = await bootstrapRedashAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'admin_exists' });
    if (!result.ok) expect(result.detail).toContain('already has an administrator');
    expect(productFetchMock).toHaveBeenCalledOnce();
  });

  it('signs in with the stored password and recovers the API key', async () => {
    productFetchMock
      .mockResolvedValueOnce(redirect('/'))
      .mockResolvedValueOnce(html(LOGIN_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(json({ id: 1, email: ADMIN_EMAIL, api_key: 'redash-stored-key' }));

    const result = await bootstrapRedashAdmin(stored, options);

    expect(result).toEqual({
      ok: true,
      token: 'redash-stored-key',
      adminEmail: ADMIN_EMAIL,
    });
    expect(call(1).url).toBe('http://redash:5000/login');
    expect(call(1).init.method).toBe('GET');
    const loginPost = call(2);
    expect(loginPost.url).toBe('http://redash:5000/login');
    expect(loginPost.init.method).toBe('POST');
    const body = new URLSearchParams(loginPost.body);
    expect(body.get('csrf_token')).toBe('login-csrf');
    expect(body.get('email')).toBe(ADMIN_EMAIL);
    expect(body.get('password')).toBe('stored-admin-password');
    expect(loginPost.headers.get('origin')).toBe(input.publicOrigin);
    expect(loginPost.headers.get('referer')).toBe(`${input.publicOrigin}/login`);
    expect(call(3).url).toBe('http://redash:5000/api/session');
    expect(call(4).url).toBe('http://redash:5000/api/users/1');
  });

  it('treats a refused stored password as a verdict, not a retry', async () => {
    productFetchMock
      .mockResolvedValueOnce(redirect('/'))
      .mockResolvedValueOnce(html(LOGIN_PAGE))
      .mockResolvedValueOnce(html(LOGIN_PAGE));

    const result = await bootstrapRedashAdmin(stored, options);

    expect(result).toEqual({
      ok: false,
      reason: 'credential_rejected',
      detail: 'the product refused the administrator password the platform stored',
    });
    expect(productFetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('bootstrapRedashAdmin when setup completes between the calls', () => {
  it('does not submit a freshly generated password after a refused setup', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(json({ message: 'Setup has already been completed.' }, 400))
      .mockResolvedValueOnce(redirect('/'));

    const result = await bootstrapRedashAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'admin_exists' });
    expect(productFetchMock).toHaveBeenCalledTimes(3);
    expect(call(2).url).toBe('http://redash:5000/setup');
  });

  it('falls back to the stored password after another process completed setup', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(json({ message: 'Setup has already been completed.' }, 400))
      .mockResolvedValueOnce(redirect('/'))
      .mockResolvedValueOnce(html(LOGIN_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(json({ id: 1, email: ADMIN_EMAIL, api_key: 'redash-after-race' }));

    const result = await bootstrapRedashAdmin(stored, options);

    expect(result).toEqual({
      ok: true,
      token: 'redash-after-race',
      adminEmail: ADMIN_EMAIL,
    });
    expect(call(2).url).toBe('http://redash:5000/setup');
    expect(call(3).url).toBe('http://redash:5000/login');
  });

  it('reports the original setup refusal when the product is still unconfigured', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(json({ message: 'setup refused' }, 400))
      .mockResolvedValueOnce(html(SETUP_PAGE));

    const result = await bootstrapRedashAdmin(input, options);

    expect(result).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product refused the setup (answered 400)',
    });
    expect(productFetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('bootstrapRedashAdmin setup page and form failures', () => {
  it('reports an unavailable setup page or product status as product_unavailable', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ message: 'down' }, 503))
      .mockResolvedValueOnce(json({ message: 'slow down' }, 429));

    const serverError = await bootstrapRedashAdmin(input, options);
    expect(serverError).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 503',
    });

    const rateLimited = await bootstrapRedashAdmin(input, options);
    expect(rateLimited).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 429',
    });
  });

  it('reports a setup page without its form or token as form_changed', async () => {
    productFetchMock
      .mockResolvedValueOnce(html('<html>moved</html>'))
      .mockResolvedValueOnce(
        html(
          SETUP_PAGE.replace('<input type="hidden" name="csrf_token" value="setup-csrf" />', ''),
        ),
      )
      .mockResolvedValueOnce(html('missing', 404));

    for (const expected of [
      {
        ok: false,
        reason: 'form_changed',
        detail: 'the setup page no longer carries its form and a CSRF token',
      },
      {
        ok: false,
        reason: 'form_changed',
        detail: 'the setup page no longer carries its form and a CSRF token',
      },
      { ok: false, reason: 'form_changed', detail: 'the setup page answered 404' },
    ]) {
      expect(await bootstrapRedashAdmin(input, options)).toEqual(expected);
    }
  });

  it('reports a refused setup form status and an unreachable product', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(json({ message: 'unsupported' }, 415))
      .mockResolvedValueOnce(html(SETUP_PAGE));

    const refused = await bootstrapRedashAdmin(input, options);
    expect(refused).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product refused the setup (answered 415)',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(json({ message: 'down' }, 500));

    const unavailable = await bootstrapRedashAdmin(input, options);
    expect(unavailable).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 500',
    });
    // A 5xx on the POST is a product verdict, not a race: it is not re-read.
    expect(productFetchMock).toHaveBeenCalledTimes(5);
  });

  it('reports transport failures and redacts the generated password from submitted-form errors', async () => {
    productFetchMock
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockRejectedValueOnce('connection reset')
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockRejectedValueOnce(new Error(`submit failed for ${input.adminPassword}`));

    const onGet = await bootstrapRedashAdmin(input, options);
    expect(onGet).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!onGet.ok) expect(onGet.detail).toContain('connect ECONNREFUSED');

    const nonError = await bootstrapRedashAdmin(input, options);
    expect(nonError).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!nonError.ok) expect(nonError.detail).toContain('connection reset');

    const onPost = await bootstrapRedashAdmin(input, options);
    expect(onPost).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!onPost.ok) {
      expect(onPost.detail).toContain('the setup form could not be submitted');
      expect(onPost.detail).toContain('********');
      expect(onPost.detail).not.toContain(input.adminPassword);
    }
  });
});

describe('bootstrapRedashAdmin failures after setup', () => {
  it('reports a session probe that fails or answers without a usable user', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ message: 'down' }, 503));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 503',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ message: "Couldn't find resource." }, 404));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product completed setup without a usable session',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(html('<html>oops</html>'));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product completed setup without a usable session',
    });
  });

  it('refuses a session that belongs to a different account', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: 'someone@redash.seamnex.localhost' } }));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product completed setup for a different account than the one requested',
    });
  });

  it('reports a failed or mismatched administrator user read', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(json({ message: 'boom' }, 500));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 500',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(json({ message: 'forbidden' }, 403));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the administrator account answered 403',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(
        json({ id: 1, email: 'other@redash.seamnex.localhost', api_key: 'x' }),
      );

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product returned a different account',
    });
  });

  it('reports a missing API key and an unreachable user resource', async () => {
    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(json({ id: 1, email: ADMIN_EMAIL }));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the administrator account carries no API key',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockResolvedValueOnce(html('<html>oops</html>'));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the administrator account carries no API key',
    });

    productFetchMock
      .mockResolvedValueOnce(html(SETUP_PAGE))
      .mockResolvedValueOnce(redirect('/', 302, [ADMIN_SESSION_COOKIE]))
      .mockResolvedValueOnce(json({ user: { id: 1, email: ADMIN_EMAIL } }))
      .mockRejectedValueOnce(new Error('socket hang up'));

    expect(await bootstrapRedashAdmin(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the administrator account could not be read: socket hang up',
    });
  });
});
