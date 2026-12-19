import { describe, expect, it, vi } from 'vitest';
import {
  redashCsrfToken,
  redashEmail,
  redashLogin,
} from '../../../../src/modules/m24-sign-in-relay/adapters/redash-login';
import { loginAdapterFor } from '../../../../src/modules/m24-sign-in-relay/login-adapter';
import type {
  DriverOptions,
  ProductLoginInput,
} from '../../../../src/modules/m24-sign-in-relay/product-login.driver';
import type { SessionVerifyInput } from '../../../../src/modules/m24-sign-in-relay/login-adapter';

/**
 * ADR-BE-22 — D11-02 Redash 26.9.0, driven through its own login form.
 *
 * The facts below were read from the pinned 26.9.0 image (`templates/login.html` and
 * `handlers/authentication.py`):
 *
 *   * `/login` renders `<form name="login">` with a hidden `csrf_token`, `email` and `password`;
 *   * a wrong password and a disabled account both re-render the form with `200`, while a
 *     successful sign-in answers `302` and sets the `session` cookie;
 *   * unauthenticated `/api/session` answers `404` (Redash's API unauthorised handler), while a
 *     signed-in session answers `200 {user: {id, email, …}}`;
 *   * the account is addressed by email, so the relay submits `<login>@<public host>`.
 */

const input: ProductLoginInput = {
  origin: 'http://redash:5000',
  publicOrigin: 'https://redash.seamnex.localhost:8443',
  username: 'jdoe',
  credential: 'correct-horse-battery-staple',
};

const EXPECTED_EMAIL = 'jdoe@redash.seamnex.localhost';

const LOGIN_PAGE = `<html><body>
<form action="/login" method="post" name="login">
  <input type="hidden" name="csrf_token" value="csrf-1" />
  <input type="text" name="email" value="" />
  <input type="password" name="password" value="" />
  <input type="checkbox" name="remember" value="y" />
</form>
</body></html>`;

const PRE_AUTH_COOKIE = 'session=pre-auth; Path=/; HttpOnly';
const SESSION_COOKIE = 'session=signed-in; Path=/; HttpOnly; SameSite=Lax';

function respond(init: {
  status: number;
  body?: string;
  location?: string;
  cookies?: readonly string[];
}): Response {
  const headers = new Headers();
  if (init.location !== undefined) headers.set('location', init.location);
  for (const cookie of init.cookies ?? []) headers.append('set-cookie', cookie);
  return new Response(init.body ?? '', { status: init.status, headers });
}

type Route = (request: { url: string; method: string; body: string | null }) => Response;

