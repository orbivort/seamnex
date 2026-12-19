import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../../src/config/config';
import type { SecretsService } from '../../../../../src/modules/m15-secrets/secrets.contract';
import { AtomicCrmApiClient } from '../../../../../src/modules/m24-sign-in-relay/adapters/atomic-crm-api';
import type { ProductProvisioningTarget } from '../../../../../src/modules/m24-sign-in-relay/provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — D01-03 Atomic CRM provisioning on the pinned Supabase schema.
 *
 * The product's sign-in identity is a GoTrue `auth.users` row plus its email identity, while the
 * sales profile is created by Atomic CRM's own `handle_new_user()` trigger. The cases pin the
 * safety rails that matter because this path writes a schema the platform does not own:
 *
 *   * the invitation row is inserted so the latest `handle_new_user()` trigger accepts the user;
 *   * a new platform account can never become the first administrator;
 *   * a duplicate email rolls back and is reported as a collision so reconciliation decides;
 *   * rotation refuses an account that has administrator rights and drops GoTrue sessions;
 *   * disabling bans the account and sets the sales profile's `disabled` flag;
 *   * the database password is opened from the instance secret store and never appears in output.
 */

const { withDbMock } = vi.hoisted(() => ({ withDbMock: vi.fn() }));

vi.mock('../../../../../src/modules/m24-sign-in-relay/adapters/atomic-crm-db', () => ({
  withAtomicCrmDatabase: withDbMock,
}));

const config = { SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000 } as unknown as AppConfig;
const target: ProductProvisioningTarget = {
  instanceId: 'instance-1',
  origin: 'http://atomic-crm3:80',
  publicOrigin: 'https://atomic-crm3.seamnex.localhost:8443',
  credential: {
    kind: 'password',
    username: 'crm.admin@example.com',
    password: 'admin-password',
  },
};

const EMAIL = 'jdoe@atomic-crm3.seamnex.localhost';
const DB_PASSWORD = 'db-password-1';
const user = {
  login: 'jdoe',
  password: 'generated-password',
  firstName: 'Jane',
  lastName: 'Doe',
  email: null,
};

type QueryCall = { readonly sql: string; readonly values: readonly unknown[] };

type DatabaseOptions = {
  readonly hasAdmin?: boolean;
  readonly profile?: readonly { readonly administrator: boolean }[];
  readonly found?: readonly { readonly id: string; readonly administrator: boolean }[];
  readonly account?: readonly { readonly administrator: boolean }[];
  readonly updated?: readonly { readonly id: string }[];
  readonly throwFor?: { readonly match: RegExp; readonly error: unknown };
  readonly rollbackError?: unknown;
};

function fakeDatabase(options: DatabaseOptions = {}): {
  readonly client: {
    query: ReturnType<typeof vi.fn>;
  };
  readonly calls: QueryCall[];
} {
  const calls: QueryCall[] = [];
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values });
    if (options.throwFor?.match.test(sql) === true) throw options.throwFor.error;
    if (sql === 'ROLLBACK' && options.rollbackError !== undefined) {
      throw options.rollbackError;
    }
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: null };
    }
    if (sql.includes('SELECT EXISTS (SELECT 1 FROM public.sales WHERE administrator')) {
      return { rows: [{ has_admin: options.hasAdmin ?? true }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO public.user_invitations')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO auth.users')) return { rows: [], rowCount: 1 };
    if (sql.includes('INSERT INTO auth.identities')) return { rows: [], rowCount: 1 };
    if (sql.includes('SELECT administrator FROM public.sales WHERE user_id')) {
      return { rows: options.profile ?? [{ administrator: false }], rowCount: 1 };
    }
    if (sql.includes('SELECT u.id::text AS id')) {
      return { rows: options.found ?? [], rowCount: (options.found ?? []).length };
    }
    if (sql.includes('SELECT COALESCE(s.administrator, false) AS administrator')) {
      return { rows: options.account ?? [{ administrator: false }], rowCount: 1 };
    }
    if (sql.includes('UPDATE auth.users')) {
      return { rows: options.updated ?? [{ id: 'user-9' }], rowCount: 1 };
    }
    if (sql.includes('UPDATE public.sales')) return { rows: [], rowCount: 1 };
    if (sql.includes('DELETE FROM auth.sessions')) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  return { client: { query }, calls };
}

