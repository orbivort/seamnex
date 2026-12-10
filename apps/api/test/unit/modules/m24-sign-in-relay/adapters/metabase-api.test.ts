import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../../src/config/config';
import { MetabaseApiClient } from '../../../../../src/modules/m24-sign-in-relay/adapters/metabase-api';
import type { ProductProvisioningTarget } from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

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
