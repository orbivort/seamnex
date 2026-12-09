import { z } from 'zod';
import { CREDENTIAL_GRANULARITIES, GUARANTEE_CLASSES, WRITE_MODES } from '../enums';
import { EntryKeySchema, IdSchema, TimestampSchema } from './common';
import { EventModeSchema, OperationBaseSchema } from './catalog';

/**
 * FR-2.14/AC-41: which of the served facts were actually verified at onboarding.
 *
 * The registry used to present catalogue assumptions as verified because the projection coalesced
 * them with a verified row and stamped one `verifiedAt` over the result. Naming the verified subset
 * lets a consumer see provenance without diffing two documents.
 */
export const VERIFIED_FACT_KEYS = [
  'apiBaseUrl',
  'authMethod',
  'guaranteeClass',
  'operations',
  'eventModes',
  'credentialGranularity',
  'sessionMaxMinutes',
  'sloSupported',
] as const;

export type VerifiedFactKey = (typeof VERIFIED_FACT_KEYS)[number];

/**
 * One operation as the platform publishes it, which is one fact more than the catalogue declared:
 * whether **this deployment** may write it.
 *
 * The catalogue cannot answer that — it does not know the grant. So the registry adds it, and the
 * console's target picker and the workflow canvas read the verdict from here instead of re-deriving
 * it. `writable` is optional so a snapshot written by a build that predates grants still parses;
 * consumers read absent as `false`.
 */
export const RegistryOperationSchema = OperationBaseSchema.extend({
  writable: z.boolean().optional(),
});

export const RegistryEntrySchema = z.object({
  instanceId: IdSchema,
  entryKey: EntryKeySchema,
  product: z.string().min(1),
  slug: z.string().min(1),
  route: z.string().min(1),
  version: z.string().min(1),
  apiBaseUrl: z.string().min(1),
  authMethod: z.string().min(1),
  guaranteeClass: z.enum(GUARANTEE_CLASSES),
  operations: z.array(RegistryOperationSchema),
  eventModes: z.array(EventModeSchema),
  credentialGranularity: z.enum(CREDENTIAL_GRANULARITIES),
  /**
   * ADR-BE-45. Optional for the same upgrade reason as `writable`: a snapshot built before the
   * bounded-write release has no field, and a required one would make the whole registry unreadable
   * until every instance was rebuilt. Absent means "derive it from `writeEligible`".
   */
  writeMode: z.enum(WRITE_MODES).optional(),
  sloSupported: z.boolean(),
  writeEligible: z.boolean(),
  /** `false` only for `none`: without an API credential not even a read scope can be brokered. */
  workflowEligible: z.boolean(),
  owner: z.string().min(1),
  verifiedAt: TimestampSchema,
  nextReviewAt: TimestampSchema,
  stale: z.boolean(),
  /** Facts backed by the verification row rather than by the catalogue document. */
  verifiedFacts: z.array(z.enum(VERIFIED_FACT_KEYS)),
});

export const OperationsResponseSchema = z.object({
  target: z.string().min(1),
  operations: z.array(RegistryOperationSchema),
  eventModes: z.array(EventModeSchema),
});

export type RegistryEntry = z.infer<typeof RegistryEntrySchema>;
export type OperationsResponse = z.infer<typeof OperationsResponseSchema>;
