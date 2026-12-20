import {
  VERIFIED_FACT_KEYS,
  isOperationWritable,
  isWorkflowEligible,
  writeMode,
} from '@seamnex/domain';
import type { RegistryEntry, VerifiedFactKey } from '@seamnex/domain';
import { CATALOG_BY_KEY } from './catalog';
import { INSTANCES } from './instances';
import { WRITE_GRANTS } from './write-grants';

/**
 * Entries whose integration facts are still catalogue assumptions.
 *
 * FR-2.14 requires verification at onboarding, and AC-41 requires the registry to say which facts
 * were actually checked. Every deployment in the eight-product set has been through onboarding, so no
 * row is an assumption; the screen keeps the branch for a record written before verification ran.
 */
const CATALOG_ASSUMED_ENTRIES = new Set<string>();

/**
 * The registry is a projection of each instance's verified facts and its live write grants, so the
 * eligibility flags come from the same domain helpers the API uses (ADR-BE-45). Deriving
 * `writeEligible` from granularity alone made a granted `account` deployment unreachable from the
 * workflow picker in dev mode.
 */
export const REGISTRY: RegistryEntry[] = INSTANCES.flatMap((instance) => {
  const entry = CATALOG_BY_KEY[instance.entryKey];
  if (!entry) return [];
  const assumed = CATALOG_ASSUMED_ENTRIES.has(entry.key);
  const granted = new Set(
    WRITE_GRANTS.filter((grant) => grant.instanceId === instance.id).map(
      (grant) => grant.operation,
    ),
  );
  const granularity = entry.integration.credentialGranularity;
  const mode = writeMode(granularity, granted.size > 0);
  return [
    {
      instanceId: instance.id,
      entryKey: instance.entryKey,
      product: instance.product,
      slug: instance.slug,
      route: `https://${instance.domainRoute}/`,
      version: instance.currentVersion,
      apiBaseUrl: entry.integration.apiBaseUrl,
      authMethod: entry.integration.authMethod,
      guaranteeClass: entry.guaranteeClass,
      operations: entry.integration.operationInventory.map((operation) => ({
        ...operation,
        writable:
          operation.mode === 'write' && isOperationWritable(granularity, granted.has(operation.id)),
      })),
      eventModes: entry.integration.eventModes,
      credentialGranularity: granularity,
      writeMode: mode,
      sloSupported: entry.integration.sloSupported,
      verifiedFacts: assumed ? [] : ([...VERIFIED_FACT_KEYS] as VerifiedFactKey[]),
      writeEligible: mode !== 'none',
      workflowEligible: isWorkflowEligible(granularity),
      owner: entry.owner.name,
      verifiedAt: entry.integration.verifiedAt,
      nextReviewAt: entry.integration.nextReviewAt,
      stale: entry.integration.stale,
    },
  ];
});

export const REGISTRY_BY_SLUG: Record<string, RegistryEntry> = Object.fromEntries(
  REGISTRY.map((entry) => [entry.slug, entry]),
);