function makeSecrets(
  overrides: {
    readonly find?: ReturnType<typeof vi.fn>;
    readonly open?: ReturnType<typeof vi.fn>;
  } = {},
): {
  readonly service: SecretsService;
  readonly find: ReturnType<typeof vi.fn>;
  readonly open: ReturnType<typeof vi.fn>;
} {
  const metadata = {
    id: 'db-secret-1',
    scope: 'instance',
    ownerId: 'instance-1',
    name: 'ATOMIC_CRM_DB_PASSWORD',
    version: 1,
    masked: '••••',
  };
  const find =
    overrides.find ??
    vi.fn(async (_scope: string, _owner: string, name: string) =>
      name === 'ATOMIC_CRM_DB_PASSWORD' ? metadata : null,
    );
  const open = overrides.open ?? vi.fn(async () => DB_PASSWORD);
  return {
    service: { find, open } as unknown as SecretsService,
    find,
    open,
  };
}

function wire(options: DatabaseOptions = {}): {
  readonly client: AtomicCrmApiClient;
  readonly secrets: ReturnType<typeof makeSecrets>;
  readonly db: ReturnType<typeof fakeDatabase>;
} {
  const secrets = makeSecrets();
  const db = fakeDatabase(options);
  withDbMock.mockImplementationOnce(async (_config, fn: (c: unknown) => Promise<unknown>) =>
    fn(db.client),
  );
  return { client: new AtomicCrmApiClient(config, secrets.service), secrets, db };
}

function makeClient(secrets = makeSecrets().service): AtomicCrmApiClient {
  return new AtomicCrmApiClient(config, secrets);
}

beforeEach(() => {
  withDbMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AtomicCrmApiClient descriptor', () => {
  it('declares the seeded administrator env pair and the product-local name', () => {
    const client = makeClient();

    expect(client.name).toBe('atomic-crm');
    expect(client.credentialKind).toBe('password');
    expect(client.passwordVariables).toEqual({
      username: 'ATOMIC_CRM_ADMIN_EMAIL',
      password: 'ATOMIC_CRM_ADMIN_PASSWORD',
    });
  });
});

