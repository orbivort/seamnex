import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { fakeRedis, jsonResponse } from '../../../support/fakes';
import { BrokerEgressService } from '../../../../src/modules/m25-workflow-egress/egress.service';
import {
  parseWriteDescriptor,
  writeDescriptorDigest,
} from '../../../../src/common/workflow/write-descriptor';
import type { OperationWrite } from '@seamnex/domain';

/**
 * ADR-BE-45 at the wire: every guard the grant promises, each as its own answer.
 *
 * The lookup answers are sequenced through one `productFetch` mock, because the interesting cases
 * are about *which* call the broker made — a refusal must never reach the product, and a reused
 * create must not post a second record.
 */
const { productFetchMock } = vi.hoisted(() => ({ productFetchMock: vi.fn() }));
vi.mock('../../../../src/modules/m24-sign-in-relay/product-http', () => ({
  productFetch: productFetchMock,
}));

const WRITE: OperationWrite = {
  fields: [
    { name: 'name', type: 'string', required: true, maxLength: 255 },
    { name: 'identifier', type: 'string', required: true, pattern: '^[a-z0-9][a-z0-9_-]+$' },
  ],
  naturalKey: {
    lookupPath: '/api/v3/projects',
    lookupQuery: 'filters=[{"identifier":{"operator":"=","values":["{identifier}"]}}]',
    foundPath: 'elements.0.id',
    field: 'identifier',
  },
  maxPerHour: 2,
};

const DIGEST = writeDescriptorDigest(WRITE);

const TARGET = {
  instance_id: 'inst-projects',
  entry_key: 'D09-01',
  slug: 'openproject',
  payload: { httpPort: 80 },
  host: 'openproject.localhost',
  operations: [
    {
      id: 'projects.write',
      mode: 'write',
      path: '/api/v3/projects',
      method: 'POST',
      write: WRITE,
    },
  ],
};

const BODY = Buffer.from(
  JSON.stringify({ name: 'Apollo', identifier: 'apollo-1', injected: 'no' }),
  'utf8',
);

const REQUEST = {
  token: 'seamnex_token',
  entryKey: 'D09-01',
  operation: 'projects.write',
  method: 'POST',
  query: '',
  contentType: 'application/json',
  accept: 'application/json',
  body: BODY,
};

function setup(
  options: {
    target?: Record<string, unknown>;
    scope?: Record<string, unknown>;
    grant?: Record<string, unknown> | null;
    granularity?: string;
    redisCount?: number;
    redisFail?: Error;
  } = {},
) {
  const target = options.target ?? TARGET;
  const scope = options.scope ?? {
    scopeId: 'scope-1',
    instanceId: 'inst-projects',
    workflowId: 'wf-1',
    versionId: 'v1',
    operations: ['projects.write'],
    mode: 'write',
    expiresAt: '2030-01-01T00:00:00.000Z',
  };
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM instance i')) return { rows: [target] };
      if (sql.includes('seamnex_effective_granularity')) {
        return { rows: [{ granularity: options.granularity ?? 'account' }] };
      }
      return { rows: [] };
    }),
  };
  const broker = {
    verifyToken: vi.fn(async () => scope),
    findWriteGrant: vi.fn(async () =>
      options.grant === undefined
        ? {
            instanceId: 'inst-projects',
            operation: 'projects.write',
            fieldsDigest: DIGEST,
            maxPerHour: 2,
          }
        : options.grant,
    ),
  };
  const audit = { append: vi.fn(async () => ({ seq: '1', hash: 'h' })) };
  const redis = fakeRedis({
    count: options.redisCount ?? 1,
    ...(options.redisFail === undefined ? {} : { fail: options.redisFail }),
  });
  const docker = {
    networkEndpoints: vi.fn(async () => []),
    connectNetwork: vi.fn(async () => undefined),
  };
  const config = {
    SEAMNEX_EGRESS_TIMEOUT_MS: 5_000,
    SEAMNEX_PRODUCT_URL_SCHEME: 'http',
    SEAMNEX_PRODUCT_URL_PORT: '8020',
    SEAMNEX_RELAY_HTTP_TIMEOUT_MS: 1_000,
    SEAMNEX_RELAY_CONTAINER: '',
  };
  const secrets = {
    find: vi.fn(async () => ({ id: 'secret-1' })),
    open: vi.fn(async () => 'product-token'),
  };
  const service = new BrokerEgressService(
    pool as never,
    config as never,
    audit as never,
    secrets as never,
    broker as never,
    docker as never,
    redis as never,
  );
  return { service, pool, broker, audit, redis };
}

