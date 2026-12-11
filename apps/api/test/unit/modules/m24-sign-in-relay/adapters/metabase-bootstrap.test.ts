import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootstrapMetabaseAdmin } from '../../../../../src/modules/m24-sign-in-relay/adapters/metabase-bootstrap';
import type { AdminOnboardingInput } from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Onboarding — D11 Metabase, from no administrator to an API key.
 *
 * The cases pin the four properties that make this safe to run without a person:
 *
 *   * it completes `/setup` only when the product says no user exists;
 *   * it presents a password only when that password was stored by an earlier attempt — an
 *     administrator the platform did not create is refused before anything is submitted;
 *   * the setup token and the session id travel where the product expects them, and the key is
 *     created in the Administrators group;
 *   * a refused or unreachable product is reported as a reason, never as a token.
 */

const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));

vi.mock('../../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const input: AdminOnboardingInput = {
  origin: 'http://metabase:3000',
  publicOrigin: 'https://metabase.seamnex.localhost:8443',
  adminPassword: 'generated-password',
  adminPasswordIsNew: true,
  siteName: 'metabase',
};

const options = { timeoutMs: 1_000 };
const ADMIN_EMAIL = 'admin@metabase.seamnex.localhost';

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

const groups = [
  { id: 1, name: 'All Users' },
  { id: 2, name: 'Administrators' },
];

afterEach(() => {
  productFetchMock.mockReset();
});

describe('bootstrapMetabaseAdmin on a fresh instance', () => {
  it('completes setup, revokes any key left under its name, and creates the replacement', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ unmasked_key: 'mb_key' }));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toEqual({ ok: true, token: 'mb_key', adminEmail: ADMIN_EMAIL });

    const properties = call(0);
    expect(properties.url).toBe('http://metabase:3000/api/session/properties');
    expect(properties.init.headers).toMatchObject({
      host: 'metabase.seamnex.localhost:8443',
      'x-forwarded-proto': 'https',
    });

    const setup = call(1);
    expect(setup.url).toBe('http://metabase:3000/api/setup');
    expect(setup.init.method).toBe('POST');
    expect(body(1)).toEqual({
      token: 'setup-token-1',
      user: {
        first_name: 'Seamnex',
        last_name: 'Administrator',
        email: ADMIN_EMAIL,
        password: 'generated-password',
        site_name: 'metabase',
      },
      prefs: { site_name: 'metabase', site_locale: 'en', allow_tracking: false },
    });

    // The session id from setup is the credential for the administrator calls; the API key is not
    // presented before it exists.
    expect(call(2).init.headers).toMatchObject({ 'x-metabase-session': 'session-1' });
    expect(call(4).init.headers).toMatchObject({ 'x-metabase-session': 'session-1' });
    expect(call(4).init.headers).not.toHaveProperty('x-api-key');

    expect(call(2).url).toBe('http://metabase:3000/api/permissions/group');
    expect(call(3).url).toBe('http://metabase:3000/api/api-key');
    expect(call(3).init.method).toBe('GET');
    expect(call(4).url).toBe('http://metabase:3000/api/api-key');
    expect(body(4)).toEqual({ name: 'seamnex-relay', group_id: 2 });
  });

  it('revokes the key it left behind and leaves other keys alone', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      .mockResolvedValueOnce(json({ id: 'session-2' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(
        json([
          { id: 9, name: 'seamnex-relay' },
          { id: 3, name: 'reporting' },
        ]),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ unmasked_key: 'mb_recovered' }));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stored-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toEqual({ ok: true, token: 'mb_recovered', adminEmail: ADMIN_EMAIL });
    expect(call(4).url).toBe('http://metabase:3000/api/api-key/9');
    expect(call(4).init.method).toBe('DELETE');
    // The operator's own key is not the platform's to revoke.
    expect(
      productFetchMock.mock.calls.some((entry) => String(entry[0]).endsWith('/api-key/3')),
    ).toBe(false);
    expect(body(5)).toEqual({ name: 'seamnex-relay', group_id: 2 });
  });

  it('reports a product that is not up instead of attempting setup', async () => {
    productFetchMock.mockResolvedValueOnce(json({}, 503));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    expect(productFetchMock).toHaveBeenCalledOnce();
  });

  it('reports a missing setup token as a changed form', async () => {
    productFetchMock.mockResolvedValueOnce(json({ 'has-user-setup': false }));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
  });
});

