import { describe, expect, it, vi } from 'vitest';
import {
  dolibarrEmail,
  dolibarrLogin,
  dolibarrUsername,
  tokenFrom,
} from '../../../../src/modules/m24-sign-in-relay/adapters/dolibarr-login';
import { loginAdapterFor } from '../../../../src/modules/m24-sign-in-relay/login-adapter';
import type {
  DriverOptions,
  ProductLoginInput,
} from '../../../../src/modules/m24-sign-in-relay/product-login.driver';
import type { SessionVerifyInput } from '../../../../src/modules/m24-sign-in-relay/login-adapter';

/**
 * ADR-BE-22 — D06-02 Dolibarr 24.0.4, driven through its own login form.
 *
 * The facts below were read from the pinned 24.0.4 image (`index.php`, `main.inc.php` and the
 * rendered login/home pages):
 *
 *   * the login form posts `token`, `actionlogin=login`, `loginfunction=loginfunction`,
 *     `username` and `password` to its server-rendered `/index.php?mainmenu=home` action;
 *   * a successful sign-in answers `200` with `<body id="mainbody">` and the `Home - Dolibarr`
 *     title, while a refused password, a disabled account and a stale token answer `200` with
 *     the login form again;
 *   * the session cookie is `DOLSESSID_<instance prefix>`, captured from `Set-Cookie`;
 *   * Dolibarr refuses `@` in the login column, so an address-shaped platform login is stored
 *     under a deterministic safe login and signed in through its `email` column.
 */

const input: ProductLoginInput = {
  origin: 'http://dolibarr:80',
  publicOrigin: 'https://dolibarr-crm1.seamnex.localhost:8443',
  username: 'jdoe',
  credential: 'correct-horse-battery-staple',
};

const LOGIN_PAGE = `<html><head><title>Login @ 24.0.4</title></head>
<body class="body bodylogin">
<form id="login" name="login" method="post" action="/index.php?mainmenu=home">
  <input type="hidden" name="token" value="csrf-login" />
  <input type="hidden" name="actionlogin" id="actionlogin" value="login">
  <input type="hidden" name="loginfunction" id="loginfunction" value="loginfunction" />
  <input type="text" id="username" name="username" value="">
  <input type="password" id="password" name="password" value="">
</form>
</body></html>`;

const HOME_PAGE =
  '<html><head><title>Home - Dolibarr 24.0.4</title></head><body id="mainbody" class="sidebar-collapse"><div>Home</div></body></html>';

const PRE_COOKIE = 'DOLSESSID_abc=pre-auth; path=/; HttpOnly; SameSite=Lax';
const SESSION_COOKIE = 'DOLSESSID_abc=signed-in; path=/; HttpOnly; SameSite=Lax';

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

describe('dolibarrUsername', () => {
  it('keeps an ordinary platform login unchanged, lower-cased and trimmed', () => {
    expect(dolibarrUsername('jdoe')).toBe('jdoe');
    expect(dolibarrUsername('  JDoe ')).toBe('jdoe');
  });

  it('maps an address-shaped login to a deterministic @-free product login', () => {
    const mapped = dolibarrUsername('jane@example.test');

    expect(mapped).not.toContain('@');
    expect(mapped).toMatch(/^[a-z0-9._-]+$/);
    expect(mapped.length).toBeLessThanOrEqual(50);
    expect(dolibarrUsername('  Jane@Example.test ')).toBe(mapped);
    expect(dolibarrUsername('jane@other.test')).not.toBe(mapped);
  });

  it('falls back to the user prefix when no safe login characters remain', () => {
    expect(dolibarrUsername('!!!')).toMatch(/^user-[0-9a-f]{6}$/);
  });
});

describe('dolibarrEmail', () => {
  it('derives the product-local address from the public host', () => {
    expect(dolibarrEmail('jdoe', 'https://dolibarr-crm1.seamnex.localhost:8443')).toBe(
      'jdoe@dolibarr-crm1.seamnex.localhost',
    );
  });

  it('keeps an address that already carries a domain', () => {
    expect(dolibarrEmail('Jane@Example.test', 'https://dolibarr.seamnex.localhost:8443')).toBe(
      'jane@example.test',
    );
  });
});

describe('tokenFrom', () => {
  it('reads the hidden token input or the anti-CSRF meta tag', () => {
    expect(tokenFrom(LOGIN_PAGE)).toBe('csrf-login');
    expect(
      tokenFrom('<meta name="anti-csrf-newtoken" content="meta-token"><body id="mainbody">'),
    ).toBe('meta-token');
    expect(tokenFrom('<html></html>')).toBeNull();
  });
});

