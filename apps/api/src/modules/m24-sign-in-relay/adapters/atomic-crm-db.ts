import type { QueryResultRow } from 'pg';
import { withEphemeralClient } from '@seamnex/db';

/**
 * A short-lived client for one product-database operation.
 *
 * Atomic CRM is a Supabase stack. Its only user-creation HTTP surface is the bundled `users` Edge
 * Function, which creates the GoTrue account and then sends an invitation mail; without an SMTP
 * relay that request answers 500 before it sets the sales-profile flags, and GoTrue's admin API
 * needs the instance's generated service-role key, which lives only in the product's secret volume.
 * The platform already holds the instance's own database credential (`ATOMIC_CRM_DB_PASSWORD`, an
 * entry-declared instance secret) because the catalogue render set requires it, so provisioning
 * uses that credential against the pinned PostgreSQL schema and lets Atomic CRM's unmodified
 * triggers and invitation gate do the sales-profile work. This is a platform-side integration with
 * a pinned schema, not a claim that direct SQL is a supported Atomic CRM API.
 */

export type AtomicCrmDatabaseConfig = {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly timeoutMs: number;
};

export type AtomicCrmQueryResult<T> = {
  readonly rows: readonly T[];
  readonly rowCount: number | null;
};

export type AtomicCrmDatabaseClient = {
  query<T = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<AtomicCrmQueryResult<T>>;
};

/** Connects, runs one adapter operation, and closes the socket whatever the operation returns. */
export async function withAtomicCrmDatabase<T>(
  config: AtomicCrmDatabaseConfig,
  fn: (client: AtomicCrmDatabaseClient) => Promise<T>,
): Promise<T> {
  return withEphemeralClient(
    {
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      connectionTimeoutMs: config.timeoutMs,
      queryTimeoutMs: config.timeoutMs,
      applicationName: 'seamnex-relay',
    },
    async (client) =>
      fn({
        query: async <R = Record<string, unknown>>(
          text: string,
          values: readonly unknown[] = [],
        ): Promise<AtomicCrmQueryResult<R>> => {
          const result = await client.query<QueryResultRow>(text, values as unknown[]);
          return { rows: result.rows as R[], rowCount: result.rowCount };
        },
      }),
  );
}