describe('bootstrapMetabaseAdmin on an instance that already has an administrator', () => {
  it('refuses to submit a freshly generated password', async () => {
    productFetchMock.mockResolvedValueOnce(json({ 'has-user-setup': true }));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'admin_exists' });
    // One call: the refusal happens before any password is presented.
    expect(productFetchMock).toHaveBeenCalledOnce();
  });

  it('signs in with the stored password and recovers a lost key', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      .mockResolvedValueOnce(json({ id: 'session-2' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ unmasked_key: 'mb_recovered' }));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stored-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toEqual({ ok: true, token: 'mb_recovered', adminEmail: ADMIN_EMAIL });
    expect(call(1).url).toBe('http://metabase:3000/api/session');
    expect(body(1)).toEqual({ username: ADMIN_EMAIL, password: 'stored-password' });
  });

  it('treats a refused stored password as a verdict, not a retry', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      .mockResolvedValueOnce(json({}, 401));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stale-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
    expect(productFetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('bootstrapMetabaseAdmin when setup completes between the calls', () => {
  it('falls back to the stored password after a refused setup', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ message: 'Setup has already been completed.' }, 400))
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      .mockResolvedValueOnce(json({ id: 'session-3' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ unmasked_key: 'mb_after_race' }));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stored-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toEqual({ ok: true, token: 'mb_after_race', adminEmail: ADMIN_EMAIL });
    // The re-read is what distinguishes "someone else finished" from "the product broke".
    expect(call(2).url).toBe('http://metabase:3000/api/session/properties');
    expect(call(3).url).toBe('http://metabase:3000/api/session');
  });

  it('does not submit the generated password when someone else completed setup', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ message: 'Setup has already been completed.' }, 400))
      .mockResolvedValueOnce(json({ 'has-user-setup': true }));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'admin_exists' });
    expect(productFetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('bootstrapMetabaseAdmin failures after setup', () => {
  it('reports a product that lists no Administrators group', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json([{ id: 1, name: 'All Users' }]));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
  });

  it('reports a refused key creation with the product’s own message', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ message: 'Not allowed to create an API key.' }, 403));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({
      ok: false,
      reason: 'form_changed',
      detail: expect.stringContaining('Not allowed to create an API key.'),
    });
  });
});

describe('bootstrapMetabaseAdmin session answers', () => {
  it('reports setup that completed without a session id', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({}))
      // The refusal is a setup answer, so the flow re-reads once before giving up.
      .mockResolvedValueOnce(json({ 'has-user-setup': false }));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product completed setup without a session',
    });
  });

  it('reports a sign-in answer that carries no session id', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      .mockResolvedValueOnce(json({}));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stored-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toEqual({
      ok: false,
      reason: 'session_unconfirmed',
      detail: 'the product accepted the password without a session',
    });
  });

  it('maps a server error during sign-in to product_unavailable', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      // No body at all: the failure is reported by its status, not by an invented message.
      .mockResolvedValueOnce(new Response('', { status: 500 }));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stored-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 500',
    });
  });
});

describe('bootstrapMetabaseAdmin transport failures', () => {
  it('reports a product that cannot be reached, from an Error', async () => {
    productFetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    expect(result).toHaveProperty('detail', expect.stringContaining('connect ECONNREFUSED'));
  });

  it('reports a rejection that is not an Error', async () => {
    productFetchMock.mockRejectedValueOnce('connection reset');

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'product_unavailable' });
    expect(result).toHaveProperty('detail', expect.stringContaining('connection reset'));
  });

  it('treats a refusal whose body is not JSON as no message', async () => {
    productFetchMock.mockResolvedValueOnce(new Response('<html>oops</html>', { status: 502 }));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 502',
    });
  });

  it('treats a properties body that cannot be read as no setup token', async () => {
    productFetchMock.mockResolvedValueOnce({
      status: 200,
      text: () => Promise.reject(new Error('stream reset')),
    });

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product reports no setup token',
    });
  });
});

