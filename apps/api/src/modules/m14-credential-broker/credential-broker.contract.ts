import type { CredentialScope, WriteGrant, WriteGrantState } from '@seamnex/domain';

export const CREDENTIAL_BROKER_SERVICE = Symbol('seamnex.m14.credential-broker');

/**
 * The live grant the wire checks before a bounded write (ADR-BE-45).
 *
 * `fieldsDigest` is compared with the digest of the operation's **current** catalogue descriptor, so
 * a catalogue change refuses the write until somebody re-verifies. `maxPerHour` is the budget the
 * broker enforces; it travels with the grant rather than with the catalogue because it is the
 * owner's risk decision, not the product's.
 */
export type WriteGrantLookup = {
  readonly instanceId: string;
  readonly operation: string;
  readonly fieldsDigest: string;
  readonly maxPerHour: number;
};

/**
 * What the broker learns from a presented token, or `null` when the token is unknown, expired,
 * revoked, or belongs to a version the workflow has already moved past.
 */
export type VerifiedScope = {
  readonly scopeId: string;
  readonly instanceId: string;
  readonly workflowId: string;
  readonly versionId: string | null;
  readonly operations: readonly string[];
  readonly mode: 'read' | 'write';
  readonly expiresAt: string;
};

/**
 * Owns credential_scope, broker_policy. Phase 4E.
 *
 * The C-11 rule is enforced three times, on purpose:
 *   - here, as a stated refusal with a remediation the author can act on;
 *   - in the database (invariant 4, migration 0017), which is what makes it true for a writer that
 *     never reaches this interface;
 *   - and by construction: `credential_scope.mode = 'write'` is unreachable for a product whose
 *     `credential_granularity` is not `scoped`, so the activation that would mint one cannot pass
 *     validation for that product.
 */
export interface CredentialBrokerService {
  /**
   * Mints the scope an active version's nodes call the broker with.
   *
   * `token` is the only moment the plaintext exists outside the n8n credential: it is what activation
   * writes into n8n and never stores. A re-activation of the same version returns the same token —
   * the scope is keyed by version and entry, so a retry must not leave a second live credential
   * behind. The digest, not the token, is what `credential_scope` keeps (migration 0027).
   */
  mint(input: {
    instanceId: string;
    workflowId: string;
    operations: readonly string[];
    mode: 'read' | 'write';
    ttlSeconds: number;
    idempotencyKey?: string;
    /**
     * NFR-4.14 — mint a **new** token even though a live scope already exists for this key.
     *
     * Rotation is the one caller that must not reuse: the point is to replace a token before it
     * expires, and the reuse path exists precisely to keep the previous token alive. The caller pairs
     * this with a per-generation `idempotencyKey`, because the unique index on that column rejects a
     * second row for the same key.
     */
    rotate?: boolean;
  }): Promise<{
    scopeId: string;
    secretRef: string;
    token: string;
    expiresAt: string;
    mode: 'read' | 'write';
    operations: string[];
  }>;
  revoke(scopeId: string, actorId?: string): Promise<void>;
  list(instanceId: string): Promise<CredentialScope[]>;
  /**
   * Resolves a token the broker was handed to the scope that authorises it.
   *
   * A scope is bounded by its version (the contract above), so the lookup joins `workflow` and
   * requires the version to still be the current one: publishing a new version must not leave the
   * previous token usable until it expires on its own.
   */
  verifyToken(token: string): Promise<VerifiedScope | null>;

  /**
   * ADR-BE-45 — the grant, as the wire reads it.
   *
   * `null` means "no live grant" and is the ordinary refusal, not an error: a revoked grant, a
   * snapshot that has not been rebuilt, and an operation nobody granted all answer the same way.
   */
  findWriteGrant(instanceId: string, operation: string): Promise<WriteGrantLookup | null>;

  /**
   * Every live grant on one deployment, with the two facts an operator needs to act: whether the
   * catalogue still declares the operation, and whether its descriptor still matches the digest the
   * grant was taken against.
   */
  listWriteGrants(instanceId: string): Promise<WriteGrantState[]>;

  /**
   * Record (or re-verify) a grant.
   *
   * Re-granting an operation that already has a live row **updates** it rather than adding a second
   * one: a catalogue change leaves the grant in place but its digest stale, and the repair is a
   * re-verification by the same owner — not a revoke/re-grant pair that would leave a window in
   * which no grant exists.
   */
  createWriteGrant(
    input: {
      instanceId: string;
      operation: string;
      justification: string;
      maxPerHour?: number;
      reviewAt?: string;
    },
    actorId: string,
  ): Promise<WriteGrant>;

  /** Revoke one operation's grant, and the live write scopes that depended on it. */
  revokeWriteGrant(instanceId: string, operation: string, actorId: string): Promise<void>;
}
