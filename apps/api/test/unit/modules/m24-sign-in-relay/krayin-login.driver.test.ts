import { describe, expect, it, vi } from 'vitest';
import {
  krayinEmail,
  krayinLogin,
} from '../../../../src/modules/m24-sign-in-relay/adapters/krayin-login';
import { loginAdapterFor } from '../../../../src/modules/m24-sign-in-relay/login-adapter';
import type {
  DriverOptions,
  ProductLoginInput,
} from '../../../../src/modules/m24-sign-in-relay/product-login.driver';
import type { SessionVerifyInput } from '../../../../src/modules/m24-sign-in-relay/login-adapter';

/**
 * ADR-BE-22 — D01-02 Krayin CRM 2.2.0, driven through its own Laravel admin sign-in form.
 *
 * The facts below were read from the running 2.2.0 instance (`Webkul\Admin` SessionController and
 * the rendered `/admin/login` page):
 *
 *   * the form action is an absolute URL ending `/admin/login`, with a hidden `_token`, `email`
 *     and `password` fields;
 *   * a successful submit is a `302` to `/admin/dashboard`, while a refusal or disabled account
 *     redirects back to `/admin/login`;
 *   * an authenticated `GET /admin/login` is a `302` to the dashboard, and an anonymous one is the
 *     `200` login page, which makes `verify` one cheap request;
 *   * Krayin authenticates by email, so a plain platform login is derived into the product-local
 *     address both signing in and provisioning use.
 */

const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));
vi.mock('../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const input: ProductLoginInput = {
  origin: 'http://krayin:80',
  publicOrigin: 'https://krayin-crm1.seamnex.localhost:8443',
  username: 'jdoe',
  credential: 'correct-horse-battery-staple',
};

const LOGIN_PAGE = `<html><body>
  <form method="POST" action="https://krayin-crm1.seamnex.localhost:8443/admin/login">
    <input type="hidden" name="_token" value="csrf-1" autocomplete="off">
    <input type="email" name="email" autocomplete="username">
    <input type="password" name="password" autocomplete="current-password">
  </form>
</body></html>`;

const APP_PAGE = '<html><body><div id="app">Dashboard</div></body></html>';

const XSRF_COOKIE = 'XSRF-TOKEN=signed-xsrf; path=/; secure; samesite=lax';
const LOGIN_COOKIE =
  'krayin_crm_session=signed-in; expires=Sat, 19 Dec 2026 03:00:00 GMT; path=/; secure; httponly; samesite=lax';
const SIGNED_IN_COOKIES = [XSRF_COOKIE, LOGIN_COOKIE];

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

describe('krayinEmail', () => {
  it('derives the product-local address from the public host', () => {
    expect(krayinEmail('jdoe', 'https://krayin-crm1.seamnex.localhost:8443')).toBe(
      'jdoe@krayin-crm1.seamnex.localhost',
    );
    expect(krayinEmail('  JDoe ', 'https://Krayin.Seamnex.Localhost:8443')).toBe(
      'jdoe@krayin.seamnex.localhost',
    );
  });

  it('keeps an address that already carries a domain', () => {
    expect(krayinEmail('jdoe@example.test', 'https://krayin.seamnex.localhost:8443')).toBe(
      'jdoe@example.test',
    );
  });
});