describe('dolibarrLogin.signIn', () => {
  it('reads the token, submits the form and confirms the signed-in home page', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE, cookies: [PRE_COOKIE] }),
      () => respond({ status: 200, body: HOME_PAGE, cookies: [SESSION_COOKIE] }),
    ]);

    const result = await dolibarrLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: [SESSION_COOKIE] });
    expect(JSON.stringify(result)).not.toContain(input.credential);

    const first = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(String(first[0])).toBe('http://dolibarr:80/index.php');
    expect(first[1].method).toBe('GET');
    expect(new Headers(first[1].headers).get('host')).toBe('dolibarr-crm1.seamnex.localhost:8443');
    expect(new Headers(first[1].headers).get('x-forwarded-proto')).toBe('https');
    expect(new Headers(first[1].headers).get('cookie')).toBeNull();

    const post = options.fetch.mock.calls[1] as [string, RequestInit];
    expect(String(post[0])).toBe('http://dolibarr:80/index.php?mainmenu=home');
    expect(post[1].method).toBe('POST');
    const body = String(post[1].body);
    expect(body).toContain('token=csrf-login');
    expect(body).toContain('actionlogin=login');
    expect(body).toContain('loginfunction=loginfunction');
    expect(body).toContain('username=jdoe');
    expect(body).toContain(`password=${encodeURIComponent(input.credential)}`);
    const postHeaders = new Headers(post[1].headers);
    expect(postHeaders.get('host')).toBe('dolibarr-crm1.seamnex.localhost:8443');
    expect(postHeaders.get('x-forwarded-proto')).toBe('https');
    expect(postHeaders.get('origin')).toBe(input.publicOrigin);
    expect(postHeaders.get('referer')).toBe(`${input.publicOrigin}/index.php`);
    expect(postHeaders.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(postHeaders.get('cookie')).toBe('DOLSESSID_abc=pre-auth');
  });

  it('submits an address-shaped login lower-cased so Dolibarr matches its email column', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 200, body: HOME_PAGE, cookies: [SESSION_COOKIE] }),
    ]);

    const result = await dolibarrLogin.signIn({ ...input, username: 'Jane@Example.test' }, options);

    expect(result.ok).toBe(true);
    const body = String((options.fetch.mock.calls[1] as [string, RequestInit])[1].body);
    expect(body).toContain('username=jane%40example.test');
  });

  it('reports a refused password or disabled account as credential_rejected with one attempt', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () => respond({ status: 200, body: LOGIN_PAGE }),
    ]);

    const result = await dolibarrLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    expect(options.fetch).toHaveBeenCalledTimes(2);
  });

  it('reports an expired token as csrf_stale rather than a refused password', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 200,
          body: `${LOGIN_PAGE}<script>SecurityTokenHasExpiredSoActionHasBeenCanceledPleaseRetry</script>`,
        }),
    ]);

    const result = await dolibarrLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'csrf_stale' });
    expect(options.fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses a human challenge instead of automating it', async () => {
    const onForm = driver([
      () =>
        respond({
          status: 200,
          body: `${LOGIN_PAGE}<div class="g-recaptcha" data-sitekey="x"></div>`,
        }),
    ]);
    const formResult = await dolibarrLogin.signIn(input, onForm);
    expect(formResult).toMatchObject({ ok: false, reason: 'human_challenge' });
    expect(onForm.fetch).toHaveBeenCalledTimes(1);

    const onPost = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 200,
          body: `${LOGIN_PAGE}<input name="otp">`,
          cookies: [SESSION_COOKIE],
        }),
    ]);
    const postResult = await dolibarrLogin.signIn(input, onPost);
    expect(postResult).toMatchObject({ ok: false, reason: 'human_challenge' });
    expect(onPost.fetch).toHaveBeenCalledTimes(2);
  });

  it('reports form_changed when the form, token or answer shape is unexpected', async () => {
    const withoutForm = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: '<html>moved</html>' })]),
    );
    expect(withoutForm).toMatchObject({ ok: false, reason: 'form_changed' });

    const withoutToken = await dolibarrLogin.signIn(
      input,
      driver([
        () =>
          respond({
            status: 200,
            body: LOGIN_PAGE.replace('<input type="hidden" name="token" value="csrf-login" />', ''),
          }),
      ]),
    );
    expect(withoutToken).toMatchObject({ ok: false, reason: 'form_changed' });

    const empty = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: '' })]),
    );
    expect(empty).toMatchObject({ ok: false, reason: 'form_changed' });
    if (!empty.ok) expect(empty.detail).toContain('empty body');

    const redirect = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 302, location: '/index.php?mainmenu=home' })]),
    );
    expect(redirect).toMatchObject({ ok: false, reason: 'form_changed' });

    const unknownPost = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 200, body: '<html><body>interstitial</body></html>' }),
      ]),
    );
    expect(unknownPost).toMatchObject({ ok: false, reason: 'form_changed' });
  });

  it('submits to the default login path when the rendered form omits its action', async () => {
    const formWithoutAction = LOGIN_PAGE.replace('action="/index.php?mainmenu=home"', '');
    const options = driver([
      () => respond({ status: 200, body: formWithoutAction }),
      () => respond({ status: 200, body: HOME_PAGE, cookies: [SESSION_COOKIE] }),
    ]);

    const result = await dolibarrLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: [SESSION_COOKIE] });
    expect(String((options.fetch.mock.calls[1] as [string, RequestInit])[0])).toBe(
      'http://dolibarr:80/index.php',
    );
  });

  it('maps submit failures, redirects without location, refusals and unexpected statuses', async () => {
    const submitFailure = await dolibarrLogin.signIn(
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

    const noLocation = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: LOGIN_PAGE }), () => respond({ status: 302 })]),
    );
    expect(noLocation).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!noLocation.ok) expect(noLocation.detail).toContain('without a location');

    const refused = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: LOGIN_PAGE }), () => respond({ status: 401 })]),
    );
    expect(refused).toMatchObject({ ok: false, reason: 'credential_rejected' });

    const unexpected = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 200, body: LOGIN_PAGE }), () => respond({ status: 404 })]),
    );
    expect(unexpected).toMatchObject({ ok: false, reason: 'form_changed' });
    if (!unexpected.ok) expect(unexpected.detail).toContain('404');
  });

  it('fails closed while confirming a post-login redirect', async () => {
    const transport = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => {
          throw new Error('read failed');
        },
      ]),
    );
    expect(transport).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const nowhere = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 302 }),
      ]),
    );
    expect(nowhere).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
    if (!nowhere.ok) expect(nowhere.detail).toContain('nowhere');

    const loop = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 302, location: '/home' }),
      ]),
    );
    expect(loop).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
    if (!loop.ok) expect(loop.detail).toContain('loop');

    const status = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 503 }),
      ]),
    );
    expect(status).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const challenge = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 200, body: `${HOME_PAGE}<div class="g-recaptcha"></div>` }),
      ]),
    );
    expect(challenge).toMatchObject({ ok: false, reason: 'human_challenge' });

    const loginAgain = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 200, body: LOGIN_PAGE }),
      ]),
    );
    expect(loginAgain).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const notHome = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 200, body: '<html><body>interstitial</body></html>' }),
      ]),
    );
    expect(notHome).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const noCookie = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/home' }),
        () => respond({ status: 200, body: HOME_PAGE }),
      ]),
    );
    expect(noCookie).toMatchObject({ ok: false, reason: 'session_unconfirmed' });

    const hops = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 302, location: '/a' }),
        () => respond({ status: 302, location: '/b' }),
        () => respond({ status: 302, location: '/c' }),
        () => respond({ status: 302, location: '/d' }),
      ]),
    );
    expect(hops).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
    if (!hops.ok) expect(hops.detail).toContain('loop');
  });

  it('reports an error page or missing session cookie as failures', async () => {
    const serverError = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 503, body: 'down' }),
      ]),
    );
    expect(serverError).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const unavailablePage = await dolibarrLogin.signIn(
      input,
      driver([() => respond({ status: 404, body: 'missing' })]),
    );
    expect(unavailablePage).toMatchObject({ ok: false, reason: 'product_unavailable' });

    const noCookie = await dolibarrLogin.signIn(
      input,
      driver([
        () => respond({ status: 200, body: LOGIN_PAGE }),
        () => respond({ status: 200, body: HOME_PAGE }),
      ]),
    );
    expect(noCookie).toMatchObject({ ok: false, reason: 'session_unconfirmed' });
  });

  it('reports transport failures as product_unavailable', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const options = { timeoutMs: 1_000, fetch } as unknown as DriverOptions;

    const result = await dolibarrLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!result.ok) expect(result.detail).toContain('ECONNREFUSED');
  });

  it('follows a post-login redirect and accepts the home page with the session cookie', async () => {
    const options = driver([
      () => respond({ status: 200, body: LOGIN_PAGE }),
      () =>
        respond({
          status: 302,
          location: 'https://dolibarr-crm1.seamnex.localhost:8443/index.php?mainmenu=home',
          cookies: [SESSION_COOKIE],
        }),
      () => respond({ status: 200, body: HOME_PAGE }),
    ]);

    const result = await dolibarrLogin.signIn(input, options);

    expect(result).toEqual({ ok: true, cookies: [SESSION_COOKIE] });
    expect(String((options.fetch.mock.calls[2] as [string, RequestInit])[0])).toBe(
      'http://dolibarr:80/index.php?mainmenu=home',
    );
  });
});

