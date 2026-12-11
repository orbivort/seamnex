import { createHash } from 'node:crypto';
import { OperationWriteSchema, type OperationWrite } from '@seamnex/domain';

/**
 * ADR-BE-45 — the digest that binds a write grant to the catalogue descriptor it was granted for.
 *
 * It lives in the API, not `@seamnex/domain`, for one reason: it needs a synchronous hash and the
 * domain package is bundled into the browser apps, where `node:crypto` does not exist. The console
 * never computes it; the grant route and the broker do, through this file, so the two cannot
 * disagree about the value a grant is bound to.
 */

/**
 * Deterministic JSON: object keys sorted at every depth.
 *
 * `JSON.stringify` honours insertion order, so the same descriptor read from two snapshots (or the
 * catalogue and a reload) could hash differently and silently invalidate every grant. Sorting makes
 * the value a property of the content.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

/**
 * The declared descriptor, normalised.
 *
 * Parsing rather than reading the raw object matters: the schema applies defaults (`required`,
 * `maxPerHour`), and a descriptor stored with those omitted would otherwise hash differently on the
 * two sides. A descriptor that does not parse is not something to hash — callers treat `null` as
 * "not a bounded write".
 */
export function parseWriteDescriptor(raw: unknown): OperationWrite | null {
  const parsed = OperationWriteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** SHA-256 hex of the normalised descriptor. */
export function writeDescriptorDigest(write: OperationWrite): string {
  return createHash('sha256').update(canonicalJson(write), 'utf8').digest('hex');
}