describe('AtomicCrmApiClient.createUser', () => {
  it('opens the instance DB secret and creates the GoTrue user through the invitation gate', async () => {
    const { client, secrets, db } = wire();

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({
      ok: true,
      value: { login: 'jdoe' },
    });
    const userId = (result.ok ? result.value.id : '') as string;
    expect(userId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(secrets.find).toHaveBeenCalledWith('instance', 'instance-1', 'ATOMIC_CRM_DB_PASSWORD');
    expect(secrets.open).toHaveBeenCalledWith('db-secret-1', 'relay provisioning on instance-1', {
      scope: 'instance',
      ownerId: 'instance-1',
    });
    expect(withDbMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'seamnex-atomic-crm3-db-1',
        port: 5432,
        database: 'postgres',
        user: 'postgres',
        password: DB_PASSWORD,
        timeoutMs: 1_000,
      }),
      expect.any(Function),
    );

    const sql = db.calls.map((entry) => entry.sql.trim());
    expect(sql[0]).toBe('BEGIN');
    expect(sql.some((statement) => statement.includes('public.user_invitations'))).toBe(true);
    expect(sql.some((statement) => statement.includes('INSERT INTO auth.users'))).toBe(true);
    expect(sql.some((statement) => statement.includes('INSERT INTO auth.identities'))).toBe(true);
    expect(sql[sql.length - 1]).toBe('COMMIT');

    const invitation = db.calls.find((entry) =>
      entry.sql.includes('INSERT INTO public.user_invitations'),
    );
    expect(invitation?.values).toEqual([userId]);
    const authInsert = db.calls.find((entry) => entry.sql.includes('INSERT INTO auth.users'));
    expect(authInsert?.values).toEqual([
      '00000000-0000-0000-0000-000000000000',
      userId,
      EMAIL,
      user.password,
      'Jane',
      'Doe',
    ]);
    expect(authInsert?.sql).toContain(`'{"provider":"email","providers":["email"]}'::jsonb`);
    expect(authInsert?.sql).toContain(`extensions.crypt($4, extensions.gen_salt('bf', 10))`);
    const identity = db.calls.find((entry) => entry.sql.includes('INSERT INTO auth.identities'));
    expect(identity?.values).toEqual([userId, EMAIL]);
    // The result never names the database or administrator password.
    expect(JSON.stringify(result)).not.toContain(DB_PASSWORD);
    expect(JSON.stringify(result)).not.toContain('admin-password');
  });

  it('refuses a derived address longer than the product column allows', async () => {
    const secrets = makeSecrets();
    const client = makeClient(secrets.service);

    const result = await client.createUser(target, { ...user, login: 'a'.repeat(256) });

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: 'the derived product email is not a valid address',
    });
    expect(withDbMock).not.toHaveBeenCalled();
  });

  it('refuses to create an account when the product has no administrator', async () => {
    const { client, db } = wire({ hasAdmin: false, profile: [] });

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining('no administrator'),
    });
    expect(
      db.calls.some((entry) => entry.sql.includes('INSERT INTO public.user_invitations')),
    ).toBe(false);
    expect(db.calls.some((entry) => entry.sql.includes('INSERT INTO auth.users'))).toBe(false);
    expect(db.calls.map((entry) => entry.sql)).toContain('ROLLBACK');
    expect(db.calls.map((entry) => entry.sql)).not.toContain('COMMIT');
  });

  it('rolls back when the trigger would make the platform account an administrator', async () => {
    const { client, db } = wire({ profile: [{ administrator: true }] });

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining('administrator'),
    });
    expect(db.calls.map((entry) => entry.sql)).toContain('ROLLBACK');
    expect(db.calls.map((entry) => entry.sql)).not.toContain('COMMIT');
  });

  it('rolls back when the trigger created no sales profile', async () => {
    const { client, db } = wire({ profile: [] });

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining('sales profile'),
    });
    expect(db.calls.map((entry) => entry.sql)).toContain('ROLLBACK');
  });

  it('maps a duplicate email to a collision and rolls the invitation back', async () => {
    const duplicate = Object.assign(
      new Error('duplicate key value violates unique constraint "users_email_partial_key"'),
      { code: '23505' },
    );
    const { client, db } = wire({
      throwFor: { match: /INSERT INTO auth\.users/, error: duplicate },
    });

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 409,
      detail: expect.stringContaining('already has an account'),
    });
    expect(db.calls.map((entry) => entry.sql)).toContain('ROLLBACK');
    expect(db.calls.map((entry) => entry.sql)).not.toContain('COMMIT');
  });

  it('keeps the original collision when rolling the invitation back also fails', async () => {
    const duplicate = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const { client } = wire({
      throwFor: { match: /INSERT INTO auth\.users/, error: duplicate },
      rollbackError: new Error('rollback failed'),
    });

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 409,
      detail: 'the product already has an account with this email',
    });
  });

  it('reports database errors with a missing code and non-Error rejections', async () => {
    const noCode = wire({
      throwFor: {
        match: /INSERT INTO auth\.users/,
        error: Object.assign(new Error('one'), { code: undefined }),
      },
    });
    const plain = wire({
      throwFor: { match: /INSERT INTO auth\.users/, error: 'plain database failure' },
    });

    const first = await noCode.client.createUser(target, user);
    const second = await plain.client.createUser(target, user);

    expect(first).toMatchObject({ ok: false, status: 0 });
    if (!first.ok) expect(first.detail).toContain('could not complete the operation: one');
    expect(second).toMatchObject({ ok: false, status: 0 });
    if (!second.ok) expect(second.detail).toContain('plain database failure');
  });

  it('refuses before connecting when the target carries a token or no instance', async () => {
    const secrets = makeSecrets();
    const client = makeClient(secrets.service);

    const tokenTarget = await client.createUser(
      { ...target, credential: { kind: 'bearer', token: 'admin-token' } },
      user,
    );
    const noInstance = await client.createUser(
      { origin: target.origin, publicOrigin: target.publicOrigin, credential: target.credential },
      user,
    );
    const badOrigin = await client.createUser({ ...target, origin: 'not-a-url' }, user);
    const emptyHost = await client.createUser({ ...target, origin: 'file:///tmp' }, user);

    expect(tokenTarget).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('administrator login pair'),
    });
    expect(noInstance).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('names no instance'),
    });
    expect(badOrigin).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('no reachable slug'),
    });
    expect(emptyHost).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('no reachable slug'),
    });
    expect(secrets.find).not.toHaveBeenCalled();
    expect(withDbMock).not.toHaveBeenCalled();
  });

  it('reports a missing instance DB secret without connecting', async () => {
    const find = vi.fn(async () => null);
    const secrets = makeSecrets({ find });
    const client = makeClient(secrets.service);

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('ATOMIC_CRM_DB_PASSWORD'),
    });
    expect(secrets.open).not.toHaveBeenCalled();
    expect(withDbMock).not.toHaveBeenCalled();
  });

  it('reports a lookup failure in the instance secret store as an unconfigured credential', async () => {
    const find = vi.fn(async () => {
      throw new Error('vault unreachable');
    });
    const client = makeClient(makeSecrets({ find }).service);

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('ATOMIC_CRM_DB_PASSWORD'),
    });
    expect(withDbMock).not.toHaveBeenCalled();
  });

  it('reports an unreadable instance DB secret without connecting', async () => {
    const open = vi.fn(async () => {
      throw new Error('root key unavailable');
    });
    const client = makeClient(makeSecrets({ open }).service);

    const result = await client.createUser(target, user);

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('could not be opened'),
    });
    expect(withDbMock).not.toHaveBeenCalled();
  });

  it('redacts the database password from a connection failure', async () => {
    const secrets = makeSecrets();
    withDbMock.mockRejectedValueOnce(
      new Error(`connect failed while authenticating with ${DB_PASSWORD}`),
    );
    const client = makeClient(secrets.service);

    const result = await client.createUser(target, user);

    expect(result).toMatchObject({ ok: false, status: 0 });
    expect(result.ok ? '' : result.detail).not.toContain(DB_PASSWORD);
    expect(result.ok ? '' : result.detail).toContain('********');
  });
});