describe('krayinLogin.signIn', () => {
  it('reads the hidden token, submits the derived email, and confirms the dashboard', async () => {
    const options = driver([
      () =>
        respond({
          status: 200,
          body: LOGIN_PAGE,
          cookies: [
            'XSRF-TOKEN=pre; path=/',
            'krayin_crm_session=pre-auth; path=/; secure; httponly; samesite=lax',
          ],
        }),
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
          cookies: SIGNED_IN_COOKIES,
        }),
      () => respond({ status: 200, body: APP_PAGE }),
    ]);

    const result = await krayinLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: SIGNED_IN_COOKIES });
    expect(JSON.stringify(result)).not.toContain(input.credential);

    const first = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(String(first[0])).toBe('http://krayin:80/admin/login');
    expect(first[1].method).toBe('GET');

    const post = options.fetch.mock.calls[1] as [string, RequestInit];
    expect(String(post[0])).toBe('http://krayin:80/admin/login');
    expect(post[1].method).toBe('POST');
    const body = String(post[1].body);
    expect(body).toContain('_token=csrf-1');
    expect(body).toContain('email=jdoe%40krayin-crm1.seamnex.localhost');
    expect(body).toContain(`password=${encodeURIComponent(input.credential)}`);
    const postHeaders = new Headers(post[1].headers);
    expect(postHeaders.get('host')).toBe('krayin-crm1.seamnex.localhost:8443');
    expect(postHeaders.get('x-forwarded-proto')).toBe('https');
    expect(postHeaders.get('origin')).toBe(input.publicOrigin);
    expect(postHeaders.get('referer')).toBe(`${input.publicOrigin}/admin/login`);
    expect(postHeaders.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(postHeaders.get('cookie')).toContain('krayin_crm_session=pre-auth');

    const confirm = options.fetch.mock.calls[2] as [string, RequestInit];
    expect(String(confirm[0])).toBe('http://krayin:80/admin/dashboard');
    expect(new Headers(confirm[1].headers).get('cookie')).toContain('krayin_crm_session=signed-in');
    expect(new Headers(confirm[1].headers).get('x-forwarded-proto')).toBe('https');
  });

  it('leaves an address-shaped login unchanged in the form body', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
          cookies: SIGNED_IN_COOKIES,
        }),
      () => respond({ status: 200, body: APP_PAGE }),
    ]);

    const result = await krayinLogin.signIn({ ...input, username: 'Person@Example.test' }, options);

    expect(result.ok).toBe(true);
    const body = String((options.fetch.mock.calls[1] as [string, RequestInit])[1].body);
    expect(body).toContain('email=person%40example.test');
  });

  it('refuses a login-route redirect on the first GET without submitting credentials', async () => {
    const options = driver([
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
        }),
    ]);

    const result = await krayinLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
    expect(options.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([503, 404])(
    'reports the product unavailable when the form answers %s',
    async (status) => {
      const options = driver([() => respond({ status, body: 'nope' })]);

      const result = await krayinLogin.signIn(input, options);

      expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    },
  );

  it('reports a transport failure as product_unavailable', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const options = { timeoutMs: 1_000, fetch } as unknown as DriverOptions;

    const result = await krayinLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!result.ok) expect(result.detail).toContain('ECONNREFUSED');
  });

  it('reads the token input when its value attribute comes before its name', async () => {
    const reordered = LOGIN_PAGE.replace(
      '<input type="hidden" name="_token" value="csrf-1" autocomplete="off">',
      '<input value="csrf-2" type="hidden" name="_token" autocomplete="off">',
    );
    const options = driver([
      () => respond({ status: 200, body: reordered }),
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
          cookies: SIGNED_IN_COOKIES,
        }),
      () => respond({ status: 200, body: APP_PAGE }),
    ]);

    const result = await krayinLogin.signIn(input, options);

    expect(result.ok).toBe(true);
    const post = options.fetch.mock.calls[1] as [string, RequestInit];
    expect(String(post[1].body)).toContain('_token=csrf-2');
  });

  it('uses the default product fetch when the options omit one', async () => {
    productFetchMock.mockReset();
    productFetchMock
      .mockResolvedValueOnce(respond({ status: 200, body: LOGIN_PAGE }))
      .mockResolvedValueOnce(
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
          cookies: SIGNED_IN_COOKIES,
        }),
      )
      .mockResolvedValueOnce(respond({ status: 200, body: APP_PAGE }));

    const result = await krayinLogin.signIn(input, { timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    expect(productFetchMock).toHaveBeenCalledTimes(3);
    productFetchMock.mockReset();
  });

  it('reports submit failures, missing redirect locations and confirmation failures', async () => {
    const submitFailure = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => {
          throw new Error('submit socket closed');
        },
      ]),
    );
    expect(submitFailure).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!submitFailure.ok) expect(submitFailure.detail).toContain('submit socket closed');

    const readFailure = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => {
          throw new Error('read failed');
        },
      ]),
    );
    expect(readFailure).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const nowhere = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => respond({ status: 302 }),
      ]),
    );
    expect(nowhere).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
    if (!nowhere.ok) expect(nowhere.detail).toContain('nowhere');

    const challenge = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => respond({ status: 200, body: `${APP_PAGE}<div class="g-recaptcha"></div>` }),
      ]),
    );
    expect(challenge).toMatchObject({ ok: false, reason: 'human_challenge' });
  });

  it('reports form_changed when the login page has no form or token', async () => {
    const withoutForm = driver([() => respond({ status: 200, body: '<html>moved</html>' })]);
    const noFormResult = await krayinLogin.signIn(input, withoutForm);
    expect(noFormResult).toMatchObject({ ok: false, reason: 'form_changed' });

    const empty = driver([() => respond({ status: 200, body: '' })]);
    const emptyResult = await krayinLogin.signIn(input, empty);
    expect(emptyResult).toMatchObject({ ok: false, reason: 'form_changed' });
    if (!emptyResult.ok) expect(emptyResult.detail).toContain('empty body');

    const withoutToken = driver([
      () =>
        respond({
          status: 200,
          body: LOGIN_PAGE.replace(
            '<input type="hidden" name="_token" value="csrf-1" autocomplete="off">',
            '',
          ),
        }),
    ]);
    const tokenResult = await krayinLogin.signIn(input, withoutToken);
    expect(tokenResult).toMatchObject({ ok: false, reason: 'form_changed' });
  });

  it('refuses a human challenge rather than automating it', async () => {
    const options = driver([
      () =>
        respond({
          status: 200,
          body: `${LOGIN_PAGE}<div class="g-recaptcha" data-sitekey="x"></div>`,
        }),
    ]);

    const result = await krayinLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'human_challenge' });
    expect(options.fetch).toHaveBeenCalledTimes(1);
  });

  it('reports credential_rejected on a redirect back to login, with a single attempt', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/login',
        }),
    ]);

    const result = await krayinLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    expect(options.fetch).toHaveBeenCalledTimes(2);
  });

  it('treats a non-redirect POST, a server error, or a redirect without location as failures', async () => {
    const nonRedirect = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 200, body: 'unexpected' }),
      ]),
    );
    expect(nonRedirect).toMatchObject({ ok: false, reason: 'form_changed' });

    const serverError = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 500, body: 'oops' }),
      ]),
    );
    expect(serverError).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const missingLocation = await krayinLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: LOGIN_PAGE }), () => respond({ status: 302 })]),
    );
    expect(missingLocation).toMatchObject({ ok: false, reason: 'product_unavailable' });
  });

  it('follows intermediate redirects and accepts the landing application page', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
          cookies: SIGNED_IN_COOKIES,
        }),
      () =>
        respond({
          status: 302,
          location: '/admin/dashboard?welcome=1',
        }),
      () => respond({ status: 200, body: APP_PAGE }),
    ]);

    const result = await krayinLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: SIGNED_IN_COOKIES });
    expect(String((options.fetch.mock.calls[2] as [string, RequestInit])[0])).toBe(
      'http://krayin:80/admin/dashboard',
    );
    expect(String((options.fetch.mock.calls[3] as [string, RequestInit])[0])).toBe(
      'http://krayin:80/admin/dashboard?welcome=1',
    );
  });

  it('fails closed when confirmation loops, returns to login, or still shows the form', async () => {
    const loop = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => respond({ status: 302, location: '/admin/dashboard?2' }),
        () => respond({ status: 302, location: '/admin/dashboard?3' }),
        () => respond({ status: 302, location: '/admin/dashboard?4' }),
        () => respond({ status: 302, location: '/admin/dashboard?5' }),
      ]),
    );
    expect(loop).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const backToLogin = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => respond({ status: 302, location: '/admin/login' }),
      ]),
    );
    expect(backToLogin).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const formAgain = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => respond({ status: 200, body: LOGIN_PAGE }),
      ]),
    );
    expect(formAgain).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const serverError = await krayinLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/admin/dashboard' }),
        () => respond({ status: 500, body: 'oops' }),
      ]),
    );
    expect(serverError).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
  });
});

