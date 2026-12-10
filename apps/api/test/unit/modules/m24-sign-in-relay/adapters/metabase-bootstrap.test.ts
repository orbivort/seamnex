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
