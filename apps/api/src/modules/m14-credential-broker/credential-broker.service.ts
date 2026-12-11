import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  workflowIneligibilityReason,
  writeIneligibilityReason,
  type CredentialGranularity,
  type CredentialScope,
  type WriteGrant,
  type WriteGrantState,
} from '@seamnex/domain';
import type { Pool } from 'pg';
import { withTransaction } from '@seamnex/db';
import { PG_POOL } from '../../database/database.module';
import { AppError } from '../../common/problem/app-error';
import { egressAuthKind, egressAuthMissing } from '../../common/workflow/egress-auth';
import {
  parseWriteDescriptor,
  writeDescriptorDigest,
} from '../../common/workflow/write-descriptor';
import { AUDIT_SERVICE, type AuditService } from '../m17-audit/audit.contract';
import { SECRETS_SERVICE, type SecretsService } from '../m15-secrets/secrets.contract';
import type {
  CredentialBrokerService,
  VerifiedScope,
  WriteGrantLookup,
} from './credential-broker.contract';

const NINETY_DAYS = 90 * 24 * 60 * 60;

/**
 * 4E.3 - the credential broker.
 *
 * Three rules the table cannot express alone:
 *   - a scope is bounded by the **workflow version** that requested it; republishing a workflow does
 *     not silently extend an old token's meaning;
 *   - a scope is bounded by the **declared credential granularity** (FR-2.14, C-11). `write` requires
 *     `scoped`; `none` permits nothing at all, because the product exposes no API credential to
 *     broker. The refusal is stated here *and* enforced by invariant 4, which is what makes it true
 *     for a writer that does not come through this interface;
 *   - the token is stored in M15 and only `secret_ref` reaches `credential_scope`, so a database copy
 *     yields no usable credential.
 */