describe('krayinLogin.verify', () => {
  it('needs a cookie before asking the product', async () => {
    productFetchMock.mockReset();

    const result = await krayinLogin.verify(verifyInput([]), { timeoutMs: 1_000 });

    expect(result).toEqual({ ok: false, reason: 'session_unconfirmed' });
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('accepts a session the product redirects away from its login route', async () => {
    const options = driver([
      () =>
        respond({
          status: 302,
          location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
        }),
    ]);

    const result = await krayinLogin.verify(
      verifyInput(['krayin_crm_session=signed-in; path=/; secure']),
      options,
    );

    expect(result).toEqual({
      ok: true,
      cookies: ['krayin_crm_session=signed-in; path=/; secure'],
    });
    const [url, init] = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('http://krayin:80/admin/login');
    expect(new Headers(init.headers).get('host')).toBe('krayin-crm1.seamnex.localhost:8443');
    expect(new Headers(init.headers).get('cookie')).toBe('krayin_crm_session=signed-in');
  });

  it('rejects a stale session, a product error, and a transport failure', async () => {
    const stale = await krayinLogin.verify(
      verifyInput(['krayin_crm_session=stale; path=/']),
      driver([() => respond({ status: 200, body: LOGIN_PAGE })]),
    );
    expect(stale).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const serverError = await krayinLogin.verify(
      verifyInput(['krayin_crm_session=stale; path=/']),
      driver([() => respond({ status: 503, body: 'down' })]),
    );
    expect(serverError).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const noLocation = await krayinLogin.verify(
      verifyInput(['krayin_crm_session=stale; path=/']),
      driver([() => respond({ status: 302 })]),
    );
    expect(noLocation).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const fetch = vi.fn(async () => {
      throw new Error('timeout');
    });
    const unavailable = await krayinLogin.verify(verifyInput(['krayin_crm_session=x; path=/']), {
      timeoutMs: 1_000,
      fetch,
    } as unknown as DriverOptions);
    expect(unavailable).toEqual({ ok: false, reason: 'product_unavailable' });
  });

  it('uses the default product fetch for verify when the options omit one', async () => {
    productFetchMock.mockReset();
    productFetchMock.mockResolvedValueOnce(
      respond({
        status: 302,
        location: 'https://krayin-crm1.seamnex.localhost:8443/admin/dashboard',
      }),
    );

    const result = await krayinLogin.verify(verifyInput(['krayin_crm_session=signed-in; path=/']), {
      timeoutMs: 1_000,
    });

    expect(result).toEqual({
      ok: true,
      cookies: ['krayin_crm_session=signed-in; path=/'],
    });
    expect(productFetchMock).toHaveBeenCalledOnce();
    productFetchMock.mockReset();
  });
});

describe('loginAdapterFor', () => {
  it('maps D01-02 and rejects unrelated entries', () => {
    expect(loginAdapterFor('D01-02')?.name).toBe('krayin');
    expect(loginAdapterFor('d01-02')?.name).toBe('krayin');
    expect(loginAdapterFor('  D01-02 ')?.name).toBe('krayin');
    expect(loginAdapterFor('D01-01')).toBeNull();
    expect(loginAdapterFor('D1')).toBeNull();
  });
});