describe('bootstrapMetabaseAdmin error messages', () => {
  it('reads the first non-empty message from the product error map', async () => {
    productFetchMock.mockResolvedValueOnce(
      json({ errors: { email: '', name: 'Required field' } }, 400),
    );

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product answered 400: Required field',
    });
  });

  it('ignores an error map whose entries are not messages', async () => {
    productFetchMock.mockResolvedValueOnce(json({ errors: { email: 42 } }, 400));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product answered 400',
    });
  });

  it('treats a properties answer that is a list as no setup token', async () => {
    productFetchMock.mockResolvedValueOnce(json([]));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product reports no setup token',
    });
  });
});

describe('bootstrapMetabaseAdmin after a setup race', () => {
  it('reports the original setup refusal when the product still has no user', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ message: 'setup refused' }, 500))
      .mockResolvedValueOnce(json({ 'has-user-setup': false }));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 500: setup refused',
    });
  });

  it('reports a refused stored password after another process completed setup', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ message: 'already set up' }, 400))
      .mockResolvedValueOnce(json({ 'has-user-setup': true }))
      .mockResolvedValueOnce(json({}, 401));

    const result = await bootstrapMetabaseAdmin(
      { ...input, adminPassword: 'stored-password', adminPasswordIsNew: false },
      options,
    );

    expect(result).toMatchObject({ ok: false, reason: 'credential_rejected' });
  });
});

describe('bootstrapMetabaseAdmin group and key failures', () => {
  it('reports a product that refuses to list its groups', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json({ message: 'forbidden' }, 403));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product answered 403: forbidden',
    });
  });

  it('reports a group answer that is not a list', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json({ data: groups }));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
    expect(result).toHaveProperty('detail', expect.stringContaining('no Administrators group'));
  });

  it('reports a product that refuses to list its keys', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json({ message: 'forbidden' }, 403));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toMatchObject({ ok: false, reason: 'form_changed' });
    expect(result).toHaveProperty('detail', expect.stringContaining('forbidden'));
  });

  it('creates the key when the key list is not a list', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json({ data: [] }))
      .mockResolvedValueOnce(json({ unmasked_key: 'mb_key' }));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: true,
      token: 'mb_key',
      adminEmail: ADMIN_EMAIL,
    });
    // The fourth call is the create, not a delete of a row it could not read.
    expect(call(4).url).toBe('http://metabase:3000/api/api-key');
    expect(call(4).init.method).toBe('POST');
  });

  it('ignores key rows it cannot address', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(
        json([
          { name: 'seamnex-relay' },
          { id: true, name: 'seamnex-relay' },
          { id: 3, name: 'reporting' },
        ]),
      )
      .mockResolvedValueOnce(json({ unmasked_key: 'mb_key' }));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: true,
      token: 'mb_key',
      adminEmail: ADMIN_EMAIL,
    });
    expect(
      productFetchMock.mock.calls.some((entry) => String(entry[0]).includes('/api-key/')),
    ).toBe(false);
  });

  it('reports a key it cannot revoke', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json([{ id: 9, name: 'seamnex-relay' }]))
      .mockResolvedValueOnce(json({ message: 'cannot delete' }, 500));

    const result = await bootstrapMetabaseAdmin(input, options);

    expect(result).toEqual({
      ok: false,
      reason: 'product_unavailable',
      detail: 'the product answered 500: cannot delete',
    });
    expect(call(4).url).toBe('http://metabase:3000/api/api-key/9');
  });

  it('reports a created key with no value', async () => {
    productFetchMock
      .mockResolvedValueOnce(json({ 'has-user-setup': false, 'setup-token': 'setup-token-1' }))
      .mockResolvedValueOnce(json({ id: 'session-1' }))
      .mockResolvedValueOnce(json(groups))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ name: 'seamnex-relay' }));

    expect(await bootstrapMetabaseAdmin(input, options)).toEqual({
      ok: false,
      reason: 'form_changed',
      detail: 'the product created no key value',
    });
  });
});
