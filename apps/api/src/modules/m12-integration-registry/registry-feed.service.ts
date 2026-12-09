import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleInit,
} from '@nestjs/common';
import {
  VERIFIED_FACT_KEYS,
  canonicalVersion,
  isCredentialGranularity,
  isWorkflowEligible,
  writeMode,
  type CredentialGranularity,
  type OperationsResponse,
  type RegistryEntry,
  type VerifiedFactKey,
} from '@seamnex/domain';
import type { Pool } from 'pg';
import { withTransaction } from '@seamnex/db';
import { PG_POOL } from '../../database/database.module';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/config';
import { AppError } from '../../common/problem/app-error';
import { OUTBOX_SERVICE, type Outbox } from '../m17-audit/audit.contract';

/**
 * 4D.6 - the registry feed (CL-07).
 *
 * `registry_snapshot` stores one projection per instance in `payload`; operations and event modes
 * ride inside it rather than in their own columns, because the snapshot is a cache of an entry, not
 * a second schema. Staleness is a fact with a date: a snapshot whose metadata was never verified, or
 * whose verification is older than `SEAMNEX_REGISTRY_STALE_DAYS`, is marked stale and `/posture` counts it.
 */
@Injectable()
export class RegistryFeedService implements OnApplicationBootstrap, OnModuleInit {
  private readonly logger = new Logger('m12-registry-feed');

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(OUTBOX_SERVICE) private readonly outbox: Outbox,
  ) {}

  onModuleInit(): void {
    // The event is durable and idempotent, so a metadata change made while the API restarts is not
    // lost the way a direct call would be.
    this.outbox.on('registry.rebuild', async () => {
      await this.rebuild().catch((error: unknown) => {
        this.logger.error(`registry rebuild failed: ${String(error)}`);
      });
    });
  }

  /**
   * Backfills a projection that was never built.
   *
   * A registry with deployed instances and no snapshot rows is not an empty platform — it is the
   * signature of an outbox event that no role ever dispatched. The dev stack shipped without a
   * `scheduler` for a while, so three `registry.rebuild` rows reached `attempts = 0` and never ran;
   * `/registry` reported "No registry entry matches" next to six ready products, and the workflow
   * builder could not resolve a single target. Waiting for the next metadata edit leaves all of that
   * broken indefinitely, so the projection repairs itself once at boot.
   *
   * This is a backfill, not a rebuild: a projection that already covers every live instance is left
   * alone, so a restart does not churn `built_at` or hide an unfresh snapshot behind a fresh one.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      if (!(await this.isIncomplete())) return;
      const rebuilt = await this.rebuild();
      this.logger.log(
        `registry backfilled on boot: ${rebuilt} instance(s) had no current snapshot`,
      );
    } catch (error) {
      // A projection that cannot be built must not keep the API from serving: the endpoint answers
      // with what it has, and the failure is in the log rather than in a boot loop.
      this.logger.error(`registry backfill failed: ${String(error)}`);
    }
  }

  /** True when at least one live instance has no usable snapshot row. */
  private async isIncomplete(): Promise<boolean> {
    const result = await this.pool.query<{ incomplete: boolean }>(
      /*
       * ADR-BE-45 added `writeMode` and `operations[].writable` to the projection. A snapshot built
       * before that change covers its instance — so the old predicate counted it as complete — but
       * it does not carry the verdict the registry now publishes, and the console's bounded badge
       * and every client reading `writable` need it. Treating a payload without `writeMode` as
       * missing makes the upgrade self-healing once, without churning a current snapshot on boot.
       */
      `SELECT EXISTS (
                SELECT 1 FROM instance i
                 WHERE i.deleted_at IS NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM registry_snapshot s
                      WHERE s.instance_id = i.id
                        AND s.payload->>'writeMode' IS NOT NULL
                   )
              ) AS incomplete`,
    );
    return result.rows[0]?.incomplete === true;
  }

  /**
   * Rebuild after a write grant changed, without losing the repair if the rebuild fails.
   *
   * The grant is already committed, so a failure here must not fail the request. It must not be
   * swallowed either: the caller has just told the operator the deployment is writable, and a stale
   * projection keeps the workflow picker answering "not eligible" with no explanation. A failed
   * attempt is re-queued through the same outbox event this module consumes, so the scheduler (or
   * the next boot) repairs it instead of waiting for an unrelated catalogue edit.
   */
  async refreshBestEffort(): Promise<boolean> {
    try {
      await this.rebuild();
      return true;
    } catch (error) {
      this.logger.error(`registry rebuild after a write grant failed: ${String(error)}`);
      try {
        await withTransaction(this.pool, async (tx) => {
          await this.outbox.emit(tx, {
            aggregateType: 'instance',
            aggregateId: 'write_grant',
            eventType: 'registry.rebuild',
            payload: { reason: 'write_grant.changed' },
          });
        });
      } catch (emitError) {
        this.logger.error(`could not queue a registry rebuild: ${String(emitError)}`);
      }
      return false;
    }
  }

  /** Operations discovered for one product; the canvas must never ask an author to type a URL. */
  async operations(target: string): Promise<OperationsResponse> {
    const result = await this.pool.query<{
      entry_key: string;
      payload: RegistryEntry & { operations?: unknown; eventModes?: unknown };
    }>(
      `SELECT payload->>'entryKey' AS entry_key, payload FROM registry_snapshot
        WHERE payload->>'slug' = $1 OR instance_id::text = $1 OR payload->>'entryKey' = $1
        LIMIT 1`,
      [target],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        detail: `No registry entry for "${target}".`,
        remediation:
          'Rebuild the registry and pick the product from the list; an unknown target is not a guessable URL.',
      });
    }
    return {
      target: row.entry_key,
      operations: (row.payload.operations ?? []) as OperationsResponse['operations'],
      eventModes: (row.payload.eventModes ?? []) as OperationsResponse['eventModes'],
    };
  }

  /**
   * Rebuilds every snapshot row from the instances and their verified metadata.
   *
   * The projection used to select `m.payload`, a JSONB column `integration_metadata` does not have
   * (its columns are `credential_granularity`, `operation_inventory`, `event_modes`,
   * `session_max_minutes`, `verified_at`, `next_review_at`). The query failed, so no snapshot was
   * ever rebuilt and `/registry` served whatever the seed had written — including a `writeEligible`
   * that disagreed with the catalog the operator had just edited.
   *
   * The guarantee class and the auth method follow the same precedence as the timestamps: the
   * verified fact first, then the entry document. They used to be read from `i.payload`, which the
   * deploy writer fills with `route.authMode` and no top-level `guaranteeClass`/`authMethod` — so
   * every snapshot defaulted to `native`/`oidc` and the registry advertised single sign-on for the
   * proxy-gated products (D07-01, D09-01) whose own entry screen says "Sign-in required". That is
   * the claim ADR-BE-15 exists to forbid, published by the inventory the workflow builder reads.
   */
  async rebuild(): Promise<number> {
    const rows = await this.pool.query<{
      instance_id: string;
      entry_key: string;
      slug: string;
      host: string | null;
      payload: Record<string, unknown>;
      guarantee_class: RegistryEntry['guaranteeClass'] | null;
      auth_method: string | null;
      credential_granularity: string;
      granted: string[] | null;
      api_base_url: string | null;
      slo_supported: boolean | null;
      verified_facts: string[] | null;
      operation_inventory: unknown;
      event_modes: unknown;
      document_operations: unknown;
      document_event_modes: unknown;
      document_api_base_url: string | null;
      document_slo_supported: string | null;
      verified_at: Date | null;
      next_review_at: Date | null;
      product: string | null;
      version: string | null;
      owner: string | null;
    }>(
      // `seamnex_effective_granularity` is the same resolver invariant 4 uses (migration 0017), so the
      // registry cannot advertise write eligibility the database would refuse.
      `SELECT i.id AS instance_id, i.entry_key, i.slug, r.host, i.payload,
              seamnex_effective_granularity(i.id) AS credential_granularity,
              seamnex_granted_operations(i.id) AS granted,
              coalesce(m.guarantee_class_verified, c.guarantee_class) AS guarantee_class,
              coalesce(m.auth_method, c.payload->>'authMethod') AS auth_method,
              m.api_base_url,
              m.slo_supported,
              m.verified_facts,
              m.operation_inventory,
              m.event_modes,
              c.payload #> '{integration,operationInventory}' AS document_operations,
              c.payload #> '{integration,eventModes}' AS document_event_modes,
              c.payload #>> '{integration,apiBaseUrl}' AS document_api_base_url,
              c.payload->>'sloSupported' AS document_slo_supported,
              coalesce(m.verified_at, CASE WHEN c.payload #>> '{integration,verifiedAt}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                                           THEN (c.payload #>> '{integration,verifiedAt}')::timestamptz END) AS verified_at,
              coalesce(m.next_review_at, CASE WHEN c.payload #>> '{integration,nextReviewAt}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                                              THEN (c.payload #>> '{integration,nextReviewAt}')::timestamptz END) AS next_review_at,
              c.payload->>'product' AS product,
              -- The document has no top-level version key; it carries upstream.currentVersion, so
              -- reading only payload ->> 'version' left every row on the "unpinned" placeholder
              -- although the image was pinned (FR-1.5). The running tag is a different question —
              -- it belongs to the instance and patch screens, and instance_service is outside the
              -- tables this module may read (module-boundaries).
              c.payload->'upstream'->>'currentVersion' AS version,
              c.payload->>'owner' AS owner
         FROM instance i
         LEFT JOIN instance_route r ON r.instance_id = i.id AND r.published AND NOT r.gated
         LEFT JOIN integration_metadata m ON m.instance_id = i.id
         LEFT JOIN catalog_entry c ON c.key = i.entry_key
        WHERE i.deleted_at IS NULL`,
    );

    for (const row of rows.rows) {
      const granularity = asGranularity(row.credential_granularity);
      const declaredVersion =
        row.version ?? (typeof row.payload.version === 'string' ? row.payload.version : null);
      const verifiedAt = row.verified_at;
      const stale =
        verifiedAt === null ||
        Date.now() - verifiedAt.getTime() > this.config.SEAMNEX_REGISTRY_STALE_DAYS * 86_400_000;
      /*
       * AC-41/AC-50: which of the served facts onboarding actually verified.
       *
       * The projection used to coalesce a verified column with the document and stamp one
       * `verifiedAt` over the result, so a never-verified operation inventory was served beside the
       * verified granularity as though both had been checked. The facts list is what lets a consumer
       * (and the console) tell them apart, and it is why `verified_facts` exists as a column rather
       * than being inferred: the JSONB defaults are `[]`/`none`, which look like answers.
       */
      const verifiedFacts = (row.verified_facts ?? []).filter(isVerifiedFactKey);
      const verified = new Set(verifiedFacts);

      /*
       * `writable` is per operation because that is the unit of authority (ADR-BE-45): a scoped
       * product may write every operation it declares, an `account` product only those with a live
       * grant on this deployment. The entry-level `writeMode` is the badge's summary and
       * `writeEligible` keeps meaning "a write may run here", so the target picker offers a granted
       * deployment without reading grants itself.
       */
      const grantedOperations = new Set(row.granted ?? []);
      const inventory = (
        verified.has('operations') && row.operation_inventory !== null
          ? row.operation_inventory
          : (row.document_operations ?? [])
      ) as RegistryEntry['operations'];
      /*
       * A grant is evidence only for an operation the catalogue still publishes as a bounded
       * create. Counting raw grant rows let a grant outlive the descriptor it was taken for and
       * kept advertising the deployment as a write target that a draft could not then bind — the
       * picker offered it, `create` found no writable operation, and the workflow failed with a
       * `422` after the choice had been made. `scoped` needs no descriptor: its credential is the
       * bound.
       */
      const grantedWritable = inventory.some(
        (operation) =>
          operation.mode === 'write' &&
          operation.write !== undefined &&
          grantedOperations.has(operation.id),
      );
      const operations: RegistryEntry['operations'] = inventory.map((operation) => ({
        ...operation,
        writable:
          operation.mode === 'write' &&
          (granularity === 'scoped' ||
            (operation.write !== undefined && grantedOperations.has(operation.id))),
      }));
      const mode = writeMode(granularity, grantedWritable);

      const projected: RegistryEntry & { operations: unknown; eventModes: unknown } = {
        instanceId: row.instance_id,
        entryKey: row.entry_key,
        product: row.product ?? row.entry_key,
        slug: row.slug,
        route: row.host ?? '',
        version: canonicalVersion(declaredVersion) ?? 'unpinned',
        // A verified base URL wins over the derived route: onboarding recorded the address the
        // product actually answers on, which is not always the public host.
        apiBaseUrl:
          verified.has('apiBaseUrl') && row.api_base_url !== null
            ? row.api_base_url
            : (row.document_api_base_url ?? (row.host === null ? '' : `https://${row.host}`)),
        authMethod: row.auth_method ?? 'oidc',
        guaranteeClass: row.guarantee_class ?? 'native',
        // The verified inventory, falling back to the entry document: the canvas discovers operations
        // here (FR-5.2), and an empty list made every product look like it had none.
        operations,
        eventModes: (verified.has('eventModes') && row.event_modes !== null
          ? row.event_modes
          : (row.document_event_modes ?? [])) as RegistryEntry['eventModes'],
        sloSupported:
          verified.has('sloSupported') && row.slo_supported !== null
            ? row.slo_supported
            : row.document_slo_supported === 'true',
        credentialGranularity: granularity,
        verifiedFacts,
        writeMode: mode,
        writeEligible: mode !== 'none',
        workflowEligible: isWorkflowEligible(granularity),
        owner: row.owner ?? 'platform',
        verifiedAt: (verifiedAt ?? new Date(0)).toISOString(),
        nextReviewAt: (
          row.next_review_at ??
          new Date(
            (verifiedAt ?? new Date(0)).getTime() +
              this.config.SEAMNEX_REGISTRY_STALE_DAYS * 86_400_000,
          )
        ).toISOString(),
        stale,
      };
      await this.pool.query(
        `INSERT INTO registry_snapshot (instance_id, payload, stale)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (instance_id) DO UPDATE
            SET payload = EXCLUDED.payload, stale = EXCLUDED.stale, built_at = now()`,
        [row.instance_id, JSON.stringify(projected), stale],
      );
    }

    // A delete is a soft delete (`deleted_at`), so `ON DELETE CASCADE` never fires and a removed
    // product kept its snapshot row: the registry went on offering an instance that no longer exists
    // as a workflow target. The projection is the live instances and only those.
    await this.pool.query(
      `DELETE FROM registry_snapshot s
        WHERE NOT EXISTS (
          SELECT 1 FROM instance i WHERE i.id = s.instance_id AND i.deleted_at IS NULL
        )`,
    );

    return rows.rowCount ?? 0;
  }
}

/** A stored value that is not one of the three members is a declarable-granularity failure. */
/**
 * A stored fact name that the contract still knows.
 *
 * The column is free text, so a name written by an older build must be dropped rather than served:
 * the console would otherwise print a "verified" chip for a fact it cannot render.
 */
function isVerifiedFactKey(value: string): value is VerifiedFactKey {
  return (VERIFIED_FACT_KEYS as readonly string[]).includes(value);
}

function asGranularity(value: string): CredentialGranularity {
  return isCredentialGranularity(value) ? value : 'none';
}