describe('AtomicCrmApiClient.findUserByLogin', () => {
  it('finds the account by derived email and reports administrator rights', async () => {
    const { client, db } = wire({
      found: [{ id: 'user-9', administrator: true }],
    });

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toEqual({ ok: true, value: { id: 'user-9', admin: true } });
    const query = db.calls[0];
    expect(query?.sql).toContain('lower(u.email) = lower($1)');
    expect(query?.sql).toContain('u.is_sso_user = false');
    expect(query?.values).toEqual([EMAIL]);
  });

  it('answers null when no account carries that email', async () => {
    const { client } = wire({ found: [] });

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: null,
    });
  });

  it('keeps a non-administrator flag false rather than undefined', async () => {
    const { client } = wire({
      found: [{ id: 'user-9', administrator: false }],
    });

    await expect(client.findUserByLogin(target, 'jdoe')).resolves.toEqual({
      ok: true,
      value: { id: 'user-9', admin: false },
    });
  });

  it('refuses the wrong credential shape without opening the database', async () => {
    const secrets = makeSecrets();
    const client = makeClient(secrets.service);

    const result = await client.findUserByLogin(
      { ...target, credential: { kind: 'bearer', token: 'token' } },
      'jdoe',
    );

    expect(result).toMatchObject({ ok: false, status: 0, detail: expect.stringContaining('pair') });
    expect(secrets.find).not.toHaveBeenCalled();
  });

  it('maps a lookup query failure to a redacted database failure', async () => {
    const { client } = wire({
      throwFor: { match: /SELECT u\.id::text AS id/, error: new Error('lookup failed') },
    });

    const result = await client.findUserByLogin(target, 'jdoe');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('lookup failed');
  });
});