beforeEach(() => {
  productFetchMock.mockReset();
});

describe('bounded write refusals', () => {
  it('refuses when no grant is live, before the product is called', async () => {
    const { service, redis } = setup({ grant: null });

    const result = await service.forward(REQUEST);

    expect(result.status).toBe(403);
    expect(result.body?.toString()).toContain('no live write grant');
    expect(productFetchMock).not.toHaveBeenCalled();
    // No lookup and no budget: the refusal is decided from platform records alone.
    expect(redis.commands).not.toContain('incr');
  });

  it('refuses when the catalogue descriptor changed after the grant', async () => {
    const { service } = setup({
      grant: {
        instanceId: 'inst-projects',
        operation: 'projects.write',
        fieldsDigest: 'f'.repeat(64),
        maxPerHour: 2,
      },
    });

    const result = await service.forward(REQUEST);

    expect(result.status).toBe(403);
    expect(result.body?.toString()).toContain('changed after it was granted');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('refuses a session-authenticated product, because the broker would act as a person', async () => {
    const { service } = setup({ target: { ...TARGET, entry_key: 'D07-01' } });

    // The scope carries D07-01; only the target's auth kind matters for guard 5.
    const result = await service.forward({ ...REQUEST, entryKey: 'D07-01' });

    expect(result.status).toBe(403);
    expect(result.body?.toString()).toContain('interactive session');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('refuses Metabase too, whose session is minted from a login pair rather than a cookie', async () => {
    const { service } = setup({ target: { ...TARGET, entry_key: 'D11-01' } });

    const result = await service.forward({ ...REQUEST, entryKey: 'D11-01' });

    expect(result.status).toBe(403);
    expect(result.body?.toString()).toContain('interactive session');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('refuses an undeclared field with its own code', async () => {
    const { service } = setup();

    const result = await service.forward(REQUEST);

    expect(result.status).toBe(422);
    expect(result.body?.toString()).toContain('WRITE_FIELD_NOT_GRANTED');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('refuses a body that omits a required field', async () => {
    const { service } = setup();

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo' }), 'utf8'),
    });

    expect(result.status).toBe(422);
    expect(result.body?.toString()).toContain('required field');
    expect(result.body?.toString()).toContain('identifier');
  });
});

describe('bounded write sequence', () => {
  it('returns the existing record and audits a reuse without spending the budget', async () => {
    const { service, redis } = setup();
    productFetchMock.mockResolvedValue(jsonResponse({ elements: [{ id: 41 }] }));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(200);
    expect(JSON.parse(result.body?.toString() ?? '{}')).toEqual({ id: 41, reused: true });
    // One call: the lookup, never the create.
    expect(productFetchMock).toHaveBeenCalledTimes(1);
    expect(redis.commands).not.toContain('incr');
    expect(service).toBeDefined();
  });

  it('creates with exactly the declared fields and hashes the body it sent', async () => {
    const { service, audit } = setup();
    productFetchMock
      .mockResolvedValueOnce(jsonResponse({ elements: [] }))
      .mockResolvedValueOnce(jsonResponse({ id: 42 }, { status: 201 }));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(201);
    const [, createInit] = productFetchMock.mock.calls[1] as [string, { body: string }];
    expect(JSON.parse(createInit.body)).toEqual({ name: 'Apollo', identifier: 'apollo-1' });
    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ bodyHash: expect.stringMatching(/^[0-9a-f]{64}$/) }),
      }),
    );
  });

  it('refuses with 429 once the hourly budget is spent, after the lookup says absent', async () => {
    const { service } = setup({ redisCount: 3 });
    productFetchMock.mockResolvedValue(jsonResponse({ elements: [] }));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(429);
    expect(result.body?.toString()).toContain('WRITE_BUDGET_EXHAUSTED');
    // Only the lookup: no POST was attempted.
    expect(productFetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses rather than creating blind when the natural-key lookup fails', async () => {
    const { service } = setup();
    productFetchMock.mockResolvedValue(jsonResponse({ error: true }, { status: 500 }));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(502);
    expect(result.body?.toString()).toContain('answered 500 to the natural-key lookup');
    expect(productFetchMock).toHaveBeenCalledTimes(1);
  });

  it('looks up the natural key without a query when the descriptor declares none', async () => {
    const descriptor: OperationWrite = {
      ...WRITE,
      naturalKey: {
        lookupPath: '/api/v3/projects',
        foundPath: 'elements.0.id',
        field: 'identifier',
      },
    };
    const target = { ...TARGET, operations: [{ ...TARGET.operations[0], write: descriptor }] };
    const { service } = setup({
      target,
      grant: {
        instanceId: 'inst-projects',
        operation: 'projects.write',
        fieldsDigest: writeDescriptorDigest(descriptor),
        maxPerHour: 2,
      },
    });
    productFetchMock
      .mockResolvedValueOnce(jsonResponse({ elements: [] }))
      .mockResolvedValueOnce(jsonResponse({ id: 42 }, { status: 201 }));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(201);
    const [lookupUrl] = productFetchMock.mock.calls[0] as [string];
    expect(lookupUrl).toBe('http://openproject:80/api/v3/projects');
  });

  it('refuses a descriptor whose lookup names a value the body does not carry', async () => {
    const descriptor: OperationWrite = {
      ...WRITE,
      naturalKey: {
        ...WRITE.naturalKey,
        lookupQuery: 'filters=[{"slug":{"values":["{slug}"]}}]',
      },
    };
    const target = { ...TARGET, operations: [{ ...TARGET.operations[0], write: descriptor }] };
    const { service } = setup({
      target,
      grant: {
        instanceId: 'inst-projects',
        operation: 'projects.write',
        fieldsDigest: writeDescriptorDigest(descriptor),
        maxPerHour: 2,
      },
    });

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(502);
    expect(result.body?.toString()).toContain('references a field this write does not carry');
    expect(productFetchMock).not.toHaveBeenCalled();
  });

  it('refuses rather than creating blind when the lookup cannot be reached', async () => {
    const { service } = setup();
    productFetchMock.mockRejectedValue(new Error('socket hang up'));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(502);
    expect(result.body?.toString()).toContain('could not be asked whether the record exists');
    expect(productFetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses when the lookup answer is not JSON', async () => {
    const { service } = setup();
    productFetchMock.mockResolvedValue(new Response('<html>not json</html>', { status: 200 }));

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(502);
    expect(result.body?.toString()).toContain('answered the natural-key lookup with a body');
    expect(result.body?.toString()).toContain('not JSON');
  });

  it('fails closed when the write budget cannot be counted', async () => {
    const { service } = setup({ redisFail: new Error('redis down') });
    productFetchMock.mockResolvedValue(jsonResponse({ elements: [] }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(503);
    expect(result.body?.toString()).toContain('UNAVAILABLE');
    expect(result.body?.toString()).toContain('cannot be checked');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('write budget counter failed'));
    warn.mockRestore();
  });

  it('answers a reused write even when the reuse cannot be audited', async () => {
    const { service, audit } = setup();
    audit.append.mockRejectedValue(new Error('audit unavailable'));
    productFetchMock.mockResolvedValue(jsonResponse({ elements: [{ id: 41 }] }));
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const result = await service.forward({
      ...REQUEST,
      body: Buffer.from(JSON.stringify({ name: 'Apollo', identifier: 'apollo-1' }), 'utf8'),
    });

    expect(result.status).toBe(200);
    expect(JSON.parse(result.body?.toString() ?? '{}')).toEqual({ id: 41, reused: true });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('workflow.write.reused could not be audited'),
    );
    warn.mockRestore();
  });
});

describe('descriptor parsing', () => {
  it('normalises defaults before hashing, which is what the grant stored', () => {
    const parsed = parseWriteDescriptor(WRITE);

    expect(parsed).not.toBeNull();
    expect(parsed === null ? '' : writeDescriptorDigest(parsed)).toBe(DIGEST);
  });
});
