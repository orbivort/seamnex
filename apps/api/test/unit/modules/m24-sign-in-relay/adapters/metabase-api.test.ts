import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../../src/config/config';
import { MetabaseApiClient } from '../../../../../src/modules/m24-sign-in-relay/adapters/metabase-api';
import type {
  AdminOnboardingInput,
  ProductProvisioningTarget,
} from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D11 Metabase 0.57.3 provisioning.
 *
 * The cases pin the two facts that make this client different from its siblings:
 *
 *   * create is two calls (`POST /api/user`, then `PUT /api/user/:id/password`) because the create
 *     endpoint does not accept a password;
 *   * the login is the email, so the account created must be the account the sign-in adapter uses.
 *
 * The API key travels only in the header, and a failed request must never echo the submitted
 * password into a detail that reaches the audit chain.
 */

const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));

vi.mock('../../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const target: ProductProvisioningTarget = {
  origin: 'http://metabase:3000',
  publicOrigin: 'https://metabase.seamnex.localhost:8443',
  credential: { kind: 'bearer', token: 'mb_admin_api_key' },
};

const user = {
  login: 'jdoe',
  password: 'generated-password',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jdoe@metabase.seamnex.localhost',
};

function client(): MetabaseApiClient {
  return new MetabaseApiClient({ SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000 } as unknown as AppConfig);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function call(index: number): { url: string; init: RequestInit } {
  const entry = productFetchMock.mock.calls[index] as [string, RequestInit];
  return { url: String(entry[0]), init: entry[1] };
}

function body(index: number): Record<string, unknown> {
  return JSON.parse(String(call(index).init.body)) as Record<string, unknown>;
}

afterEach(() => {
  productFetchMock.mockReset();
});

describe('MetabaseApiClient.createUser', () => {
  it('creates the email account, then sets its password with the admin key', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 7 }))
      .mockResolvedValueOnce(json({ success: true }));

    const result = await client().createUser(target, user);

    expect(result).toEqual({ ok: true, value: { id: '7', login: 'jdoe' } });

    const create = call(0);
    expect(create.url).toBe('http://metabase:3000/api/user');
    expect(create.init.method).toBe('POST');
    expect(create.init.headers).toMatchObject({
      host: 'metabase.seamnex.localhost:8443',
      'x-forwarded-proto': 'https',
      'x-api-key': 'mb_admin_api_key',
    });
    expect(body(0)).toEqual({
      first_name: 'Jane',
      last_name: 'Doe',
      email: 'jdoe@metabase.seamnex.localhost',
    });

    const password = call(1);
    expect(password.url).toBe('http://metabase:3000/api/user/7/password');
    expect(password.init.method).toBe('PUT');
    expect(body(1)).toEqual({ password: 'generated-password' });
  });

  it('derives the product-local email when the caller supplied none', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 8 }))
      .mockResolvedValueOnce(json({ success: true }));

    await client().createUser(target, { ...user, email: null });

    expect(body(0).email).toBe('jdoe@metabase.seamnex.localhost');
  });

  it('returns the create refusal so the caller can reconcile an existing email', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({ errors: { email: 'Email address already in use.' } }, 400),
    );

    const result = await client().createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 400,
      detail: expect.stringContaining('Email address already in use'),
    });
    expect(productFetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not report success when the password could not be set', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ id: 9 }))
      .mockResolvedValueOnce(json({ message: 'unavailable' }, 503));

    const result = await client().createUser(target, user);

    expect(result).toMatchObject({ ok: false, status: 503 });
    if (result.ok) return;
    expect(result.detail).toContain('created user 9');
  });
});

describe('MetabaseApiClient.findUserByLogin', () => {
  it('queries by the derived email and returns the exact match', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({
        data: [
          { id: 7, email: 'jdoe@metabase.seamnex.localhost', is_superuser: false },
          { id: 8, email: 'jdoe2@metabase.seamnex.localhost', is_superuser: false },
        ],
        total: 2,
      }),
    );

    const result = await client().findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: { id: '7', admin: false } });
    expect(call(0).url).toBe(
      'http://metabase:3000/api/user/?query=jdoe%40metabase.seamnex.localhost&status=all&limit=50',
    );
    expect(call(0).init.method).toBe('GET');
  });

  it('ignores a fuzzy match and reports no user', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({ data: [{ id: 8, email: 'jdoe2@metabase.seamnex.localhost' }] }),
    );

    expect(await client().findUserByLogin(target, 'jdoe')).toEqual({ ok: true, value: null });
  });

  it('reports administrator rights so the caller can refuse adoption', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({ data: [{ id: 1, email: 'jdoe@metabase.seamnex.localhost', is_superuser: true }] }),
    );

    expect(await client().findUserByLogin(target, 'jdoe')).toEqual({
      ok: true,
      value: { id: '1', admin: true },
    });
  });
});

