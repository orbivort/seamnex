import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperationWrite } from '@seamnex/domain';
import { fakeDb, type Route } from '../../../support/fakes';
import { BrokeredCredentialService } from '../../../../src/modules/m14-credential-broker/credential-broker.service';
import {
  parseWriteDescriptor,
  writeDescriptorDigest,
} from '../../../../src/common/workflow/write-descriptor';

/** The digest the broker stores: a scope's `token_hash`, recomputed from a token. */
const digestOf = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * The broker mints a credential that a workflow node can use for one operation. Three rules are
 * asserted here because none of them is expressible in the table: the scope is bounded by the
 * declared granularity (C-11 refuses writes on `account`, everything on `none`), the TTL is clamped,
 * and an idempotent retry returns the row that already exists instead of minting a second secret.
 */
const h = vi.hoisted(() => ({ withTransaction: vi.fn() }));
vi.mock('@seamnex/db', () => ({ withTransaction: h.withTransaction }));

type Setup = {
  db: ReturnType<typeof fakeDb>;
  audit: { lockChain: ReturnType<typeof vi.fn>; append: ReturnType<typeof vi.fn> };
  secrets: { put: ReturnType<typeof vi.fn>; open: ReturnType<typeof vi.fn> };
  service: BrokeredCredentialService;
};

function setup(
  options: { granularity?: string; routes?: Parameters<typeof fakeDb>[0] } = {},
): Setup {
  const db = fakeDb([
    ['seamnex_effective_granularity', [{ granularity: options.granularity ?? 'scoped' }]],
    ...(options.routes ?? []),
    // ADR-BE-45: an `account` write is refused unless every named operation has a live grant.
    // The default is "none granted"; a test that grants one passes its own row above.
    ['seamnex_granted_operations', []],
    // Activation asks whether this version already minted a scope before it mints another one. The
    // default is "no", and it is last so a test's own row for the same statement wins.
    ['SELECT id, secret_ref, token_hash, expires_at, mode, operations', []],
  ]);
  h.withTransaction.mockImplementation(async (_pool: unknown, fn: (tx: unknown) => unknown) =>
    fn(db.client),
  );
  const audit = {
    lockChain: vi.fn(async () => undefined),
    append: vi.fn(async () => undefined),
  };
  const secrets = {
    put: vi.fn(async (_scope: string, _ownerId: string, _name: string, _value: string) => ({
      id: 'secret-row-1',
    })),
    open: vi.fn(async () => 'seamnex_reused_token'),
  };
  const service = new BrokeredCredentialService(db.pool, audit as never, secrets as never);
  return { db, audit, secrets, service };
}

const INPUT = {
  instanceId: 'inst-1',
  workflowId: 'wf-1',
  operations: ['orders.read'],
  mode: 'read' as const,
  ttlSeconds: 900,
};

beforeEach(() => {
  h.withTransaction.mockReset();
});

