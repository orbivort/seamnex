import { describe, expect, it, vi } from 'vitest';
import {
  metabaseEmail,
  metabaseLogin,
} from '../../../../src/modules/m24-sign-in-relay/adapters/metabase-login';
import type {
  DriverOptions,
  ProductLoginInput,
} from '../../../../src/modules/m24-sign-in-relay/product-login.driver';

const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));

vi.mock('../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

/**
 * ADR-BE-22 — the D11 adapter's contract, pinned against Metabase 0.57.3:
 *
 *   * `POST /api/session` takes JSON `{username, password}` where `username` is the email;
 *   * it answers `{id}` and sets `metabase.SESSION` itself;
 *   * `GET /api/user/current` is the cheapest confirmation and returns the email;
 *   * a refused password is `401`, and a throttled attempt is `429`.
 *
 * The cases below also pin the fallback that keeps a stripped `Set-Cookie` from turning every launch
 * into the product's login page, and the rule that a cached cookie for another principal is never
 * planted as this person's session.
 */

const input: ProductLoginInput = {
  origin: 'http://metabase:3000',
  publicOrigin: 'https://metabase.seamnex.localhost:8443',
  username: 'jdoe',
  credential: 'correct-horse-battery-staple',
};

const EMAIL = 'jdoe@metabase.seamnex.localhost';

function respond(init: { status: number; body?: string; cookies?: readonly string[] }): Response {
  const headers = new Headers();
  for (const cookie of init.cookies ?? []) headers.append('set-cookie', cookie);
  return new Response(init.body ?? '', { status: init.status, headers });
}

type Route = (request: { url: string; method: string; body: string | null }) => Response;

function driver(
  routes: Route[],
  options: Partial<DriverOptions> = {},
): DriverOptions & { fetch: ReturnType<typeof vi.fn> } {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : null;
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

describe('metabaseEmail', () => {
  it('derives a product-local address from a plain login', () => {
    expect(metabaseEmail('JDOE', 'https://metabase.seamnex.localhost:8443')).toBe(EMAIL);
  });

  it('keeps a login that already carries an address', () => {
    expect(metabaseEmail('Jane.Doe@Example.Test', 'https://metabase:8443')).toBe(
      'jane.doe@example.test',
    );
  });
});

describe('metabaseLogin.signIn', () => {
  it('posts the derived email and returns the session cookie the product set', async () => {
    const options = driver([
      () =>
        respond({
          status: 200,
          body: JSON.stringify({ id: 'session-1' }),
          cookies: ['metabase.SESSION=session-1; Path=/; HttpOnly; SameSite=Lax; Secure'],
        }),
    ]);

    const result = await metabaseLogin.signIn(input, options);

    expect(result).toEqual({
      ok: true,
      cookies: ['metabase.SESSION=session-1; Path=/; HttpOnly; SameSite=Lax; Secure'],
    });

    const call = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(call[0]).toBe('http://metabase:3000/api/session');
    expect(call[1].method).toBe('POST');
    expect(call[1].headers).toMatchObject({
      host: 'metabase.seamnex.localhost:8443',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(call[1].body))).toEqual({
      username: EMAIL,
      password: 'correct-horse-battery-staple',
    });
  });

  it('reconstructs the session cookie when a proxy stripped Set-Cookie', async () => {
    const options = driver([
      () => respond({ status: 200, body: JSON.stringify({ id: 'session-2' }) }),
    ]);

    const result = await metabaseLogin.signIn(input, options);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cookies).toEqual([
      'metabase.SESSION=session-2; Path=/; HttpOnly; SameSite=Lax; Secure',
    ]);
  });

  it('does not invent a session when the answer carries neither cookie nor id', async () => {
    const options = driver([() => respond({ status: 200, body: '{}' })]);

    expect(await metabaseLogin.signIn(input, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: expect.any(String),
    });
  });

  it('maps a refused password to credential_rejected and never retries', async () => {
    const options = driver([() => respond({ status: 401, body: '{"errors":{}}' })]);

    const result = await metabaseLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    expect(options.fetch).toHaveBeenCalledTimes(1);
  });

  it('maps Metabase throttling to product_unavailable rather than a bad password', async () => {
    const options = driver([
      () => respond({ status: 429, body: '{"message":"Too many attempts"}' }),
    ]);

    expect(await metabaseLogin.signIn(input, options)).toMatchObject({
      ok: false,
      reason: 'product_unavailable',
    });
  });

  it('maps a server error to product_unavailable', async () => {
    const options = driver([() => respond({ status: 503 })]);

    expect(await metabaseLogin.signIn(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 503',
    });
  });

  it('maps an unexpected status to form_changed', async () => {
    const options = driver([() => respond({ status: 403, body: '{"errors":{}}' })]);

    expect(await metabaseLogin.signIn(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the sign-in endpoint answered 403',
    });
  });

  it('reports an unreachable product instead of throwing', async () => {
    const options = driver([
      () => {
        throw new Error('connect ECONNREFUSED');
      },
    ]);

    expect(await metabaseLogin.signIn(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product could not be reached: connect ECONNREFUSED',
    });
  });

  it('builds a session cookie without Secure when the public origin is plain http', async () => {
    const options = driver([
      () => respond({ status: 200, body: JSON.stringify({ id: 'session-5' }) }),
    ]);

    const result = await metabaseLogin.signIn(
      { ...input, publicOrigin: 'http://metabase.seamnex.localhost' },
      options,
    );

    expect(result).toEqual({
      ok: true,
      cookies: ['metabase.SESSION=session-5; Path=/; HttpOnly; SameSite=Lax'],
    });
  });

  it('does not invent a session from an empty body', async () => {
    const options = driver([() => respond({ status: 200 })]);

    expect(await metabaseLogin.signIn(input, options)).toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('does not invent a session from a body that is not JSON', async () => {
    const options = driver([() => respond({ status: 200, body: '{not json' })]);

    expect(await metabaseLogin.signIn(input, options)).toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('does not invent a session from a body that cannot be read', async () => {
    const options = driver([
      () =>
        ({
          status: 200,
          headers: new Headers(),
          text: () => Promise.reject(new Error('stream reset')),
        }) as unknown as Response,
    ]);

    expect(await metabaseLogin.signIn(input, options)).toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('uses the relay fetch when the caller supplies none', async () => {
    productFetchMock.mockResolvedValueOnce(
      respond({
        status: 200,
        body: JSON.stringify({ id: 'session-6' }),
        cookies: ['metabase.SESSION=session-6; Path=/; HttpOnly'],
      }),
    );

    const result = await metabaseLogin.signIn(input, { timeoutMs: 1_000 });

    expect(result).toEqual({ ok: true, cookies: ['metabase.SESSION=session-6; Path=/; HttpOnly'] });
    expect(productFetchMock).toHaveBeenCalledOnce();
    productFetchMock.mockReset();
  });
});

describe('metabaseLogin.verify', () => {
  const cached = ['metabase.SESSION=session-1; Path=/; HttpOnly'];

  it('accepts a cached cookie whose current user is the expected email', async () => {
    const options = driver([
      () => respond({ status: 200, body: JSON.stringify({ email: EMAIL }) }),
    ]);

    const result = await metabaseLogin.verify({ ...input, cookies: cached }, options);

    expect(result).toEqual({ ok: true, cookies: cached });
    const call = options.fetch.mock.calls[0] as [string, RequestInit];
    expect(call[0]).toBe('http://metabase:3000/api/user/current');
    expect(call[1].headers).toMatchObject({ cookie: 'metabase.SESSION=session-1' });
  });

  it('refuses a cookie for a different principal', async () => {
    const options = driver([
      () => respond({ status: 200, body: JSON.stringify({ email: 'someone@else.test' }) }),
    ]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('drops a session the product no longer accepts', async () => {
    const options = driver([() => respond({ status: 401 })]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'credential_rejected',
    });
  });

  it('separates an unreachable product from a stale session', async () => {
    const options = driver([() => respond({ status: 503 })]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
    });
  });

  it('maps an unexpected status to session_unconfirmed', async () => {
    const options = driver([() => respond({ status: 403 })]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('reports an unreachable product instead of throwing', async () => {
    const options = driver([
      () => {
        throw new Error('socket hang up');
      },
    ]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
    });
  });

  it('does not confirm a session the product describes without an email', async () => {
    const options = driver([() => respond({ status: 200, body: '{}' })]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('does not confirm a session from a body that is not JSON', async () => {
    const options = driver([() => respond({ status: 200, body: 'not json' })]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('does not treat a JSON scalar as a user record', async () => {
    const options = driver([() => respond({ status: 200, body: '"someone"' })]);

    expect(await metabaseLogin.verify({ ...input, cookies: cached }, options)).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('uses the relay fetch when the caller supplies none', async () => {
    productFetchMock.mockResolvedValueOnce(
      respond({ status: 200, body: JSON.stringify({ email: EMAIL }) }),
    );

    const result = await metabaseLogin.verify({ ...input, cookies: cached }, { timeoutMs: 1_000 });

    expect(result).toEqual({ ok: true, cookies: cached });
    expect(productFetchMock).toHaveBeenCalledOnce();
    productFetchMock.mockReset();
  });
});
