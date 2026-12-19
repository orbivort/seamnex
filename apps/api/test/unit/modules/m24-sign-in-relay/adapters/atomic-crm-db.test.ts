import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withAtomicCrmDatabase } from '../../../../../src/modules/m24-sign-in-relay/adapters/atomic-crm-db';

/**
 * The short-lived product-database connection helper.
 *
 * Every adapter operation opens one client, runs inside it, and closes it whatever happens. The
 * cases pin the connection settings (including timeout) and the guaranteed close so a provisioning
 * pass cannot leak sockets to a product database.
 */

const pg = vi.hoisted(() => {
  const state: {
    configs: Record<string, unknown>[];
    queries: { sql: string; values: unknown[] }[];
    connectError: Error | null;
    queryResult: { rows: unknown[]; rowCount: number | null };
    endError: Error | null;
    connects: number;
    ends: number;
  } = {
    configs: [],
    queries: [],
    connectError: null,
    queryResult: { rows: [], rowCount: 0 },
    endError: null,
    connects: 0,
    ends: 0,
  };

  class Client {
    constructor(config: Record<string, unknown>) {
      state.configs.push(config);
    }

    async connect(): Promise<void> {
      state.connects += 1;
      if (state.connectError !== null) throw state.connectError;
    }

    async query(
      sql: string,
      values: unknown[] = [],
    ): Promise<{
      rows: unknown[];
      rowCount: number | null;
    }> {
      state.queries.push({ sql, values });
      return state.queryResult;
    }

    async end(): Promise<void> {
      state.ends += 1;
      if (state.endError !== null) throw state.endError;
    }
  }

  return { state, Client };
});

vi.mock('pg', () => ({ Client: pg.Client }));

const database = {
  host: 'seamnex-atomic-crm3-db-1',
  port: 5432,
  database: 'postgres',
  user: 'postgres',
  password: 'db-password-1',
  timeoutMs: 1_500,
};

beforeEach(() => {
  pg.state.configs.length = 0;
  pg.state.queries.length = 0;
  pg.state.connectError = null;
  pg.state.queryResult = { rows: [], rowCount: 0 };
  pg.state.endError = null;
  pg.state.connects = 0;
  pg.state.ends = 0;
});

describe('withAtomicCrmDatabase', () => {
  it('connects with the product credential, forwards a query and closes the client', async () => {
    pg.state.queryResult = { rows: [{ id: 'user-9' }], rowCount: 1 };

    const result = await withAtomicCrmDatabase(database, async (client) => {
      return client.query<{ id: string }>('SELECT id FROM auth.users WHERE id = $1', ['user-9']);
    });

    expect(result).toEqual({ rows: [{ id: 'user-9' }], rowCount: 1 });
    expect(pg.state.configs).toEqual([
      {
        host: 'seamnex-atomic-crm3-db-1',
        port: 5432,
        database: 'postgres',
        user: 'postgres',
        password: 'db-password-1',
        connectionTimeoutMillis: 1_500,
        query_timeout: 1_500,
        application_name: 'seamnex-relay',
      },
    ]);
    expect(pg.state.connects).toBe(1);
    expect(pg.state.queries).toEqual([
      { sql: 'SELECT id FROM auth.users WHERE id = $1', values: ['user-9'] },
    ]);
    expect(pg.state.ends).toBe(1);
  });

  it('closes the client when the operation throws, and preserves the original error', async () => {
    await expect(
      withAtomicCrmDatabase(database, async () => {
        throw new Error('provisioning failed');
      }),
    ).rejects.toThrow('provisioning failed');
    expect(pg.state.ends).toBe(1);
  });

  it('does not mask the operation result when closing the socket fails', async () => {
    pg.state.endError = new Error('socket already closed');

    await expect(withAtomicCrmDatabase(database, async () => 'ok')).resolves.toBe('ok');
    expect(pg.state.ends).toBe(1);
  });

  it('does not run the operation when the connection itself fails', async () => {
    pg.state.connectError = new Error('connection refused');
    const run = vi.fn(async () => 'never');

    await expect(withAtomicCrmDatabase(database, run)).rejects.toThrow('connection refused');
    expect(run).not.toHaveBeenCalled();
    expect(pg.state.ends).toBe(0);
  });
});
