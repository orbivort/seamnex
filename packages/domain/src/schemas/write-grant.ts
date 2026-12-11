import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common';

/**
 * ADR-BE-45: the domain owner's permission for one operation on one deployment.
 *
 * A grant is deliberately not a product-wide flag. It names the instance and the operation, so two
 * deployments of one product can have different owners, different budgets and different risk
 * acceptance, and revoking one leaves the other alone.
 *
 * `fieldsDigest` binds the grant to the catalogue's `write` descriptor at the moment it was taken.
 * A catalogue change re-computes the digest, the stored one no longer matches, and the broker
 * refuses the write until somebody re-verifies — fail-closed, which is the intended behaviour.
 */
export const WriteGrantSchema = z.object({
  instanceId: IdSchema,
  entryKey: z.string().min(1),
  operation: z.string().min(1),
  grantedBy: z.string().min(1),
  justification: z.string().min(1),
  fieldsDigest: z.string().min(1),
  maxPerHour: z.number().int().positive(),
  grantedAt: TimestampSchema,
  reviewAt: TimestampSchema.nullable(),
  revokedAt: TimestampSchema.nullable(),
});

/**
 * The grant as the operator needs to read it: whether the catalogue still matches it, and whether the
 * operation is still declared at all.
 *
 * Computed server-side because the digest cannot be recomputed from the console without a second
 * implementation of the canonical form, and two implementations is exactly how a grant silently stops
 * matching.
 */
export const WriteGrantStateSchema = WriteGrantSchema.extend({
  /** The live catalogue descriptor still hashes to `fieldsDigest`. */
  digestCurrent: z.boolean(),
  /** The registry still publishes this operation with a write descriptor. */
  declared: z.boolean(),
});

/**
 * FR-5.3 / ADR-BE-45: taking a grant is a recorded decision, not a toggle.
 *
 * The justification floor (20 characters) is the same one the break-glass and native-floor records
 * use: a decision nobody can read back is indistinguishable from a silent exception.
 */
export const WriteGrantCreateRequestSchema = z.object({
  operation: z.string().min(1),
  justification: z.string().min(20).max(2_000),
  /**
   * One write per second is the ceiling. Above it the budget stops being a brake on a loop defect and
   * becomes a throughput target, which is not what it exists for.
   */
  maxPerHour: z.number().int().positive().max(3_600).optional(),
  reviewAt: TimestampSchema.optional(),
});

export type WriteGrant = z.infer<typeof WriteGrantSchema>;
export type WriteGrantState = z.infer<typeof WriteGrantStateSchema>;
export type WriteGrantCreateRequest = z.infer<typeof WriteGrantCreateRequestSchema>;