@Injectable()
export class BrokeredCredentialService implements CredentialBrokerService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(AUDIT_SERVICE) private readonly audit: AuditService,
    @Inject(SECRETS_SERVICE) private readonly secrets: SecretsService,
  ) {}

  async mint(input: {
    instanceId: string;
    workflowId: string;
    operations: readonly string[];
    mode: 'read' | 'write';
    ttlSeconds: number;
    idempotencyKey?: string;
    rotate?: boolean;
  }): Promise<{
    scopeId: string;
    secretRef: string;
    token: string;
    expiresAt: string;
    mode: 'read' | 'write';
    operations: string[];
  }> {
    /*
     * Re-activation of an unchanged version must not mint a second live token: the caller keys the
     * request by version and entry, and the token already handed to n8n stays valid. The plaintext is
     * therefore *opened* from the secret store on that path — the same value, audited as a read —
     * rather than generated again and left as an orphaned credential in n8n.
     *
     * A rotation (`rotate: true`) skips this deliberately: its whole purpose is a new value, and the
     * caller compensates with a per-generation key so the unique index accepts the row.
     */
    const existing = input.rotate === true ? null : await this.existingScope(input);
    if (existing !== null) {
      const token = await this.secrets.open(
        existing.secret_ref,
        'workflow egress token reused on re-activation',
        {
          scope: 'workflow',
          ownerId: input.workflowId,
        },
      );
      /*
       * Reuse is conditional on the row still owning the value behind its own `secret_ref`. A row
       * whose digest was minted from a token its secret no longer holds is how a shared secret row
       * hands one product another product's credential — the read scope that would have received the
       * write token. Falling through mints a token and repoints the row instead.
       */
      if (tokenDigest(token) === existing.token_hash) {
        return {
          scopeId: existing.id,
          secretRef: existing.secret_ref,
          token,
          expiresAt: existing.expires_at.toISOString(),
          mode: existing.mode as 'read' | 'write',
          operations: [...existing.operations],
        };
      }
    }

    const granularity = await this.granularity(input.instanceId);
    /*
     * ADR-BE-45: an `account` product carries a write only where **every** operation the scope names
     * has a live grant. `scoped` needs none (W1); `none` and an undeclared granularity are refused
     * outright (W3). The database restates the same rule (invariant 4, migration 0043), so a writer
     * that never reaches this path still cannot create a scope the broker would not honour.
     */
    const granted =
      input.mode === 'write' && granularity === 'account'
        ? new Set(await this.grantedOperations(input.instanceId))
        : new Set<string>();
    const covered =
      input.mode === 'write' && input.operations.every((operation) => granted.has(operation));
    const refusal =
      input.mode === 'write'
        ? writeIneligibilityReason(granularity, covered)
        : workflowIneligibilityReason(granularity);
    if (refusal !== null) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: refusal,
        // FR-2.14 — the brokered-mode remediation used to end with "(FR-2.14)". Remediation text
        // is rendered to operators, so the id stays here.
        remediation:
          input.mode === 'write' && granularity === 'account'
            ? 'Ask the domain owner to grant this operation for the deployment (ADR-BE-45), or use a read-only operation.'
            : 'Target a product that exposes an API credential, or record a verified granularity for this one.',
      });
    }
    const ttl = Math.min(Math.max(input.ttlSeconds, 60), NINETY_DAYS);
    const versionId = await this.currentVersionId(input.workflowId);
    const secret = `seamnex_${cryptoRandom()}`;
    const secretDigest = tokenDigest(secret);
    const stored = await this.secrets.put(
      'workflow',
      input.workflowId,
      `scope_${stored_key(input.idempotencyKey)}`,
      secret,
    );

    const scopeId = await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO credential_scope
           (instance_id, workflow_id, version_id, operations, mode, secret_ref, token_hash, expires_at, idempotency_key)
         VALUES ($1, $2, $3, $4::text[], $5, $6, $7, now() + ($8 || ' seconds')::interval, $9)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [
          input.instanceId,
          input.workflowId,
          versionId,
          [...input.operations],
          input.mode,
          stored.id,
          secretDigest,
          String(ttl),
          input.idempotencyKey ?? null,
        ],
      );
      const id = inserted.rows[0]?.id;
      if (id === undefined) {
        const existing = await tx.query<{ id: string }>(
          `SELECT id FROM credential_scope WHERE idempotency_key = $1 AND workflow_id = $2`,
          [input.idempotencyKey ?? null, input.workflowId],
        );
        const found = existing.rows[0]?.id;
        if (found === undefined)
          throw new AppError({
            code: 'INTERNAL_ERROR',
            detail: 'The credential scope was not created.',
          });
        return found;
      }
      await this.audit.append(
        {
          action: 'credential.scope.minted',
          actorType: 'service',
          actorId: 'broker-proxy',
          targetType: 'credential_scope',
          targetId: id,
          outcome: 'success',
          detail: {
            instanceId: input.instanceId,
            workflowId: input.workflowId,
            mode: input.mode,
            operations: input.operations,
            ttl,
          },
        },
        tx,
      );
      return id;
    });

    const row = await this.pool.query<{
      secret_ref: string;
      token_hash: string | null;
      expires_at: Date;
    }>(`SELECT secret_ref, token_hash, expires_at FROM credential_scope WHERE id = $1`, [scopeId]);
    const settled = row.rows[0];
    /*
     * The token returned here is the one n8n will carry, so it has to be the one the row honours. Two
     * things can make that untrue after the transaction commits: a concurrent activation won the
     * insert, or the row's `secret_ref` holds a value its `token_hash` was not minted from. The first
     * is the reason the winner's token is opened rather than invented — a freshly generated value
     * would write a credential no scope recognises. The second is the shared-secret state, and there
     * the row is repointed at this mint's token instead.
     */
    let token = secret;
    let secretRef = stored.id;
    if (settled !== undefined && settled.token_hash !== secretDigest) {
      const held = await this.secrets.open(
        settled.secret_ref,
        'workflow egress token reused on re-activation',
        {
          scope: 'workflow',
          ownerId: input.workflowId,
        },
      );
      if (tokenDigest(held) === settled.token_hash) {
        token = held;
        secretRef = settled.secret_ref;
      } else {
        await this.repoint(scopeId, stored.id, secretDigest);
      }
    }
    return {
      scopeId,
      secretRef,
      token,
      expiresAt: (settled?.expires_at ?? new Date(Date.now() + ttl * 1_000)).toISOString(),
      mode: input.mode,
      operations: [...input.operations],
    };
  }

  /**
   * Points an existing scope at a secret this call minted, and says so in the audit log.
   *
   * Its own transaction, deliberately: the caller decides by opening the current secret, and
   * `SecretsService.open` takes the audit chain lock on another connection. Doing the same inside the
   * mint transaction would wait for a lock the caller already holds — the self-deadlock `put()`
   * documents — and only end when `statement_timeout` fires.
   */
  private async repoint(scopeId: string, secretRef: string, tokenHash: string): Promise<void> {
    await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      await tx.query(`UPDATE credential_scope SET secret_ref = $2, token_hash = $3 WHERE id = $1`, [
        scopeId,
        secretRef,
        tokenHash,
      ]);
      await this.audit.append(
        {
          action: 'credential.scope.rotated',
          actorType: 'service',
          actorId: 'broker-proxy',
          targetType: 'credential_scope',
          targetId: scopeId,
          outcome: 'success',
          detail: { secretRef, storedTokenMismatchedDigest: true },
        },
        tx,
      );
    });
  }

  /**
   * The scope this version already minted for this entry, if any — the token it holds stays the one
   * n8n carries, so a re-activation is a repoint and not a second live credential. `token_hash` comes
   * along because reuse is only safe when the secret still holds the value it was minted from.
   */
  private async existingScope(input: {
    instanceId: string;
    workflowId: string;
    idempotencyKey?: string;
  }): Promise<{
    id: string;
    secret_ref: string;
    token_hash: string | null;
    expires_at: Date;
    mode: string;
    operations: string[];
  } | null> {
    if (input.idempotencyKey === undefined) return null;
    const result = await this.pool.query<{
      id: string;
      secret_ref: string;
      token_hash: string | null;
      expires_at: Date;
      mode: string;
      operations: string[];
    }>(
      `SELECT id, secret_ref, token_hash, expires_at, mode, operations
         FROM credential_scope
        WHERE idempotency_key = $1 AND workflow_id = $2 AND instance_id = $3
          AND revoked_at IS NULL AND expires_at > now()`,
      [input.idempotencyKey, input.workflowId, input.instanceId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * The scope behind a token the broker was handed.
   *
   * The digest is the index (migration 0027) and the version join is the bound: a token outlives its
   * version only until the next activation, whatever its `expires_at` says.
   */
  async verifyToken(token: string): Promise<VerifiedScope | null> {
    if (!token.startsWith('seamnex_')) return null;
    const result = await this.pool.query<{
      id: string;
      instance_id: string;
      workflow_id: string;
      version_id: string | null;
      operations: string[];
      mode: string;
      expires_at: Date;
    }>(
      `SELECT s.id, s.instance_id, s.workflow_id, s.version_id, s.operations, s.mode, s.expires_at
         FROM credential_scope s
         JOIN workflow w ON w.id = s.workflow_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
          AND (s.version_id IS NULL OR s.version_id = w.current_version_id)`,
      [tokenDigest(token)],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      scopeId: row.id,
      instanceId: row.instance_id,
      workflowId: row.workflow_id,
      versionId: row.version_id,
      operations: row.operations,
      mode: row.mode === 'write' ? 'write' : 'read',
      expiresAt: row.expires_at.toISOString(),
    };
  }

  /** Revocation is immediate and audited; the secret itself is left to M15's retention rules. */
  async revoke(scopeId: string, actorId = 'platform'): Promise<void> {
    await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const result = await tx.query(
        `UPDATE credential_scope SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`,
        [scopeId],
      );
      if (result.rowCount === 0) {
        throw new AppError({
          code: 'NOT_FOUND',
          detail: `No live credential scope ${scopeId}.`,
          remediation: 'Refresh the scope list.',
        });
      }
      await this.audit.append(
        {
          action: 'credential.scope.revoked',
          actorType: 'user',
          actorId,
          targetType: 'credential_scope',
          targetId: scopeId,
          outcome: 'success',
        },
        tx,
      );
    });
  }

  async list(instanceId: string): Promise<CredentialScope[]> {
    const result = await this.pool.query<{
      id: string;
      instance_id: string;
      operations: string[];
      mode: string;
      issued_at: Date;
      expires_at: Date;
      revoked_at: Date | null;
    }>(
      `SELECT id, instance_id, operations, mode, issued_at, expires_at, revoked_at
         FROM credential_scope WHERE instance_id = $1 ORDER BY issued_at DESC`,
      [instanceId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      instanceId: row.instance_id,
      product: instanceId,
      operations: row.operations,
      mode: row.mode as CredentialScope['mode'],
      issuedAt: row.issued_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
      brokered: true,
    }));
  }

  // ---- bounded-write grants (ADR-BE-45) -------------------------------------------------------

  /** The operations a deployment has a live grant for. */
  private async grantedOperations(instanceId: string): Promise<string[]> {
    const result = await this.pool.query<{ operations: string[] | null }>(
      `SELECT seamnex_granted_operations($1) AS operations`,
      [instanceId],
    );
    return result.rows[0]?.operations ?? [];
  }

  async findWriteGrant(instanceId: string, operation: string): Promise<WriteGrantLookup | null> {
    const result = await this.pool.query<{
      fields_digest: string;
      max_per_hour: number;
    }>(
      `SELECT fields_digest, max_per_hour
         FROM operation_write_grant
        WHERE instance_id = $1 AND operation = $2 AND revoked_at IS NULL`,
      [instanceId, operation],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      instanceId,
      operation,
      fieldsDigest: row.fields_digest,
      maxPerHour: row.max_per_hour,
    };
  }

  async listWriteGrants(instanceId: string): Promise<WriteGrantState[]> {
    const instance = await this.pool.query<{ entry_key: string }>(
      `SELECT entry_key FROM instance WHERE id = $1 AND deleted_at IS NULL`,
      [instanceId],
    );
    const entryKey = instance.rows[0]?.entry_key;
    if (entryKey === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        detail: `No instance ${instanceId}.`,
        remediation: 'Refresh the instance list.',
      });
    }

    const [grants, snapshot] = await Promise.all([
      this.pool.query<{
        operation: string;
        granted_by: string;
        justification: string;
        fields_digest: string;
        max_per_hour: number;
        granted_at: Date;
        review_at: Date | null;
      }>(
        `SELECT operation, granted_by, justification, fields_digest, max_per_hour, granted_at, review_at
           FROM operation_write_grant
          WHERE instance_id = $1 AND revoked_at IS NULL
          ORDER BY operation`,
        [instanceId],
      ),
      this.pool.query<{ operations: unknown }>(
        `SELECT payload->'operations' AS operations FROM registry_snapshot WHERE instance_id = $1`,
        [instanceId],
      ),
    ]);

    const declared = new Map<string, unknown>();
    const rawOperations = Array.isArray(snapshot.rows[0]?.operations)
      ? (snapshot.rows[0]?.operations as unknown[])
      : [];
    for (const entry of rawOperations) {
      if (typeof entry === 'object' && entry !== null) {
        const record = entry as { id?: unknown; mode?: unknown; write?: unknown };
        if (typeof record.id === 'string') declared.set(record.id, record);
      }
    }

    return grants.rows.map((row) => {
      const operation = declared.get(row.operation) as
        { mode?: unknown; write?: unknown } | undefined;
      const write =
        operation !== undefined && operation.mode === 'write'
          ? parseWriteDescriptor(operation.write)
          : null;
      return {
        instanceId,
        entryKey,
        operation: row.operation,
        grantedBy: row.granted_by,
        justification: row.justification,
        fieldsDigest: row.fields_digest,
        maxPerHour: row.max_per_hour,
        grantedAt: row.granted_at.toISOString(),
        reviewAt: row.review_at?.toISOString() ?? null,
        revokedAt: null,
        digestCurrent: write !== null && writeDescriptorDigest(write) === row.fields_digest,
        declared: write !== null,
      };
    });
  }

  async createWriteGrant(
    input: {
      instanceId: string;
      operation: string;
      justification: string;
      maxPerHour?: number;
      reviewAt?: string;
    },
    actorId: string,
  ): Promise<WriteGrant> {
    const instance = await this.pool.query<{
      entry_key: string;
      granularity: string | null;
    }>(
      `SELECT i.entry_key, seamnex_effective_granularity(i.id) AS granularity
         FROM instance i WHERE i.id = $1 AND i.deleted_at IS NULL`,
      [input.instanceId],
    );
    const row = instance.rows[0];
    if (row === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        detail: `No instance ${input.instanceId}.`,
        remediation: 'Refresh the instance list.',
      });
    }

    const granularity: CredentialGranularity =
      row.granularity === 'scoped' || row.granularity === 'account' || row.granularity === 'none'
        ? row.granularity
        : 'none';
    if (granularity !== 'account') {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail:
          granularity === 'scoped'
            ? `${row.entry_key} issues operation-scoped credentials, so it needs no grant (W1).`
            : `${row.entry_key} exposes no brokered credential, so no grant can make it writable (W3).`,
        remediation:
          granularity === 'scoped'
            ? 'Bind the operation directly; the product bounds the write itself.'
            : 'Record a verified credential granularity for the product first (FR-2.14).',
      });
    }
    if (egressAuthMissing(row.entry_key)) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `${row.entry_key} has no egress credential registered, so the broker could not perform the write.`,
        remediation: 'Register the product in apps/api/src/common/workflow/egress-auth.ts first.',
      });
    }
    if (egressAuthKind(row.entry_key) === 'session') {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `${row.entry_key} is authenticated by an interactive session, which is not a machine credential (ADR-BE-45 guard 5).`,
        remediation:
          'The broker would be acting as a person. Read-only operations remain available; a write needs a product-issued token.',
      });
    }

    const snapshot = await this.pool.query<{ operations: unknown }>(
      `SELECT payload->'operations' AS operations FROM registry_snapshot WHERE instance_id = $1`,
      [input.instanceId],
    );
    const operations = Array.isArray(snapshot.rows[0]?.operations)
      ? snapshot.rows[0]?.operations
      : [];
    const operation = (operations as unknown[]).find(
      (entry): entry is { id: string; mode?: unknown; write?: unknown } =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { id?: unknown }).id === input.operation,
    );
    const write =
      operation !== undefined && operation.mode === 'write'
        ? parseWriteDescriptor(operation.write)
        : null;
    if (write === null) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `${row.entry_key} "${input.operation}" is not a bounded write operation: the catalogue declares no write descriptor for it.`,
        remediation:
          'Declare integration.operationInventory[].write for the operation, rebuild the registry, then grant it (ADR-BE-45).',
      });
    }

    const digest = writeDescriptorDigest(write);
    const existing = await this.findWriteGrant(input.instanceId, input.operation);
    const maxPerHour = input.maxPerHour ?? write.maxPerHour;

    const created = await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const upserted = await tx.query<{
        granted_at: Date;
        review_at: Date | null;
        granted_by: string;
        justification: string;
        fields_digest: string;
        max_per_hour: number;
      }>(
        /*
         * One live row per operation. Re-granting updates it rather than adding a second one, which
         * is what re-verification after a catalogue change needs: the grant never disappears.
         */
        `INSERT INTO operation_write_grant
           (instance_id, operation, granted_by, justification, fields_digest, max_per_hour, review_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
         ON CONFLICT (instance_id, operation) WHERE revoked_at IS NULL
         DO UPDATE SET granted_by = EXCLUDED.granted_by,
                       justification = EXCLUDED.justification,
                       fields_digest = EXCLUDED.fields_digest,
                       max_per_hour = EXCLUDED.max_per_hour,
                       review_at = EXCLUDED.review_at,
                       granted_at = now()
         RETURNING granted_at, review_at, granted_by, justification, fields_digest, max_per_hour`,
        [
          input.instanceId,
          input.operation,
          actorId,
          input.justification,
          digest,
          maxPerHour,
          input.reviewAt ?? null,
        ],
      );
      const settled = upserted.rows[0];
      if (settled === undefined) {
        throw new AppError({ code: 'INTERNAL_ERROR', detail: 'The write grant was not recorded.' });
      }
      await this.audit.append(
        {
          action:
            existing === null
              ? 'credential.write_grant.created'
              : 'credential.write_grant.reverified',
          actorType: 'user',
          actorId,
          targetType: 'instance',
          targetId: input.instanceId,
          outcome: 'success',
          detail: {
            entryKey: row.entry_key,
            operation: input.operation,
            fieldsDigest: digest,
            maxPerHour: settled.max_per_hour,
            reviewAt: settled.review_at?.toISOString() ?? null,
            justification: settled.justification,
          },
        },
        tx,
      );
      return settled;
    });

    return {
      instanceId: input.instanceId,
      entryKey: row.entry_key,
      operation: input.operation,
      grantedBy: created.granted_by,
      justification: created.justification,
      fieldsDigest: created.fields_digest,
      maxPerHour: created.max_per_hour,
      grantedAt: created.granted_at.toISOString(),
      reviewAt: created.review_at?.toISOString() ?? null,
      revokedAt: null,
    };
  }

  async revokeWriteGrant(instanceId: string, operation: string, actorId: string): Promise<void> {
    await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const revoked = await tx.query(
        `UPDATE operation_write_grant SET revoked_at = now()
          WHERE instance_id = $1 AND operation = $2 AND revoked_at IS NULL`,
        [instanceId, operation],
      );
      if (revoked.rowCount === 0) {
        throw new AppError({
          code: 'NOT_FOUND',
          detail: `No live write grant for "${operation}" on ${instanceId}.`,
          remediation: 'Refresh the grant list.',
        });
      }
      /*
       * A scope that named the operation is no longer bounded by anything, so it is revoked in the
       * same statement. The broker would refuse the write on its own (the grant is gone), but a
       * token that cannot be used should not stay live: revocation is the state change, and the
       * refusal is the backstop.
       */
      const scopes = await tx.query(
        `UPDATE credential_scope SET revoked_at = now()
          WHERE instance_id = $1 AND mode = 'write' AND revoked_at IS NULL
            AND operations @> ARRAY[$2]::text[]`,
        [instanceId, operation],
      );
      await this.audit.append(
        {
          action: 'credential.write_grant.revoked',
          actorType: 'user',
          actorId,
          targetType: 'instance',
          targetId: instanceId,
          outcome: 'success',
          detail: { operation, scopesRevoked: scopes.rowCount ?? 0 },
        },
        tx,
      );
    });
  }

  /**
   * The declared fact, resolved by the database's own resolver (migration 0017).
   *
   * `integration_metadata` is a per-instance table whose columns are snake_case — the previous query
   * read `m.payload->>'credentialGranularity'`, a JSONB column that `integration_metadata` never had,
   * so it failed outright and the gate above never saw a value. Calling `seamnex_effective_granularity`
   * instead of re-implementing the join means the application and invariant 4 cannot disagree about
   * which of the two records (per-instance verification, entry-level catalog document) wins.
   */
  private async granularity(instanceId: string): Promise<CredentialGranularity> {
    const result = await this.pool.query<{ granularity: string | null }>(
      `SELECT seamnex_effective_granularity($1) AS granularity`,
      [instanceId],
    );
    const value = result.rows[0]?.granularity;
    return value === 'scoped' || value === 'account' || value === 'none' ? value : 'none';
  }

  private async currentVersionId(workflowId: string): Promise<string | null> {
    const result = await this.pool.query<{ current_version_id: string | null }>(
      `SELECT current_version_id FROM workflow WHERE id = $1`,
      [workflowId],
    );
    return result.rows[0]?.current_version_id ?? null;
  }
}