describe('MetabaseApiClient mutations', () => {
  it('resets the password with the admin key', async () => {
    productFetchMock.mockResolvedValueOnce(json({ success: true }));

    const result = await client().resetPassword(target, '7', 'next-password');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(0).url).toBe('http://metabase:3000/api/user/7/password');
    expect(call(0).init.method).toBe('PUT');
    expect(body(0)).toEqual({ password: 'next-password' });
  });

  it('deactivates the account', async () => {
    productFetchMock.mockResolvedValueOnce(json({ success: true }));

    const result = await client().disableUser(target, '7');

    expect(result).toEqual({ ok: true, value: null });
    expect(call(0).url).toBe('http://metabase:3000/api/user/7');
    expect(call(0).init.method).toBe('DELETE');
  });

  it('refuses a login pair instead of sending it as an API key', async () => {
    const result = await client().createUser(
      { ...target, credential: { kind: 'password', username: 'admin', password: 'x' } },
      user,
    );

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('API key'),
    });
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('does not echo the submitted password in a refusal', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({ message: 'Password is too common: generated-password' }, 400),
    );

    const result = await client().resetPassword(target, '7', 'generated-password');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).not.toContain('generated-password');
    expect(result.detail).toContain('********');
  });
});

describe('MetabaseApiClient.adminOnboarding', () => {
  it('delegates to the setup flow with the public name the product was configured for', async () => {
    productFetchMock.mockResolvedValueOnce(json({ 'has-user-setup': false }));

    const onboard: AdminOnboardingInput = {
      origin: 'http://metabase:3000',
      publicOrigin: target.publicOrigin,
      adminPassword: 'generated-password',
      adminPasswordIsNew: true,
      siteName: 'metabase',
    };
    const result = await client().adminOnboarding.bootstrap(onboard, { timeoutMs: 1_000 });

    expect(result).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product reports no setup token',
    });
    expect(call(0).url).toBe('http://metabase:3000/api/session/properties');
    expect(call(0).init.headers).toMatchObject({
      host: 'metabase.seamnex.localhost:8443',
      'x-forwarded-proto': 'https',
    });
  });
});

describe('MetabaseApiClient.createUser failures', () => {
  it('does not adopt an account the product never identified', async () => {
    productFetchMock.mockResolvedValueOnce(json({}));

    const result = await client().createUser(target, user);

    expect(result).toEqual({ ok: false, status: 0, detail: 'the product created no user record' });
    // No password call: there is no id to address it to.
    expect(productFetchMock).toHaveBeenCalledOnce();
  });

  it('reports an unreachable product without throwing', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const result = await client().createUser(target, user);

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (result.ok) return;
    expect(result.detail).toContain('connect ECONNREFUSED');
  });

  it('stringifies a rejection that is not an Error', async () => {
    productFetchMock.mockRejectedValueOnce('socket hang up');

    const result = await client().createUser(target, user);

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (result.ok) return;
    expect(result.detail).toContain('socket hang up');
  });
});

describe('MetabaseApiClient.findUserByLogin shapes', () => {
  it('accepts the bare-array answer an older deployment serves', async () => {
    productFetchMock.mockResolvedValueOnce(
      json([{ id: 'user-abc', email: 'jdoe@metabase.seamnex.localhost' }]),
    );

    expect(await client().findUserByLogin(target, 'jdoe')).toEqual({
      ok: true,
      value: { id: 'user-abc', admin: false },
    });
  });

  it('reports no user when the matching row carries no usable id', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({
        data: [
          { id: '', email: 'jdoe@metabase.seamnex.localhost' },
          { id: 0, email: 'jdoe@metabase.seamnex.localhost' },
        ],
      }),
    );

    expect(await client().findUserByLogin(target, 'jdoe')).toEqual({ ok: true, value: null });
  });

  it('reports no user when the answer carries no row list', async () => {
    productFetchMock.mockResolvedValueOnce(json({ data: { total: 0 } }));

    expect(await client().findUserByLogin(target, 'jdoe')).toEqual({ ok: true, value: null });
  });

  it('reports no user when the answer is not an object at all', async () => {
    productFetchMock.mockResolvedValueOnce(json(7));

    expect(await client().findUserByLogin(target, 'jdoe')).toEqual({ ok: true, value: null });
  });
});

describe('MetabaseApiClient responses without a payload', () => {
  it('accepts a 204 as an empty success', async () => {
    productFetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

    expect(await client().disableUser(target, '7')).toEqual({ ok: true, value: null });
  });

  it('accepts a 200 with an empty body as an empty success', async () => {
    productFetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));

    expect(await client().resetPassword(target, '7', 'next-password')).toEqual({
      ok: true,
      value: null,
    });
  });

  it('treats a body that cannot be read as no payload', async () => {
    productFetchMock.mockResolvedValueOnce({
      status: 200,
      text: () => Promise.reject(new Error('stream reset')),
    });

    expect(await client().resetPassword(target, '7', 'next-password')).toEqual({
      ok: true,
      value: null,
    });
  });

  it('reports a refusal whose body is not JSON by its status', async () => {
    productFetchMock.mockResolvedValueOnce(
      new Response('<html>bad gateway</html>', { status: 502 }),
    );

    expect(await client().resetPassword(target, '7', 'next-password')).toEqual({
      ok: false,
      status: 502,
      detail: 'answered 502',
    });
  });

  it('reports a refusal whose error map carries no message by its status', async () => {
    productFetchMock.mockResolvedValueOnce(json({ errors: { password: 42 } }, 400));

    expect(await client().resetPassword(target, '7', 'next-password')).toEqual({
      ok: false,
      status: 400,
      detail: 'answered 400',
    });
  });
});