describe('AtomicCrmApiClient.resetPassword', () => {
  it('re-passwords a non-administrator and deletes GoTrue sessions', async () => {
    const { client, db } = wire({
      account: [{ administrator: false }],
      updated: [{ id: 'user-9' }],
    });

    const result = await client.resetPassword(target, 'user-9', 'new-password');

    expect(result).toEqual({ ok: true, value: null });
    const statements = db.calls.map((entry) => entry.sql);
    expect(statements[0]).toBe('BEGIN');
    expect(statements.some((sql) => sql.includes('extensions.crypt($2'))).toBe(true);
    expect(statements.some((sql) => sql.includes('DELETE FROM auth.sessions'))).toBe(true);
    expect(statements[statements.length - 1]).toBe('COMMIT');
    const update = db.calls.find((entry) => entry.sql.includes('UPDATE auth.users'));
    expect(update?.values).toEqual(['user-9', 'new-password']);
    expect(statements.some((sql) => sql.includes('UPDATE public.sales'))).toBe(false);
    expect(JSON.stringify(result)).not.toContain('new-password');
  });

  it('refuses to reset an account with administrator rights', async () => {
    const { client, db } = wire({
      account: [{ administrator: true }],
      updated: [{ id: 'user-9' }],
    });

    const result = await client.resetPassword(target, 'user-9', 'new-password');

    expect(result).toEqual({
      ok: false,
      status: 0,
      detail: expect.stringContaining('administrator'),
    });
    expect(db.calls.some((entry) => entry.sql.includes('UPDATE auth.users'))).toBe(false);
    expect(db.calls.map((entry) => entry.sql)).toContain('ROLLBACK');
  });

  it('answers not found when the account is missing', async () => {
    const { client, db } = wire({ account: [], updated: [] });

    const result = await client.resetPassword(target, 'missing', 'new-password');

    expect(result).toMatchObject({ ok: false, status: 404 });
    expect(db.calls.some((entry) => entry.sql.includes('UPDATE auth.users'))).toBe(false);
  });

  it('answers not found when the account exists but the password update changes no row', async () => {
    const { client } = wire({ account: [{ administrator: false }], updated: [] });

    const result = await client.resetPassword(target, 'vanished', 'new-password');

    expect(result).toEqual({
      ok: false,
      status: 404,
      detail: 'the product account does not exist',
    });
  });

  it('reports a password update failure even when the rollback also fails', async () => {
    const { client } = wire({
      account: [{ administrator: false }],
      throwFor: { match: /UPDATE auth\.users/, error: new Error('update failed') },
      rollbackError: new Error('rollback failed'),
    });

    const result = await client.resetPassword(target, 'user-9', 'new-password');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('update failed');
  });
});

describe('AtomicCrmApiClient.disableUser', () => {
  it('bans the account for ten years, disables the sales profile and drops sessions', async () => {
    const { client, db } = wire({ updated: [{ id: 'user-9' }] });

    const result = await client.disableUser(target, 'user-9');

    expect(result).toEqual({ ok: true, value: null });
    const statements = db.calls.map((entry) => entry.sql);
    expect(statements[0]).toBe('BEGIN');
    expect(statements[statements.length - 1]).toBe('COMMIT');
    const ban = db.calls.find((entry) => entry.sql.includes('banned_until'));
    expect(ban?.values).toEqual(['user-9', '10 years']);
    expect(db.calls.some((entry) => entry.sql.includes('DELETE FROM auth.sessions'))).toBe(true);
    const disable = db.calls.find((entry) => entry.sql.includes('UPDATE public.sales'));
    expect(disable?.values).toEqual(['user-9']);
    expect(disable?.sql).toContain('disabled = true');
  });

  it('answers not found without touching sessions or the sales row', async () => {
    const { client, db } = wire({ updated: [] });

    const result = await client.disableUser(target, 'missing');

    expect(result).toMatchObject({ ok: false, status: 404 });
    expect(db.calls.some((entry) => entry.sql.includes('DELETE FROM auth.sessions'))).toBe(false);
    expect(db.calls.some((entry) => entry.sql.includes('UPDATE public.sales'))).toBe(false);
    expect(db.calls.map((entry) => entry.sql)).toContain('ROLLBACK');
  });

  it('redacts the database password from a query failure', async () => {
    const { client } = wire({
      throwFor: {
        match: /UPDATE auth\.users/,
        error: Object.assign(new Error(`query failed on connection using ${DB_PASSWORD}`), {
          code: '08006',
        }),
      },
    });

    const result = await client.disableUser(target, 'user-9');

    expect(result).toMatchObject({ ok: false, status: 0 });
    expect(result.ok ? '' : result.detail).not.toContain(DB_PASSWORD);
    expect(result.ok ? '' : result.detail).toContain('********');
  });

  it('reports a disable failure even when the rollback also fails', async () => {
    const { client } = wire({
      throwFor: { match: /UPDATE auth\.users/, error: new Error('disable failed') },
      rollbackError: new Error('rollback failed'),
    });

    const result = await client.disableUser(target, 'user-9');

    expect(result).toMatchObject({ ok: false, status: 0 });
    if (!result.ok) expect(result.detail).toContain('disable failed');
  });
});