describe('mint: granularity gate', () => {
  it('refuses every workflow when the product exposes no API credential', async () => {
    const { service, secrets } = setup({ granularity: 'none' });

    await expect(service.mint(INPUT)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      status: 422,
      detail: expect.stringContaining('no API credential'),
    });
    expect(secrets.put).not.toHaveBeenCalled();
  });

  it('refuses a write on an account-wide credential that no operation has granted', async () => {
    const { service } = setup({ granularity: 'account' });

    await expect(service.mint({ ...INPUT, mode: 'write' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      remediation: expect.stringContaining('Ask the domain owner to grant'),
      detail: expect.stringContaining('granted per operation'),
    });
  });

  it('refuses a write when only some of the named operations are granted', async () => {
    const { service } = setup({
      granularity: 'account',
      routes: [['seamnex_granted_operations', [{ operations: ['orders.write'] }]]],
    });

    await expect(
      service.mint({
        ...INPUT,
        mode: 'write',
        operations: ['orders.write', 'contacts.write'],
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('mints a write scope for an account product when every operation is granted (W2)', async () => {
    const { service } = setup({
      granularity: 'account',
      routes: [
        ['seamnex_granted_operations', [{ operations: ['orders.write'] }]],
        ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
        ['INSERT INTO credential_scope', [{ id: 'scope-1' }]],
        ['SELECT secret_ref, token_hash, expires_at', []],
      ],
    });

    await expect(
      service.mint({ ...INPUT, mode: 'write', operations: ['orders.write'] }),
    ).resolves.toMatchObject({ scopeId: 'scope-1', mode: 'write' });
  });

  it('allows a read on an account-wide credential', async () => {
    const { service } = setup({
      granularity: 'account',
      routes: [
        ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
        ['INSERT INTO credential_scope', [{ id: 'scope-1' }]],
        ['SELECT secret_ref, token_hash, expires_at', []],
      ],
    });

    await expect(service.mint(INPUT)).resolves.toMatchObject({ scopeId: 'scope-1' });
  });

  it('treats an unknown granularity as none', async () => {
    const { service } = setup({ granularity: 'nonsense' });
    await expect(service.mint(INPUT)).rejects.toMatchObject({ status: 422 });
  });
});

describe('verifyToken', () => {
  const SCOPE = {
    id: 'scope-1',
    instance_id: 'inst-1',
    workflow_id: 'wf-1',
    version_id: 'v1',
    operations: ['orders.read'],
    mode: 'write',
    expires_at: new Date('2030-01-01T00:00:00Z'),
  };

  it('resolves a token to the scope behind its digest', async () => {
    const { db, service } = setup({ routes: [['FROM credential_scope s', [SCOPE]]] });

    const verified = await service.verifyToken('seamnex_abc');

    expect(verified).toMatchObject({
      scopeId: 'scope-1',
      instanceId: 'inst-1',
      workflowId: 'wf-1',
      versionId: 'v1',
      mode: 'write',
      operations: ['orders.read'],
    });
    const params = db.calls.find((call) => call.sql.includes('FROM credential_scope s'))?.params;
    // The lookup is by digest: the token itself never reaches a query, a log line or the table.
    expect(String(params?.[0])).toMatch(/^[0-9a-f]{64}$/);
    expect(String(params?.[0])).not.toContain('seamnex_abc');
  });

  it('answers null for a token the table no longer honours', async () => {
    const { service } = setup({ routes: [['FROM credential_scope s', []]] });

    await expect(service.verifyToken('seamnex_gone')).resolves.toBeNull();
  });

  it('does not query at all for a value that is not a broker token', async () => {
    const { db, service } = setup();

    await expect(service.verifyToken('not-a-token')).resolves.toBeNull();
    expect(db.calls.some((call) => call.sql.includes('token_hash'))).toBe(false);
  });
});

describe('mint: scope creation', () => {
  /**
   * The statements a successful mint issues. The read-back answers with the digest the insert just
   * wrote, which is what a healthy row holds — answering a different one would take the repoint path
   * and issue statements this route set does not cover.
   */
  function routes(overrides: readonly Route[] = []): Route[] {
    let digest = '';
    return [
      ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
      [
        'INSERT INTO credential_scope',
        (_sql: string, params: readonly unknown[]) => {
          digest = String(params[6]);
          return [{ id: 'scope-1' }];
        },
      ],
      [
        'SELECT secret_ref, token_hash, expires_at',
        () => [
          {
            secret_ref: 'secret-row-1',
            token_hash: digest,
            expires_at: new Date('2030-01-01T00:00:00Z'),
          },
        ],
      ],
      ...overrides,
    ] as Route[];
  }

  it('stores the secret in M15, records the scope, audits it and returns the expiry', async () => {
    const { db, audit, secrets, service } = setup({ routes: routes() });

    const result = await service.mint({ ...INPUT, idempotencyKey: 'key-1' });

    expect(result).toEqual({
      scopeId: 'scope-1',
      secretRef: 'secret-row-1',
      // The plaintext exists once, for the n8n credential activation writes; the table keeps a digest.
      token: expect.stringMatching(/^seamnex_[0-9a-f]{64}$/),
      expiresAt: '2030-01-01T00:00:00.000Z',
      mode: 'read',
      operations: ['orders.read'],
    });
    expect(secrets.put).toHaveBeenCalledWith(
      'workflow',
      'wf-1',
      expect.stringMatching(/^scope_[0-9a-f]{32}$/),
      expect.stringMatching(/^seamnex_[0-9a-f]{64}$/),
    );
    expect(audit.lockChain).toHaveBeenCalledOnce();
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'credential.scope.minted',
        targetId: 'scope-1',
        detail: expect.objectContaining({ ttl: 900, mode: 'read' }),
      }),
      expect.anything(),
    );

    const insert = db.calls.find((call) => call.sql.includes('INSERT INTO credential_scope'));
    expect(insert?.params).toEqual([
      'inst-1',
      'wf-1',
      'v1',
      ['orders.read'],
      'read',
      'secret-row-1',
      // SHA-256 of the token: a copy of the table yields nothing the broker would accept.
      expect.stringMatching(/^[0-9a-f]{64}$/),
      '900',
      'key-1',
    ]);
  });

  it('clamps a too-short TTL up to one minute and a too-long one down to 90 days', async () => {
    const short = setup({ routes: routes() });
    await short.service.mint({ ...INPUT, ttlSeconds: 5 });
    expect(
      short.db.calls.find((call) => call.sql.includes('INSERT INTO credential_scope'))?.params[7],
    ).toBe('60');

    const long = setup({ routes: routes() });
    await long.service.mint({ ...INPUT, ttlSeconds: 10 * 365 * 24 * 3_600 });
    expect(
      long.db.calls.find((call) => call.sql.includes('INSERT INTO credential_scope'))?.params[7],
    ).toBe(String(90 * 24 * 60 * 60));
  });

  it('uses a default secret key when no idempotency key is supplied', async () => {
    const { db, secrets, service } = setup({ routes: routes() });

    await service.mint(INPUT);

    expect(secrets.put).toHaveBeenCalledWith(
      'workflow',
      'wf-1',
      'scope_default',
      expect.any(String),
    );
    expect(
      db.calls.find((call) => call.sql.includes('INSERT INTO credential_scope'))?.params[8],
    ).toBeNull();
  });

  it('derives the same secret name from the same idempotency key on a retried activation', async () => {
    const first = setup({ routes: routes() });
    await first.service.mint({ ...INPUT, idempotencyKey: 'k'.repeat(80) });
    const second = setup({ routes: routes() });
    await second.service.mint({ ...INPUT, idempotencyKey: 'k'.repeat(80) });

    const nameOf = (s: Setup) => s.secrets.put.mock.calls[0]?.[2];
    expect(nameOf(first)).toBe(nameOf(second));
    expect(nameOf(first)).toMatch(/^scope_[0-9a-f]{32}$/);
  });

  /**
   * Activation keys every product by `<workflow id>:<entry key>:<mode>`, and a workflow id is a
   * 36-character UUID — so a name built from the first 32 characters was the workflow alone. Two
   * products of one workflow then shared one secret row, `put` answered with a new version of it, and
   * each mint overwrote the token the previous product had been given (found on a live scope whose
   * digest no longer matched its own secret).
   */
  it('files two products of one workflow under different secret names', async () => {
    const workflowId = '3e70e550-264a-4f36-8732-2ac05f20329f';
    const write = setup({ routes: routes() });
    await write.service.mint({ ...INPUT, idempotencyKey: `${workflowId}:D01-01:write` });
    const read = setup({ routes: routes() });
    await read.service.mint({ ...INPUT, idempotencyKey: `${workflowId}:D07-01:read` });

    const nameOf = (s: Setup) => s.secrets.put.mock.calls[0]?.[2];
    expect(nameOf(write)).not.toBe(nameOf(read));
  });

  it('records a null version when the workflow has no current version', async () => {
    const { db, service } = setup({
      routes: [
        ['FROM workflow WHERE id', []],
        ['INSERT INTO credential_scope', [{ id: 'scope-1' }]],
        ['SELECT secret_ref, token_hash, expires_at', []],
      ],
    });

    const result = await service.mint(INPUT);

    expect(
      db.calls.find((call) => call.sql.includes('INSERT INTO credential_scope'))?.params[2],
    ).toBeNull();
    // No row back from the read: the values from the insert path are used instead.
    expect(result.secretRef).toBe('secret-row-1');
    expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('reuses the version scope instead of minting a second live token', async () => {
    const { db, audit, secrets, service } = setup({
      routes: [
        [
          'SELECT id, secret_ref, token_hash, expires_at, mode, operations',
          [
            {
              id: 'scope-existing',
              secret_ref: 'secret-row-1',
              // The digest of the value the store still holds: this is what makes the reuse safe.
              token_hash: digestOf('seamnex_reused_token'),
              expires_at: new Date('2031-01-01T00:00:00Z'),
              mode: 'read',
              operations: ['orders.read'],
            },
          ],
        ],
      ],
    });

    const result = await service.mint({ ...INPUT, idempotencyKey: 'retry' });

    expect(result).toMatchObject({
      scopeId: 'scope-existing',
      secretRef: 'secret-row-1',
      // The token n8n already carries is the one that stays valid: it is opened, never regenerated.
      token: 'seamnex_reused_token',
      mode: 'read',
    });
    expect(secrets.put).not.toHaveBeenCalled();
    expect(secrets.open).toHaveBeenCalledWith('secret-row-1', expect.any(String), {
      scope: 'workflow',
      ownerId: 'wf-1',
    });
    // A retry is not a new mint, so it writes no row and is not audited a second time.
    expect(db.calls.some((call) => call.sql.includes('INSERT INTO credential_scope'))).toBe(false);
    expect(audit.append).not.toHaveBeenCalled();
  });

  /**
   * NFR-4.14 — a rotation exists to replace a token that is still valid, so it must not take the
   * reuse path: that path returns the very value the rotation was asked to retire. The unique index
   * on `idempotency_key` means the caller also passes a per-generation key; here the key matches the
   * live row, which is exactly the state rotation runs in.
   */
  it('mints a new token when the caller asks to rotate, instead of reopening the live one', async () => {
    let digest = '';
    const { db, secrets, service } = setup({
      routes: [
        ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
        [
          'SELECT id, secret_ref, token_hash, expires_at, mode, operations',
          [
            {
              id: 'scope-live',
              secret_ref: 'old-secret-row',
              token_hash: digestOf('seamnex_old_token'),
              expires_at: new Date('2031-01-01T00:00:00Z'),
              mode: 'read',
              operations: ['orders.read'],
            },
          ],
        ],
        [
          'INSERT INTO credential_scope',
          (_sql: string, params: readonly unknown[]) => {
            digest = String(params[6]);
            return [{ id: 'scope-new' }];
          },
        ],
        [
          'SELECT secret_ref, token_hash, expires_at',
          () => [
            {
              secret_ref: 'secret-row-1',
              token_hash: digest,
              expires_at: new Date('2031-04-01T00:00:00Z'),
            },
          ],
        ],
      ],
    });

    const result = await service.mint({ ...INPUT, idempotencyKey: 'retry', rotate: true });

    expect(result.scopeId).toBe('scope-new');
    expect(result.token).toMatch(/^seamnex_[0-9a-f]{64}$/);
    expect(result.token).not.toBe('seamnex_old_token');
    // The live scope was never even looked up: reuse is what a rotation must not do.
    expect(db.calls.some((call) => call.sql.includes('SELECT id, secret_ref'))).toBe(false);
    expect(secrets.put).toHaveBeenCalledOnce();
  });

  it('fails when neither the insert nor the idempotency lookup finds a row', async () => {
    const { service } = setup({
      routes: [
        ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
        ['INSERT INTO credential_scope', []],
        ['SELECT id FROM credential_scope', []],
      ],
    });

    await expect(service.mint(INPUT)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  /**
   * The live defect: two scopes of one workflow shared a secret row, so one of them held a digest
   * minted from a value its own `secret_ref` no longer contained. Reusing that value would hand the
   * read-only product the write token, which the broker resolves to the other scope.
   */
  it('mints a new token when the existing row no longer owns the value behind its secret', async () => {
    const { audit, secrets, service } = setup({
      routes: [
        [
          'SELECT id, secret_ref, token_hash, expires_at, mode, operations',
          [
            {
              id: 'scope-existing',
              secret_ref: 'shared-secret',
              token_hash: digestOf('some-other-products-token'),
              expires_at: new Date('2031-01-01T00:00:00Z'),
              mode: 'read',
              operations: ['orders.read'],
            },
          ],
        ],
        ...routes(),
      ],
    });

    const result = await service.mint({ ...INPUT, idempotencyKey: 'retry' });

    expect(secrets.put).toHaveBeenCalledOnce();
    expect(result.token).toMatch(/^seamnex_[0-9a-f]{64}$/);
    expect(result.token).not.toBe('seamnex_reused_token');
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'credential.scope.minted' }),
      expect.anything(),
    );
  });

  it('adopts the token a concurrent activation published', async () => {
    const { db, secrets, service } = setup({
      routes: [
        ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
        // The insert lost the race: another activation already recorded the scope for this key.
        ['INSERT INTO credential_scope', []],
        ['SELECT id FROM credential_scope', [{ id: 'scope-winner' }]],
        [
          'SELECT secret_ref, token_hash, expires_at',
          [
            {
              secret_ref: 'winner-secret',
              token_hash: digestOf('seamnex_reused_token'),
              expires_at: new Date('2030-01-01T00:00:00Z'),
            },
          ],
        ],
      ],
    });

    const result = await service.mint({ ...INPUT, idempotencyKey: 'race' });

    expect(result).toMatchObject({
      scopeId: 'scope-winner',
      secretRef: 'winner-secret',
      token: 'seamnex_reused_token',
    });
    expect(secrets.put).toHaveBeenCalledOnce();
    // The winner's association is intact, so nothing is rewritten.
    expect(db.calls.some((call) => call.sql.includes('UPDATE credential_scope'))).toBe(false);
  });

  it('repoints a row whose secret no longer holds the value its digest was minted from', async () => {
    const { db, audit, service } = setup({
      routes: [
        ['FROM workflow WHERE id', [{ current_version_id: 'v1' }]],
        ['INSERT INTO credential_scope', []],
        ['SELECT id FROM credential_scope', [{ id: 'scope-existing' }]],
        [
          'SELECT secret_ref, token_hash, expires_at',
          [
            {
              secret_ref: 'shared-secret',
              token_hash: digestOf('some-other-products-token'),
              expires_at: new Date('2030-01-01T00:00:00Z'),
            },
          ],
        ],
        ['UPDATE credential_scope SET secret_ref', { rows: [], rowCount: 1 }],
      ],
    });

    const result = await service.mint({ ...INPUT, idempotencyKey: 'retry' });

    // The token n8n is about to receive is the one the row now honours.
    expect(result.secretRef).toBe('secret-row-1');
    expect(result.token).toMatch(/^seamnex_[0-9a-f]{64}$/);
    const update = db.calls.find((call) =>
      call.sql.includes('UPDATE credential_scope SET secret_ref'),
    );
    expect(update?.params).toEqual([
      'scope-existing',
      'secret-row-1',
      expect.stringMatching(/^[0-9a-f]{64}$/),
    ]);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'credential.scope.rotated',
        targetId: 'scope-existing',
        detail: expect.objectContaining({ storedTokenMismatchedDigest: true }),
      }),
      expect.anything(),
    );
  });
});

describe('revoke', () => {
  it('marks a live scope revoked and audits it', async () => {
    const { db, audit, service } = setup({
      routes: [['UPDATE credential_scope SET revoked_at', { rows: [], rowCount: 1 }]],
    });

    await service.revoke('scope-1', 'admin-1');

    expect(db.calls.some((call) => call.sql.includes('UPDATE credential_scope'))).toBe(true);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'credential.scope.revoked',
        actorId: 'admin-1',
        targetId: 'scope-1',
      }),
      expect.anything(),
    );
  });

  it('defaults the actor to the platform', async () => {
    const { audit, service } = setup({
      routes: [['UPDATE credential_scope SET revoked_at', { rows: [], rowCount: 1 }]],
    });

    await service.revoke('scope-1');
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'platform' }),
      expect.anything(),
    );
  });

  it('refuses to revoke a scope that is not live', async () => {
    const { service } = setup({
      routes: [['UPDATE credential_scope SET revoked_at', { rows: [], rowCount: 0 }]],
    });

    await expect(service.revoke('scope-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('list', () => {
  it('projects every scope, with or without a revocation time', async () => {
    const { service } = setup({
      routes: [
        [
          'FROM credential_scope WHERE instance_id',
          [
            {
              id: 'scope-1',
              instance_id: 'inst-1',
              operations: ['a', 'b'],
              mode: 'write',
              issued_at: new Date('2026-01-01T00:00:00Z'),
              expires_at: new Date('2026-02-01T00:00:00Z'),
              revoked_at: null,
            },
            {
              id: 'scope-2',
              instance_id: 'inst-1',
              operations: ['c'],
              mode: 'read',
              issued_at: new Date('2026-01-01T00:00:00Z'),
              expires_at: new Date('2026-02-01T00:00:00Z'),
              revoked_at: new Date('2026-01-15T00:00:00Z'),
            },
          ],
        ],
      ],
    });

    const scopes = await service.list('inst-1');

    expect(scopes).toEqual([
      {
        id: 'scope-1',
        instanceId: 'inst-1',
        product: 'inst-1',
        operations: ['a', 'b'],
        mode: 'write',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-02-01T00:00:00.000Z',
        revokedAt: null,
        brokered: true,
      },
      expect.objectContaining({ id: 'scope-2', revokedAt: '2026-01-15T00:00:00.000Z' }),
    ]);
  });
});

/**
 * ADR-BE-45 — the grant table's service half.
 *
 * The rules above bound the *scope*; these four methods are what the grant screen and the egress
 * guard call. Every refusal is a distinct operator-facing sentence, so each is asserted by the fact
 * that makes it true (granularity, egress credential, session auth, missing descriptor) rather than
 * by the fact that something threw.
 */
const WRITE_DESCRIPTOR: OperationWrite = {
  fields: [{ name: 'identifier', type: 'string', required: true }],
  naturalKey: { lookupPath: '/api/v3/projects', foundPath: 'elements.0.id', field: 'identifier' },
  maxPerHour: 60,
};
const DESCRIPTOR = parseWriteDescriptor(WRITE_DESCRIPTOR) as OperationWrite;
const DIGEST = writeDescriptorDigest(DESCRIPTOR);

function grantSetup(routes: readonly Route[] = []) {
  const db = fakeDb(routes);
  h.withTransaction.mockImplementation(async (_pool: unknown, fn: (tx: unknown) => unknown) =>
    fn(db.client),
  );
  const audit = { lockChain: vi.fn(async () => undefined), append: vi.fn(async () => undefined) };
  const service = new BrokeredCredentialService(db.pool, audit as never, {} as never);
  return { db, audit, service };
}

const ACCOUNT_INSTANCE: Route = [
  'SELECT i.entry_key, seamnex_effective_granularity',
  [{ entry_key: 'D09-01', granularity: 'account' }],
];

function declaredOperations(operations: unknown): Route {
  return ["SELECT payload->'operations' AS operations", [{ operations }]];
}

describe('write grants', () => {
  const GRANT_INPUT = {
    instanceId: 'inst-1',
    operation: 'work_packages.write',
    justification: 'Create a delivery project from a qualified opportunity.',
  };

  it('reads the live grant that bounds one operation', async () => {
    const { db, service } = grantSetup([
      ['SELECT fields_digest, max_per_hour', [{ fields_digest: DIGEST, max_per_hour: 12 }]],
    ]);

    await expect(service.findWriteGrant('inst-1', 'work_packages.write')).resolves.toEqual({
      instanceId: 'inst-1',
      operation: 'work_packages.write',
      fieldsDigest: DIGEST,
      maxPerHour: 12,
    });
    expect(db.calls[0]?.params).toEqual(['inst-1', 'work_packages.write']);
  });

  it('answers null when no live grant names the operation', async () => {
    const { service } = grantSetup([['SELECT fields_digest, max_per_hour', []]]);

    await expect(service.findWriteGrant('inst-1', 'work_packages.write')).resolves.toBeNull();
  });

  it('lists each grant with the catalogue facts behind it', async () => {
    const { service } = grantSetup([
      ['SELECT entry_key FROM instance WHERE id', [{ entry_key: 'D09-01' }]],
      [
        'SELECT operation, granted_by, justification',
        [
          {
            operation: 'work_packages.write',
            granted_by: 'mara',
            justification: 'delivery',
            fields_digest: DIGEST,
            max_per_hour: 30,
            granted_at: new Date('2026-12-01T10:00:00Z'),
            review_at: null,
          },
          {
            operation: 'time_entries.write',
            granted_by: 'mara',
            justification: 'time',
            fields_digest: 'a-digest-from-an-older-descriptor',
            max_per_hour: 30,
            granted_at: new Date('2026-12-01T10:00:00Z'),
            review_at: new Date('2027-02-01T00:00:00Z'),
          },
          {
            operation: 'contacts.write',
            granted_by: 'mara',
            justification: 'dropped from the catalogue',
            fields_digest: 'another-digest',
            max_per_hour: 30,
            granted_at: new Date('2026-12-01T10:00:00Z'),
            review_at: null,
          },
        ],
      ],
      declaredOperations([
        { id: 'work_packages.write', mode: 'write', write: WRITE_DESCRIPTOR },
        { id: 'time_entries.write', mode: 'write', write: { ...WRITE_DESCRIPTOR, maxPerHour: 10 } },
        { id: 'contacts.write', mode: 'read' },
        // Junk the catalogue would never write, to prove one malformed entry cannot blank the list.
        null,
        'work_packages.write',
        { mode: 'write' },
      ]),
    ]);

    const grants = await service.listWriteGrants('inst-1');

    expect(grants[0]).toMatchObject({
      operation: 'work_packages.write',
      entryKey: 'D09-01',
      declared: true,
      digestCurrent: true,
      reviewAt: null,
      revokedAt: null,
      maxPerHour: 30,
      grantedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(grants[1]).toMatchObject({
      operation: 'time_entries.write',
      declared: true,
      digestCurrent: false,
      reviewAt: '2027-02-01T00:00:00.000Z',
    });
    expect(grants[2]).toMatchObject({
      operation: 'contacts.write',
      declared: false,
      digestCurrent: false,
    });
  });

  it('declares nothing when the deployment has no registry snapshot to read', async () => {
    const { service } = grantSetup([
      ['SELECT entry_key FROM instance WHERE id', [{ entry_key: 'D09-01' }]],
      [
        'SELECT operation, granted_by, justification',
        [
          {
            operation: 'work_packages.write',
            granted_by: 'mara',
            justification: 'delivery',
            fields_digest: DIGEST,
            max_per_hour: 30,
            granted_at: new Date('2026-12-01T10:00:00Z'),
            review_at: null,
          },
        ],
      ],
      ["SELECT payload->'operations' AS operations", []],
    ]);

    await expect(service.listWriteGrants('inst-1')).resolves.toEqual([
      expect.objectContaining({ declared: false, digestCurrent: false }),
    ]);
  });

  it('ignores a snapshot whose operations are not a list', async () => {
    const { service } = grantSetup([
      ['SELECT entry_key FROM instance WHERE id', [{ entry_key: 'D09-01' }]],
      ['SELECT operation, granted_by, justification', []],
      ["SELECT payload->'operations' AS operations", [{ operations: { not: 'a list' } }]],
    ]);

    await expect(service.listWriteGrants('inst-1')).resolves.toEqual([]);
  });

  it('refuses to list grants for an instance the platform does not have', async () => {
    const { service } = grantSetup([['SELECT entry_key FROM instance WHERE id', []]]);

    await expect(service.listWriteGrants('gone')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a grant on a product that issues per-operation credentials (W1)', async () => {
    const { service } = grantSetup([
      [
        'SELECT i.entry_key, seamnex_effective_granularity',
        [{ entry_key: 'D02-01', granularity: 'scoped' }],
      ],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      status: 422,
      detail: expect.stringContaining('operation-scoped'),
    });
  });

  it('refuses a grant on a product with no brokered credential (W3)', async () => {
    const { service } = grantSetup([
      [
        'SELECT i.entry_key, seamnex_effective_granularity',
        [{ entry_key: 'D09-01', granularity: 'none' }],
      ],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      detail: expect.stringContaining('no brokered credential'),
      remediation: expect.stringContaining('verified credential granularity'),
    });
  });

  it('treats a granularity it cannot read as none', async () => {
    const { service } = grantSetup([
      [
        'SELECT i.entry_key, seamnex_effective_granularity',
        [{ entry_key: 'D09-01', granularity: 'not-a-granularity' }],
      ],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      status: 422,
    });
  });

  it('refuses a grant on a product with no registered egress credential', async () => {
    const { service } = grantSetup([
      [
        'SELECT i.entry_key, seamnex_effective_granularity',
        [{ entry_key: 'D99-99', granularity: 'account' }],
      ],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      detail: expect.stringContaining('no egress credential'),
    });
  });

  it('refuses a grant on a product whose only credential is an interactive session (guard 5)', async () => {
    const { service } = grantSetup([
      [
        'SELECT i.entry_key, seamnex_effective_granularity',
        [{ entry_key: 'D07-01', granularity: 'account' }],
      ],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      detail: expect.stringContaining('interactive session'),
      remediation: expect.stringContaining('acting as a person'),
    });
  });

  /*
   * Metabase mints its session from an administrator login pair, not from a cookie the product
   * issues. It is the same guard, and the second `login` the map declares, so the refusal is pinned
   * here rather than assumed to follow from the OrangeHRM case.
   */
  it('refuses a grant on a session product whose login is a minted token (Metabase)', async () => {
    const { service } = grantSetup([
      [
        'SELECT i.entry_key, seamnex_effective_granularity',
        [{ entry_key: 'D11-01', granularity: 'account' }],
      ],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      detail: expect.stringContaining('interactive session'),
    });
  });

  it('refuses to record a grant for an instance the platform does not have', async () => {
    const { service } = grantSetup([['SELECT i.entry_key, seamnex_effective_granularity', []]]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('refuses a grant for an operation the catalogue does not declare as a bounded write', async () => {
    const { service } = grantSetup([
      ACCOUNT_INSTANCE,
      declaredOperations([{ id: 'work_packages.write', mode: 'read' }]),
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      detail: expect.stringContaining('not a bounded write operation'),
      remediation: expect.stringContaining('operationInventory'),
    });
  });

  it('refuses a grant when the snapshot carries no operation list at all', async () => {
    const { service } = grantSetup([
      ACCOUNT_INSTANCE,
      ["SELECT payload->'operations' AS operations", [{ operations: 'not-a-list' }]],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      status: 422,
    });
  });

  it('records a new grant bound to the descriptor digest and audits it', async () => {
    const { db, audit, service } = grantSetup([
      ACCOUNT_INSTANCE,
      declaredOperations([{ id: 'work_packages.write', mode: 'write', write: WRITE_DESCRIPTOR }]),
      ['SELECT fields_digest, max_per_hour', []],
      [
        'INSERT INTO operation_write_grant',
        [
          {
            granted_at: new Date('2026-12-02T00:00:00Z'),
            review_at: null,
            granted_by: 'mara',
            justification: GRANT_INPUT.justification,
            fields_digest: DIGEST,
            max_per_hour: 60,
          },
        ],
      ],
    ]);

    const grant = await service.createWriteGrant(GRANT_INPUT, 'mara');

    expect(grant).toEqual({
      instanceId: 'inst-1',
      entryKey: 'D09-01',
      operation: 'work_packages.write',
      grantedBy: 'mara',
      justification: GRANT_INPUT.justification,
      fieldsDigest: DIGEST,
      maxPerHour: 60,
      grantedAt: '2026-12-02T00:00:00.000Z',
      reviewAt: null,
      revokedAt: null,
    });
    const insert = db.calls.find((call) => call.sql.includes('INSERT INTO operation_write_grant'));
    // A blank budget is the catalogue's, and the digest is the one the catalogue describes now.
    expect(insert?.params).toEqual([
      'inst-1',
      'work_packages.write',
      'mara',
      GRANT_INPUT.justification,
      DIGEST,
      60,
      null,
    ]);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'credential.write_grant.created' }),
      expect.anything(),
    );
  });

  it('re-verifies an existing grant in place, with the budget and review date the owner chose', async () => {
    const { db, audit, service } = grantSetup([
      ACCOUNT_INSTANCE,
      declaredOperations([{ id: 'work_packages.write', mode: 'write', write: WRITE_DESCRIPTOR }]),
      ['SELECT fields_digest, max_per_hour', [{ fields_digest: 'stale', max_per_hour: 10 }]],
      [
        'INSERT INTO operation_write_grant',
        [
          {
            granted_at: new Date('2026-12-03T00:00:00Z'),
            review_at: new Date('2027-01-15T00:00:00Z'),
            granted_by: 'mara',
            justification: GRANT_INPUT.justification,
            fields_digest: DIGEST,
            max_per_hour: 120,
          },
        ],
      ],
    ]);

    const grant = await service.createWriteGrant(
      { ...GRANT_INPUT, maxPerHour: 120, reviewAt: '2027-01-15T00:00:00.000Z' },
      'mara',
    );

    expect(grant.reviewAt).toBe('2027-01-15T00:00:00.000Z');
    const insert = db.calls.find((call) => call.sql.includes('INSERT INTO operation_write_grant'));
    expect(insert?.params?.slice(5)).toEqual([120, '2027-01-15T00:00:00.000Z']);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'credential.write_grant.reverified' }),
      expect.anything(),
    );
  });

  it('fails when the upsert returns no row', async () => {
    const { service } = grantSetup([
      ACCOUNT_INSTANCE,
      declaredOperations([{ id: 'work_packages.write', mode: 'write', write: WRITE_DESCRIPTOR }]),
      ['SELECT fields_digest, max_per_hour', []],
      ['INSERT INTO operation_write_grant', []],
    ]);

    await expect(service.createWriteGrant(GRANT_INPUT, 'mara')).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
  });

  it('revokes the grant and every live write scope that named the operation', async () => {
    const { db, audit, service } = grantSetup([
      ['UPDATE operation_write_grant SET revoked_at', { rows: [], rowCount: 1 }],
      ['UPDATE credential_scope SET revoked_at', { rows: [], rowCount: 2 }],
    ]);

    await service.revokeWriteGrant('inst-1', 'work_packages.write', 'mara');

    const scopes = db.calls.find((call) => call.sql.includes('UPDATE credential_scope'));
    expect(scopes?.params).toEqual(['inst-1', 'work_packages.write']);
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'credential.write_grant.revoked',
        detail: { operation: 'work_packages.write', scopesRevoked: 2 },
      }),
      expect.anything(),
    );
  });

  it('records no revoked scope when the driver reports no count', async () => {
    const { audit, service } = grantSetup([
      ['UPDATE operation_write_grant SET revoked_at', { rows: [], rowCount: 1 }],
      ['UPDATE credential_scope SET revoked_at', { rows: [], rowCount: null }],
    ]);

    await service.revokeWriteGrant('inst-1', 'work_packages.write', 'mara');

    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ detail: { operation: 'work_packages.write', scopesRevoked: 0 } }),
      expect.anything(),
    );
  });

  it('refuses to revoke a grant that is no longer live', async () => {
    const { service } = grantSetup([
      ['UPDATE operation_write_grant SET revoked_at', { rows: [], rowCount: 0 }],
    ]);

    await expect(
      service.revokeWriteGrant('inst-1', 'work_packages.write', 'mara'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