/** SHA-256 of a broker token: the only form `credential_scope.token_hash` ever holds. */
export function tokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * A broker token's random half.
 *
 * `Math.random()` is a predictably seeded PRNG, not a secret source: 24 bytes drawn from it are not
 * 24 bytes of entropy, and a token that authorises writes to a product must be unguessable
 * (NFR-4.14). `randomBytes` is the platform's CSPRNG, and the same rule the trigger ingress already
 * applies to its own token.
 *
 * 32 bytes: the token arrives in an `Authorization` header on every egress call, so it is sized to be
 * far beyond brute force rather than to be short.
 */
function cryptoRandom(): string {
  return randomBytes(32).toString('hex');
}

/**
 * The M15 secret name for one idempotency key.
 *
 * A digest of the whole key, not its first 32 characters. The key is
 * `<workflow id>:<entry key>:<mode>`, and a workflow id is a 36-character UUID, so a prefix kept
 * nothing but the workflow — every product a workflow touches was filed under one name. `put` upserts
 * `secret` on `(scope, owner_id, name)`, so the second product's mint wrote a new *version of the
 * first product's secret* and destroyed the token n8n was already carrying for it. Each product now
 * gets its own row, while a retried activation still derives the same name it derived last time.
 */
function stored_key(key: string | undefined): string {
  return key === undefined
    ? 'default'
    : createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32);
}
