import { createHash } from 'node:crypto';
import { WRITE_TOKEN_PATTERN, type NaturalKey, type OperationWrite } from '@seamnex/domain';

/**
 * ADR-BE-45 guards 2 and 3, as pure functions.
 *
 * The broker's whole claim for a bounded write is "the platform bounds the request". That claim is
 * only checkable if the body and the lookup are decided somewhere a unit test can reach, so both
 * live here and `egress.service.ts` only sequences them.
 */

export type WriteBodyProblem = {
  readonly code: 'WRITE_BODY_INVALID' | 'WRITE_FIELD_NOT_GRANTED';
  readonly detail: string;
  readonly remediation: string;
};

export type WriteBodyResult =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly problem: WriteBodyProblem };

/**
 * Validate the outgoing body against the declared descriptor (guard 2).
 *
 * Three refusals matter, and they are different statements:
 *
 *   - **unknown field** — the author mapped something the grant does not cover. This is the guard
 *     that turns an account token into one request shape, so it is reported with its own code.
 *   - **missing required** — the product would refuse, and we would rather say which field.
 *   - **wrong type** — a string where the product expects a number, which the product reports as a
 *     validation error that never names the mapping.
 *
 * Numeric and boolean strings are coerced: n8n's HTTP node sends every mapped value as text, and
 * refusing `"42"` for a numeric field would make every numeric mapping need a transform the console
 * cannot express. Objects, arrays and null are refused for every type.
 */
export function validateWriteBody(write: OperationWrite, raw: Buffer | null): WriteBodyResult {
  if (raw === null || raw.length === 0) {
    return invalid(
      'The write sent no body.',
      'Map at least one field before running the workflow.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return invalid(
      'The write body is not valid JSON.',
      'Map fields on the node; the broker forwards the object n8n builds, not text.',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalid(
      'The write body is not a JSON object.',
      'Map fields individually on the node so n8n sends a key/value body.',
    );
  }

  const body = parsed as Record<string, unknown>;
  const declared = new Map(write.fields.map((field) => [field.name, field]));

  for (const name of Object.keys(body)) {
    if (!declared.has(name)) {
      return {
        ok: false,
        problem: {
          code: 'WRITE_FIELD_NOT_GRANTED',
          detail: `The write sent "${name}", which the granted descriptor does not declare.`,
          remediation: `Declare "${name}" in the catalogue write descriptor and re-grant, or stop mapping it.`,
        },
      };
    }
  }

  const normalised: Record<string, unknown> = {};
  for (const field of write.fields) {
    const value = body[field.name];
    if (value === undefined || value === null || value === '') {
      if (field.required) {
        return invalid(
          `The write sends no value for required field "${field.name}".`,
          `Map "${field.name}" from the source record, or give the row a default.`,
        );
      }
      continue;
    }

    const coerced = coerce(field, value);
    if (coerced === null) {
      return invalid(
        `Field "${field.name}" must be a ${field.type}; it received ${describe(value)}.`,
        `Map a ${field.type} value, or convert it with a transform.`,
      );
    }
    if (typeof coerced === 'string' && field.maxLength !== undefined) {
      if (coerced.length > field.maxLength) {
        return invalid(
          `Field "${field.name}" is ${coerced.length} characters; the descriptor allows ${field.maxLength}.`,
          'Shorten the mapped value, or raise the declared maximum and re-grant.',
        );
      }
    }
    if (typeof coerced === 'string' && field.pattern !== undefined) {
      if (!new RegExp(field.pattern).test(coerced)) {
        return invalid(
          `Field "${field.name}" does not match the declared pattern.`,
          `The product refuses this shape; map a value matching ${field.pattern}.`,
        );
      }
    }
    normalised[field.name] = coerced;
  }

  return { ok: true, body: normalised };
}

function coerce(field: OperationWrite['fields'][number], value: unknown): unknown {
  switch (field.type) {
    case 'string':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      return null;
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    }
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      return null;
  }
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  return value === null ? 'null' : typeof value;
}

function invalid(detail: string, remediation: string): WriteBodyResult {
  return { ok: false, problem: { code: 'WRITE_BODY_INVALID', detail, remediation } };
}

/**
 * The lookup URL for guard 3, or `null` when the template names a value the body does not carry.
 *
 * The catalogue schema requires every `{token}` in `lookupQuery` to name a **required** field, so
 * `null` here means a descriptor that slipped past validation (an older snapshot). The caller
 * refuses rather than creating blind — a create that cannot check for its natural key is exactly the
 * duplicate this guard exists to prevent.
 */
export function substituteLookup(key: NaturalKey, body: Record<string, unknown>): string | null {
  const template = key.lookupQuery;
  if (template === undefined) return '';
  let missing = false;
  const substituted = template.replace(WRITE_TOKEN_PATTERN, (_match, token: string) => {
    const value = body[token];
    if (value === undefined || value === null || value === '') {
      missing = true;
      return '';
    }
    return encodeURIComponent(String(value));
  });
  return missing ? null : substituted;
}

/**
 * Resolve a dot path (`elements.0.id`) into a parsed JSON payload.
 *
 * `*` takes the first element of an array or the first value of an object map. The wildcard exists
 * because products disagree about the shape of a collection: OpenProject answers a HAL list
 * (`elements.0.id`), Mautic answers an id-keyed map (`{"contacts":{"1791":{…}}}`) whose keys are
 * record ids the descriptor cannot know. One descriptor can then say `contacts.*.id` and read the
 * record whichever envelope the product uses, without the resolver guessing at numeric segments
 * (a map may legitimately have a key `"0"`).
 */
export function resolveFoundPath(payload: unknown, path: string): unknown {
  let current = payload;
  for (const segment of path.split('.')) {
    if (segment === '*') {
      if (Array.isArray(current)) {
        current = current[0];
        continue;
      }
      if (current !== null && typeof current === 'object') {
        current = Object.values(current as Record<string, unknown>)[0];
        continue;
      }
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
    if (current === undefined) return undefined;
  }
  return current;
}

/** SHA-256 of the body as sent, so an audit row can name the payload without storing it. */
export function bodyDigest(body: Buffer | null): string | null {
  if (body === null) return null;
  return createHash('sha256').update(body).digest('hex');
}
