import { describe, expect, it, vi } from 'vitest';
import {
  atomicCrmEmail,
  atomicCrmLogin,
  atomicCrmStorageKey,
  parseAtomicCrmRuntimeConfig,
} from '../../../../src/modules/m24-sign-in-relay/adapters/atomic-crm-login';
import { loginAdapterFor } from '../../../../src/modules/m24-sign-in-relay/login-adapter';
import type {
  DriverOptions,
  ProductLoginInput,
  SessionCheck,
} from '../../../../src/modules/m24-sign-in-relay/product-login.driver';
import type { SessionVerifyInput } from '../../../../src/modules/m24-sign-in-relay/login-adapter';

/**
 * ADR-BE-22 — D01-03 Atomic CRM 2.0.0 through GoTrue's password grant.
 *
 * Atomic CRM is a Supabase SPA: sign-in returns a JSON session that the browser keeps in
 * `localStorage` under the key `@supabase/supabase-js` derives from the runtime `supabaseUrl`, not
 * from cookies. The cases pin the three product facts that shape the handoff:
 *
 *   * `/config.js` carries both `supabaseUrl` and the instance's opaque `supabasePublishableKey`,
 *     and the SPA computes its storage key from that configured URL;
 *   * the browser posts `{email, password}` to `/auth/v1/token?grant_type=password` with the
 *     publishable key in `apikey`;
 *   * a cached session is confirmed with `GET /auth/v1/user` and the account's address.
 */

const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));