function driver(
  routes: Route[],
  options: Partial<DriverOptions> = {},
): DriverOptions & {
  fetch: ReturnType<typeof vi.fn>;
} {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body =
      init?.body instanceof URLSearchParams
        ? init.body.toString()
        : typeof init?.body === 'string'
          ? init.body
          : null;
    const route = routes.shift();
    if (route === undefined) {
      throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${String(url)}`);
    }
    return route({ url: String(url), method: init?.method ?? 'GET', body });
  });
  return { timeoutMs: 1_000, ...options, fetch: fetch as unknown } as DriverOptions & {
    fetch: ReturnType<typeof vi.fn>;
  };
}

function verifyInput(cookies: readonly string[]): SessionVerifyInput {
  return {
    origin: input.origin,
    publicOrigin: input.publicOrigin,
    username: input.username,
    cookies,
  };
}

function sessionBody(email: string, id: number | string = 3): string {
  return JSON.stringify({
    user: { id, email, name: 'Jane Doe', groups: [], permissions: ['view_query'] },
    messages: [],
    org_slug: 'default',
  });
}

describe('redashEmail', () => {
  it('derives the product-local address from the public host', () => {
    expect(redashEmail('jdoe', 'https://redash.seamnex.localhost:8443')).toBe(
      'jdoe@redash.seamnex.localhost',
    );
  });

  it('keeps an address that already carries a domain, trimmed and lower-cased', () => {
    expect(redashEmail('  Jane@Example.Test ', 'https://redash.seamnex.localhost:8443')).toBe(
      'jane@example.test',
    );
  });
});

describe('redashCsrfToken', () => {
  it('reads the hidden csrf_token input in either attribute order', () => {
    expect(redashCsrfToken(LOGIN_PAGE)).toBe('csrf-1');
    expect(redashCsrfToken('<input value="csrf-2" name="csrf_token" type="hidden">')).toBe(
      'csrf-2',
    );
  });

  it('answers null when the input is missing or carries no value', () => {
    expect(redashCsrfToken('<form name="login"></form>')).toBeNull();
    expect(redashCsrfToken('<input type="hidden" name="csrf_token" value="">')).toBeNull();
  });
});

describe('redashLogin.signIn', () => {
  it('reads the token, submits the form and confirms the session through /api/session', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE, cookies: [PRE_AUTH_COOKIE] }),
      () =>
        respond({
          status: 302,
          location: 'https://redash.seamnex.localhost:8443/',
          cookies: [SESSION_COOKIE],
        }),
      () => respond({ status: 200, body: sessionBody(EXPECTED_EMAIL) }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: [SESSION_COOKIE] });
    expect(JSON.stringify(result)).not.toContain(input.credential);

    const first = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(String(first[0])).toBe('http://redash:5000/login');
    expect(first[1].method).toBe('GET');
    const getHeaders = new Headers(first[1].headers);
    expect(getHeaders.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(getHeaders.get('x-forwarded-proto')).toBe('https');
    expect(getHeaders.get('accept')).toBe('text/html');
    expect(getHeaders.get('cookie')).toBeNull();

    const post = options.fetch.mock.calls[1] as [string, RequestInit];
    expect(String(post[0])).toBe('http://redash:5000/login');
    expect(post[1].method).toBe('POST');
    const body = post[1].body as URLSearchParams;
    expect(body.get('csrf_token')).toBe('csrf-1');
    expect(body.get('email')).toBe(EXPECTED_EMAIL);
    expect(body.get('password')).toBe(input.credential);
    expect(body.has('remember')).toBe(false);
    const postHeaders = new Headers(post[1].headers);
    expect(postHeaders.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(postHeaders.get('x-forwarded-proto')).toBe('https');
    expect(postHeaders.get('origin')).toBe(input.publicOrigin);
    expect(postHeaders.get('referer')).toBe(`${input.publicOrigin}/login`);
    expect(postHeaders.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(postHeaders.get('cookie')).toBe('session=pre-auth');

    const session = options.fetch.mock.calls[2] as [string, RequestInit];
    expect(String(session[0])).toBe('http://redash:5000/api/session');
    expect(session[1].method).toBe('GET');
    const sessionHeaders = new Headers(session[1].headers);
    expect(sessionHeaders.get('accept')).toBe('application/json');
    expect(sessionHeaders.get('cookie')).toBe('session=signed-in');
  });

  it('submits an address-shaped login lower-cased and unchanged', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
      () => respond({ status: 200, body: sessionBody('jane@example.test') }),
    ]);

    const result = await redashLogin.signIn({ ...input, username: 'Jane@Example.test' }, options);

    expect(result.ok).toBe(true);
    const body = (options.fetch.mock.calls[1] as [string, RequestInit])[1].body as URLSearchParams;
    expect(body.get('email')).toBe('jane@example.test');
  });

  it('reports a refused password or disabled account as credential_rejected with one attempt', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 200,
          body: `${LOGIN_PAGE}<p>Wrong email or password.</p>`,
        }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    expect(options.fetch).toHaveBeenCalledTimes(2);
  });

  it('reports a redirect back to /login as credential_rejected', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 302, location: '/login' }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    expect(options.fetch).toHaveBeenCalledTimes(2);
  });

  it('reports a sign-in redirected to /setup as form_changed', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 302, location: '/setup' }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
  });

  it('retries once with a fresh form token when the product rejects a stale CSRF token', async () => {
    const refreshed = LOGIN_PAGE.replace('csrf-1', 'csrf-2');
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 400,
          body: `${LOGIN_PAGE}<p>CSRF token is missing or expired.</p>`,
        }),
      () => respond({ status: 200, body: refreshed }),
      () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
      () => respond({ status: 200, body: sessionBody(EXPECTED_EMAIL) }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: [SESSION_COOKIE] });
    expect(options.fetch).toHaveBeenCalledTimes(5);
    const retry = (options.fetch.mock.calls[3] as [string, RequestInit])[1].body as URLSearchParams;
    expect(retry.get('csrf_token')).toBe('csrf-2');
  });

  it('reports csrf_stale when the product rejects the token twice', async () => {
    const csrfBody = `${LOGIN_PAGE}<p>CSRF token is missing or expired.</p>`;
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 400, body: csrfBody }),
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 400, body: csrfBody }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'csrf_stale' });
    expect(options.fetch).toHaveBeenCalledTimes(4);
  });

  it('refuses a human challenge instead of automating it', async () => {
    const onForm = driver([
      () =>
        respond({
          status: 200,
          body: `${LOGIN_PAGE}<div class="g-recaptcha" data-sitekey="x"></div>`,
        }),
    ]);
    expect(await redashLogin.signIn(input, onForm)).toMatchObject({
      ok: false,
      reason: 'human_challenge',
    });
    expect(onForm.fetch).toHaveBeenCalledTimes(1);

    const onPost = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 200, body: `${LOGIN_PAGE}<input name="otp">` }),
    ]);
    expect(await redashLogin.signIn(input, onPost)).toMatchObject({
      ok: false,
      reason: 'human_challenge',
    });
    expect(onPost.fetch).toHaveBeenCalledTimes(2);

    const onRejectedPost = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 400,
          body: `${LOGIN_PAGE}<div class="h-captcha" data-sitekey="y"></div>`,
        }),
    ]);
    expect(await redashLogin.signIn(input, onRejectedPost)).toMatchObject({
      ok: false,
      reason: 'human_challenge',
    });
  });

  it('reports form_changed when the form, token or answer shape is unexpected', async () => {
    const withoutForm = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: '<html>moved</html>' })]),
    );
    expect(withoutForm).toMatchObject({ ok: false, reason: 'form_changed' });

    const withoutToken = await redashLogin.signIn(
      input,
      driver([
        () =>
          respond({
            status: 200,
            body: LOGIN_PAGE.replace(
              '<input type="hidden" name="csrf_token" value="csrf-1" />',
              '',
            ),
          }),
      ]),
    );
    expect(withoutToken).toMatchObject({ ok: false, reason: 'form_changed' });

    const empty = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: '' })]),
    );
    expect(empty).toMatchObject({ ok: false, reason: 'form_changed' });
    if (!empty.ok) expect(empty.detail).toContain('empty body');

    const redirect = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 302, location: '/login' })]),
    );
    expect(redirect).toMatchObject({ ok: false, reason: 'form_changed' });

    const unexpectedPage = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 404, body: 'missing' })]),
    );
    expect(unexpectedPage).toMatchObject({ ok: false, reason: 'form_changed' });

    const unknownPost = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 200, body: '<html><body>interstitial</body></html>' }),
      ]),
    );
    expect(unknownPost).toMatchObject({ ok: false, reason: 'form_changed' });

    const unknownRefusal = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 400, body: '<html><body>bad request</body></html>' }),
      ]),
    );
    expect(unknownRefusal).toMatchObject({ ok: false, reason: 'form_changed' });
  });

  it('reports 400 and 422 login-form answers as credential_rejected', async () => {
    for (const status of [400, 422]) {
      const options = driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status, body: LOGIN_PAGE }),
      ]);
      const result = await redashLogin.signIn(input, options);
      expect(result, String(status)).toMatchObject({
        ok: false,
        reason: 'credential_rejected',
      });
    }
  });

  it('reports 401 and 403 answers as credential_rejected', async () => {
    for (const status of [401, 403]) {
      const options = driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status, body: 'denied' }),
      ]);
      const result = await redashLogin.signIn(input, options);
      expect(result, String(status)).toMatchObject({
        ok: false,
        reason: 'credential_rejected',
      });
    }
  });

  it('reports product failures as product_unavailable', async () => {
    const unavailablePage = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 503, body: 'down' })]),
    );
    expect(unavailablePage).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const rateLimitedPage = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 429, body: 'slow down' })]),
    );
    expect(rateLimitedPage).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const unavailablePost = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 502, body: 'bad gateway' }),
      ]),
    );
    expect(unavailablePost).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const missingLocation = await redashLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: LOGIN_PAGE }), () => respond({ status: 302 })]),
    );
    expect(missingLocation).toMatchObject({ ok: false, reason: 'product_unavailable' });
  });

  it('reports transport failures as product_unavailable', async () => {
    const onGet = driver([]);
    onGet.fetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const getResult = await redashLogin.signIn(input, onGet);
    expect(getResult).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!getResult.ok) expect(getResult.detail).toContain('ECONNREFUSED');

    const onPost = driver([() => respond({ status: 200, body: LOGIN_PAGE })]);
    onPost.fetch.mockRejectedValueOnce(new Error('socket hang up'));
    const postResult = await redashLogin.signIn(input, onPost);
    expect(postResult).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!postResult.ok) expect(postResult.detail).toContain('socket hang up');
  });

  it('requires /api/session to confirm the signed-in account and answer with a user record', async () => {
    const unauthenticated = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
        () => respond({ status: 404, body: '{"message":"Couldn\'t find resource."}' }),
      ]),
    );
    expect(unauthenticated).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const mismatch = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
        () =>
          respond({
            status: 200,
            body: sessionBody('someone@redash.seamnex.localhost'),
          }),
      ]),
    );
    expect(mismatch).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const malformed = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
        () => respond({ status: 200, body: JSON.stringify({ user: {} }) }),
      ]),
    );
    expect(malformed).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const nonJson = await redashLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
        () => respond({ status: 200, body: '<html>oops</html>' }),
      ]),
    );
    expect(nonJson).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
  });

  it('reports a failing session probe as product_unavailable', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 302, location: '/', cookies: [SESSION_COOKIE] }),
      () => respond({ status: 503, body: 'down' }),
    ]);

    const result = await redashLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
  });
});

describe('redashLogin.verify', () => {
  it('needs a cookie before asking the product', async () => {
    const fetch = vi.fn();
    const result = await redashLogin.verify(verifyInput([]), {
      timeoutMs: 1_000,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    expect(result).toEqual({ ok: false, reason: 'session_unconfirmed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts a session whose /api/session answers the expected account', async () => {
    const options = driver([
      () => respond({ status: 200, body: sessionBody(EXPECTED_EMAIL.toUpperCase()) }),
    ]);

    const result = await redashLogin.verify(verifyInput([SESSION_COOKIE]), options);

    expect(result).toEqual({
      ok: true,
      cookies: [SESSION_COOKIE],
    });
    const [url, init] = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('http://redash:5000/api/session');
    expect(init.method).toBe('GET');
    const headers = new Headers(init.headers);
    expect(headers.get('host')).toBe('redash.seamnex.localhost:8443');
    expect(headers.get('x-forwarded-proto')).toBe('https');
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('cookie')).toBe('session=signed-in');
  });

  it('rejects a session the product no longer recognises', async () => {
    for (const status of [401, 403, 404]) {
      const result = await redashLogin.verify(
        verifyInput([SESSION_COOKIE]),
        driver([() => respond({ status, body: 'unauthenticated' })]),
      );
      expect(result, String(status)).toEqual({ ok: false, reason: 'credential_rejected' });
    }
  });

  it('reports a different account, malformed answer or missing user as session_unconfirmed', async () => {
    const mismatch = await redashLogin.verify(
      verifyInput([SESSION_COOKIE]),
      driver([() => respond({ status: 200, body: sessionBody('other@redash.seamnex.localhost') })]),
    );
    expect(mismatch).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const nonJson = await redashLogin.verify(
      verifyInput([SESSION_COOKIE]),
      driver([() => respond({ status: 200, body: '<html>oops</html>' })]),
    );
    expect(nonJson).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const noId = await redashLogin.verify(
      verifyInput([SESSION_COOKIE]),
      driver([
        () => respond({ status: 200, body: JSON.stringify({ user: { email: EXPECTED_EMAIL } }) }),
      ]),
    );
    expect(noId).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const unexpected = await redashLogin.verify(
      verifyInput([SESSION_COOKIE]),
      driver([() => respond({ status: 202, body: '' })]),
    );
    expect(unexpected).toEqual({ ok: false, reason: 'session_unconfirmed' });
  });

  it('reports a failing product or transport as product_unavailable', async () => {
    const serverError = await redashLogin.verify(
      verifyInput([SESSION_COOKIE]),
      driver([() => respond({ status: 503, body: 'down' })]),
    );
    expect(serverError).toEqual({ ok: false, reason: 'product_unavailable' });

    const fetch = vi.fn(async () => {
      throw new Error('timeout');
    });
    const unavailable = await redashLogin.verify(verifyInput([SESSION_COOKIE]), {
      timeoutMs: 1_000,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    expect(unavailable).toEqual({ ok: false, reason: 'product_unavailable' });
  });
});

describe('loginAdapterFor', () => {
  it('maps D11-02 to the Redash adapter and rejects unrelated entries', () => {
    expect(loginAdapterFor('D11-02')?.name).toBe('redash');
    expect(loginAdapterFor('d11-02')?.name).toBe('redash');
    expect(loginAdapterFor('  D11-02 ')?.name).toBe('redash');
    expect(loginAdapterFor('D11')?.name).toBe('metabase');
    expect(loginAdapterFor('D11-01')?.name).toBe('metabase');
    expect(loginAdapterFor('D11-03')).toBeNull();
  });
});