describe('dolibarrLogin.verify', () => {
  it('needs a cookie before asking the product', async () => {
    const fetch = vi.fn();
    const result = await dolibarrLogin.verify(verifyInput([]), {
      timeoutMs: 1_000,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    expect(result).toEqual({ ok: false, reason: 'session_unconfirmed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts a session the product answers with its signed-in home page', async () => {
    const options = driver([() => respond({ status: 200, body: HOME_PAGE })]);

    const result = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=signed-in; path=/; HttpOnly']),
      options,
    );

    expect(result).toEqual({
      ok: true,
      cookies: ['DOLSESSID_abc=signed-in; path=/; HttpOnly'],
    });
    const [url, init] = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('http://dolibarr:80/index.php');
    const headers = new Headers(init.headers);
    expect(headers.get('host')).toBe('dolibarr-crm1.seamnex.localhost:8443');
    expect(headers.get('cookie')).toBe('DOLSESSID_abc=signed-in');
  });

  it('rejects a stale session, a login redirect loop, a product error and a transport failure', async () => {
    const stale = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=stale; path=/']),
      driver([() => respond({ status: 200, body: LOGIN_PAGE })]),
    );
    expect(stale).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const loop = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=old; path=/']),
      driver([() => respond({ status: 302, location: '/index.php' })]),
    );
    expect(loop).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const redirectedToLogin = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=old; path=/']),
      driver([
        () => respond({ status: 302, location: '/index.php?mainmenu=home' }),
        () => respond({ status: 200, body: LOGIN_PAGE }),
      ]),
    );
    expect(redirectedToLogin).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const serverError = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=stale; path=/']),
      driver([() => respond({ status: 503, body: 'down' })]),
    );
    expect(serverError).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const fetch = vi.fn(async () => {
      throw new Error('timeout');
    });
    const unavailable = await dolibarrLogin.verify(verifyInput(['DOLSESSID_abc=x; path=/']), {
      timeoutMs: 1_000,
      fetch,
    } as unknown as DriverOptions);
    expect(unavailable).toEqual({ ok: false, reason: 'product_unavailable' });
  });

  it('rejects a redirect without location, a challenge page and a redirect chain that never lands', async () => {
    const nowhere = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=old; path=/']),
      driver([() => respond({ status: 302 })]),
    );
    expect(nowhere).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const challenge = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=old; path=/']),
      driver([() => respond({ status: 200, body: `${HOME_PAGE}<input name="otp">` })]),
    );
    expect(challenge).toEqual({ ok: false, reason: 'session_unconfirmed' });

    const hops = await dolibarrLogin.verify(
      verifyInput(['DOLSESSID_abc=old; path=/']),
      driver([
        () => respond({ status: 302, location: '/a' }),
        () => respond({ status: 302, location: '/b' }),
        () => respond({ status: 302, location: '/c' }),
        () => respond({ status: 302, location: '/d' }),
      ]),
    );
    expect(hops).toEqual({ ok: false, reason: 'session_unconfirmed' });
  });
});

describe('loginAdapterFor', () => {
  it('maps D06-02 to the Dolibarr adapter and rejects unrelated entries', () => {
    expect(loginAdapterFor('D06-02')?.name).toBe('dolibarr');
    expect(loginAdapterFor('d06-02')?.name).toBe('dolibarr');
    expect(loginAdapterFor('  D06-02 ')?.name).toBe('dolibarr');
    expect(loginAdapterFor('D06-01')).toBeNull();
    expect(loginAdapterFor('D1')).toBeNull();
  });
});