vi.mock('../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const PUBLIC_ORIGIN = 'https://atomic-crm3.seamnex.localhost:8443';
const CONFIG_URL = 'https://atomic-crm3.seamnex.localhost:8443';
const STORAGE_KEY = 'sb-atomic-crm3-auth-token';
const EMAIL = 'jdoe@atomic-crm3.seamnex.localhost';
const PASSWORD = 'correct-horse-battery-staple';
const PUBLISHABLE_KEY = 'sb_publishable_test-key';
const ACCESS_TOKEN = 'header.payload.signature';

const input: ProductLoginInput = {
  origin: 'http://atomic-crm3:80',
  publicOrigin: PUBLIC_ORIGIN,
  username: 'jdoe',
  credential: PASSWORD,
};

const session = {
  access_token: ACCESS_TOKEN,
  refresh_token: 'refresh-token-1',
  expires_in: 3600,
  expires_at: 1_700_003_600,
  token_type: 'bearer',
  user: { id: 'user-1', email: EMAIL },
};

function configJs(overrides: Record<string, unknown> = {}): string {
  const config = {
    supabaseUrl: CONFIG_URL,
    supabasePublishableKey: PUBLISHABLE_KEY,
    ...overrides,
  };
  return `window._atomicCrmConfig = ${JSON.stringify(config, null, 2)};\n`;
}

function respond(init: { status: number; body?: string }): Response {
  return new Response(init.body ?? '', {
    status: init.status,
    headers: { 'content-type': 'application/json' },
  });
}

function json(body: unknown, status = 200): Response {
  return respond({ status, body: JSON.stringify(body) });
}

type Route = (request: { url: string; method: string; body: string | null }) => Response;

function driver(routes: Route[]): DriverOptions & { fetch: ReturnType<typeof vi.fn> } {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : null;
    const route = routes.shift();
    if (route === undefined) {
      throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${String(url)}`);
    }
    return route({ url: String(url), method: init?.method ?? 'GET', body });
  });
  return { timeoutMs: 1_000, fetch: fetch as unknown } as DriverOptions & {
    fetch: ReturnType<typeof vi.fn>;
  };
}

function call(
  options: DriverOptions & { fetch: ReturnType<typeof vi.fn> },
  index: number,
): { url: string; init: RequestInit; headers: Headers; body: string } {
  const entry = options.fetch.mock.calls[index] as [string, RequestInit];
  return {
    url: String(entry[0]),
    init: entry[1],
    headers: new Headers(entry[1].headers),
    body: typeof entry[1].body === 'string' ? entry[1].body : '',
  };
}

describe('atomicCrmEmail', () => {
  it('derives a product-local address from a plain login', () => {
    expect(atomicCrmEmail('JDOE', PUBLIC_ORIGIN)).toBe(EMAIL);
  });

  it('keeps a login that already carries an address', () => {
    expect(atomicCrmEmail('Jane.Doe@Example.Test', PUBLIC_ORIGIN)).toBe('jane.doe@example.test');
  });
});

describe('runtime config parsing', () => {
  it('reads the Supabase URL and opaque publishable key from /config.js', () => {
    expect(parseAtomicCrmRuntimeConfig(configJs())).toEqual({
      supabaseUrl: CONFIG_URL,
      supabasePublishableKey: PUBLISHABLE_KEY,
    });
  });

  it('derives the storage key from the configured Supabase URL, not the public origin', () => {
    // @supabase/supabase-js computes the key from `supabaseUrl` in the runtime config.
    expect(atomicCrmStorageKey('https://atomic-crm.seamnex.localhost:8443')).toBe(
      'sb-atomic-crm-auth-token',
    );
  });

  it.each([
    ['no marker', 'window.somethingElse = {};'],
    ['malformed JSON', 'window._atomicCrmConfig = { nope };'],
    ['no opening brace', 'window._atomicCrmConfig = "no braces";'],
    ['no closing brace', 'window._atomicCrmConfig = {'],
    ['missing publishable key', 'window._atomicCrmConfig = { "supabaseUrl": "https://a.test" };'],
    ['empty publishable key', configJs({ supabasePublishableKey: ' ' })],
    ['missing Supabase URL', 'window._atomicCrmConfig = { "supabasePublishableKey": "k" };'],
    ['invalid Supabase URL', configJs({ supabaseUrl: 'not a url' })],
    ['non-http Supabase URL', configJs({ supabaseUrl: 'ftp://a.test' })],
  ])('refuses a config with %s', (_label, text) => {
    expect(parseAtomicCrmRuntimeConfig(text)).toBeNull();
  });
});

describe('atomicCrmLogin.signIn', () => {
  it('posts the derived email and returns the Supabase session as browser storage', async () => {
    const options = driver([() => respond({ status: 200, body: configJs() }), () => json(session)]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toEqual({
      ok: true,
      cookies: [],
      storage: [{ key: STORAGE_KEY, value: JSON.stringify(session) }],
    });

    const configCall = call(options, 0);
    expect(configCall.url).toBe('http://atomic-crm3:80/config.js');
    expect(configCall.init.method).toBe('GET');
    expect(configCall.headers.get('host')).toBe('atomic-crm3.seamnex.localhost:8443');
    expect(configCall.headers.get('x-forwarded-proto')).toBe('https');

    const tokenCall = call(options, 1);
    expect(tokenCall.url).toBe('http://atomic-crm3:80/auth/v1/token?grant_type=password');
    expect(tokenCall.init.method).toBe('POST');
    expect(tokenCall.headers.get('apikey')).toBe(PUBLISHABLE_KEY);
    expect(JSON.parse(tokenCall.body)).toEqual({ email: EMAIL, password: PASSWORD });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it('plants the key the runtime config publishes when it names another host', async () => {
    const options = driver([
      () =>
        respond({
          status: 200,
          body: configJs({ supabaseUrl: 'https://atomic-crm.seamnex.localhost:8443' }),
        }),
      () => json(session),
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toMatchObject({
      ok: true,
      storage: [{ key: 'sb-atomic-crm-auth-token' }],
    });
  });

  it('reports invalid credentials without retrying and without echoing the password', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ error_code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400),
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toEqual({
      ok: false,
      reason: 'credential_rejected',
      detail: expect.stringContaining('invalid_credentials'),
    });
    expect(options.fetch).toHaveBeenCalledTimes(2);
    expect(result.ok ? '' : result.detail).not.toContain(PASSWORD);
  });

  it('treats a banned or unconfirmed account as a credential refusal', async () => {
    for (const code of ['email_not_confirmed', 'user_banned']) {
      const options = driver([
        () => respond({ status: 200, body: configJs() }),
        () => json({ error_code: code }, 400),
      ]);
      const result = await atomicCrmLogin.signIn(input, options);
      expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
      expect(result.ok ? '' : result.detail).toContain(code);
    }
  });

  it('refuses an unexpected 400 as a changed form', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ error_code: 'unexpected_shape' }, 400),
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
  });

  it('treats a credential error code on another status as a refusal', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ error_code: 'user_banned' }, 422),
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    if (!result.ok) expect(result.detail).toContain('user_banned');
  });

  it('maps 401 and 403 refusals to credential_rejected and names the response when no code is given', async () => {
    const coded = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ error_code: 'invalid_grant' }, 401),
    ]);
    const uncoded = driver([
      () => respond({ status: 200, body: configJs() }),
      () => respond({ status: 403 }),
    ]);

    const first = await atomicCrmLogin.signIn(input, coded);
    const second = await atomicCrmLogin.signIn(input, uncoded);

    expect(first).toMatchObject({ ok: false, reason: 'credential_rejected' });
    if (!first.ok) expect(first.detail).toContain('invalid_grant');
    expect(second).toMatchObject({ ok: false, reason: 'credential_rejected' });
    if (!second.ok) expect(second.detail).toContain('403');
  });

  it('reports an unexpected status without an error code as a changed form', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => respond({ status: 404 }),
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
    if (!result.ok) expect(result.detail).toBe('the sign-in endpoint answered 404');
  });

  it('treats an empty, malformed or unreadable token answer as an unconfirmed session', async () => {
    const empty = driver([
      () => respond({ status: 200, body: configJs() }),
      () => respond({ status: 200 }),
    ]);
    const malformed = driver([
      () => respond({ status: 200, body: configJs() }),
      () => respond({ status: 200, body: 'not-json' }),
    ]);
    const unreadable = driver([
      () => respond({ status: 200, body: configJs() }),
      () =>
        ({
          status: 200,
          text: () => Promise.reject(new Error('stream closed')),
        }) as unknown as Response,
    ]);

    await expect(atomicCrmLogin.signIn(input, empty)).resolves.toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
    await expect(atomicCrmLogin.signIn(input, malformed)).resolves.toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
    await expect(atomicCrmLogin.signIn(input, unreadable)).resolves.toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('accepts a session without expires_at by deriving it from expires_in', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ ...session, expires_at: 'not-a-number' }),
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const stored = JSON.parse(result.storage?.[0]?.value ?? '{}') as { expires_at?: unknown };
      expect(typeof stored.expires_at).toBe('number');
    }
  });

  it('refuses a session with an unusable token type, expiry or user identity', async () => {
    for (const candidate of [
      { ...session, refresh_token: '' },
      { ...session, token_type: 123 },
      { ...session, expires_in: '3600' },
      { ...session, user: {} },
    ]) {
      const options = driver([
        () => respond({ status: 200, body: configJs() }),
        () => json(candidate),
      ]);
      await expect(atomicCrmLogin.signIn(input, options)).resolves.toMatchObject({
        ok: false,
        reason: 'session_unconfirmed',
      });
    }
  });

  it('reports a runtime config transport failure, non-200 status and unexpected answer shape', async () => {
    const offline = driver([
      () => {
        throw new Error('config offline');
      },
    ]);
    const unavailable = driver([() => respond({ status: 503, body: 'down' })]);

    const first = await atomicCrmLogin.signIn(input, offline);
    const second = await atomicCrmLogin.signIn(input, unavailable);

    expect(first).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!first.ok) expect(first.detail).toContain('could not be fetched');
    expect(second).toMatchObject({ ok: false, reason: 'product_unavailable' });
    if (!second.ok) expect(second.detail).toContain('answered 503');
  });

  it('maps throttling and server failures to product_unavailable', async () => {
    for (const status of [429, 500, 503]) {
      const options = driver([
        () => respond({ status: 200, body: configJs() }),
        () => json({ msg: 'busy' }, status),
      ]);
      const result = await atomicCrmLogin.signIn(input, options);
      expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    }
  });

  it('redacts a credential echoed by a transport error', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => {
        throw new Error(`socket closed while sending ${PASSWORD}`);
      },
    ]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    expect(result.ok ? '' : result.detail).not.toContain(PASSWORD);
  });

  it('refuses a session that belongs to another account or lacks tokens', async () => {
    const wrongEmail = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ ...session, user: { id: 'u2', email: 'someone@example.test' } }),
    ]);
    const missingToken = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ ...session, access_token: '' }),
    ]);

    await expect(atomicCrmLogin.signIn(input, wrongEmail)).resolves.toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
    await expect(atomicCrmLogin.signIn(input, missingToken)).resolves.toMatchObject({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('refuses a changed runtime config before submitting the password', async () => {
    const options = driver([() => respond({ status: 200, body: 'window._other = {};' })]);

    const result = await atomicCrmLogin.signIn(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
    expect(options.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('atomicCrmLogin.verify', () => {
  const verifyInput: SessionVerifyInput = {
    origin: input.origin,
    publicOrigin: input.publicOrigin,
    username: input.username,
    cookies: [],
    storage: [{ key: STORAGE_KEY, value: JSON.stringify(session) }],
  };

  it('confirms the cached session with GoTrue and keeps the storage entry', async () => {
    const options = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ id: 'user-1', email: EMAIL }),
    ]);

    const result: SessionCheck = await atomicCrmLogin.verify(verifyInput, options);

    expect(result).toEqual({
      ok: true,
      cookies: [],
      storage: verifyInput.storage,
    });
    const userCall = call(options, 1);
    expect(userCall.url).toBe('http://atomic-crm3:80/auth/v1/user');
    expect(userCall.init.method).toBe('GET');
    expect(userCall.headers.get('apikey')).toBe(PUBLISHABLE_KEY);
    expect(userCall.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
  });

  it('treats a missing or malformed stored session as unconfirmed', async () => {
    const missing = driver([() => respond({ status: 200, body: configJs() })]);

    await expect(atomicCrmLogin.verify({ ...verifyInput, storage: [] }, missing)).resolves.toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
    for (const value of ['not-json', 'null', '123', '"string"']) {
      const malformed = driver([() => respond({ status: 200, body: configJs() })]);
      await expect(
        atomicCrmLogin.verify(
          { ...verifyInput, storage: [{ key: STORAGE_KEY, value }] },
          malformed,
        ),
      ).resolves.toEqual({ ok: false, reason: 'session_unconfirmed' });
      expect(malformed.fetch).toHaveBeenCalledTimes(1);
    }
    expect(missing.fetch).toHaveBeenCalledTimes(1);
  });

  it('looks for the entry under the runtime config key, not the public host', async () => {
    const options = driver([
      () =>
        respond({
          status: 200,
          body: configJs({ supabaseUrl: 'https://atomic-crm.seamnex.localhost:8443' }),
        }),
    ]);

    await expect(atomicCrmLogin.verify(verifyInput, options)).resolves.toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('refuses a revoked token or mismatched account', async () => {
    const revoked = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ msg: 'unauthorized' }, 401),
    ]);
    const wrongAccount = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ id: 'user-2', email: 'other@example.test' }),
    ]);

    await expect(atomicCrmLogin.verify(verifyInput, revoked)).resolves.toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
    await expect(atomicCrmLogin.verify(verifyInput, wrongAccount)).resolves.toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });

  it('keeps transient product failures distinct from a revoked session', async () => {
    for (const status of [429, 500, 503]) {
      const options = driver([
        () => respond({ status: 200, body: configJs() }),
        () => json({ msg: 'busy' }, status),
      ]);
      await expect(atomicCrmLogin.verify(verifyInput, options)).resolves.toEqual({
        ok: false,
        reason: 'product_unavailable',
      });
    }
  });

  it('reports a changed config as form_changed', async () => {
    const options = driver([() => respond({ status: 200, body: 'window._other = {};' })]);

    await expect(atomicCrmLogin.verify(verifyInput, options)).resolves.toEqual({
      ok: false,
      reason: 'form_changed',
    });
  });

  it('maps verify transport failures, unexpected statuses and an unreadable user body', async () => {
    const offline = driver([
      () => respond({ status: 200, body: configJs() }),
      () => {
        throw new Error('offline');
      },
    ]);
    const unexpected = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ msg: 'missing' }, 404),
    ]);
    const badEmail = driver([
      () => respond({ status: 200, body: configJs() }),
      () => json({ id: 'user-1', email: 42 }),
    ]);

    await expect(atomicCrmLogin.verify(verifyInput, offline)).resolves.toEqual({
      ok: false,
      reason: 'product_unavailable',
    });
    await expect(atomicCrmLogin.verify(verifyInput, unexpected)).resolves.toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
    await expect(atomicCrmLogin.verify(verifyInput, badEmail)).resolves.toEqual({
      ok: false,
      reason: 'session_unconfirmed',
    });
  });
});

describe('login adapter registry', () => {
  it('maps D01-03 to the Atomic CRM adapter and rejects unrelated entries', () => {
    expect(loginAdapterFor('D01-03')?.name).toBe('atomic-crm');
    expect(loginAdapterFor('  d01-03 ')?.name).toBe('atomic-crm');
    expect(loginAdapterFor('D01-02')?.name).toBe('krayin');
    expect(loginAdapterFor('D01-04')).toBeNull();
  });
});
