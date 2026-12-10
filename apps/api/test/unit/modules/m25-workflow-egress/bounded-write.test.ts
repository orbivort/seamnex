import { describe, expect, it } from 'vitest';
import type { OperationWrite } from '@seamnex/domain';
import {
  bodyDigest,
  resolveFoundPath,
  substituteLookup,
  validateWriteBody,
} from '../../../../src/modules/m25-workflow-egress/bounded-write';

/**
 * ADR-BE-45 guards 2 and 3, run twice with different shapes.
 *
 * The second descriptor is a Mautic-shaped contact create, not an OpenProject project: the guards
 * must be a function of what the catalogue declares, not of one product's field names. Every case
 * below therefore goes through a helper rather than naming `projects.write` directly.
 */
const PROJECT: OperationWrite = {
  fields: [
    { name: 'name', type: 'string', required: true, maxLength: 255 },
    {
      name: 'identifier',
      type: 'string',
      required: true,
      pattern: '^[a-z0-9][a-z0-9_-]{1,62}$',
    },
    { name: 'description', type: 'string', required: false, maxLength: 32 },
  ],
  naturalKey: {
    lookupPath: '/api/v3/projects',
    lookupQuery: 'filters=[{"identifier":{"operator":"=","values":["{identifier}"]}}]',
    foundPath: 'elements.0.id',
    field: 'identifier',
  },
  maxPerHour: 60,
};

const CONTACT: OperationWrite = {
  fields: [
    { name: 'email', type: 'string', required: true, maxLength: 120 },
    { name: 'firstname', type: 'string', required: true },
    { name: 'score', type: 'number', required: false },
    { name: 'active', type: 'boolean', required: false },
  ],
  naturalKey: {
    lookupPath: '/api/contacts',
    lookupQuery: 'where[email]={email}',
    foundPath: 'contacts.0.id',
    field: 'email',
  },
  maxPerHour: 5,
};

function body(write: OperationWrite, value: unknown): ReturnType<typeof validateWriteBody> {
  return validateWriteBody(write, Buffer.from(JSON.stringify(value), 'utf8'));
}

const CASES: readonly (readonly [string, OperationWrite, Record<string, unknown>])[] = [
  ['project', PROJECT, { name: 'Apollo', identifier: 'apollo-1', description: 'From the CRM' }],
  ['contact', CONTACT, { email: 'a@example.test', firstname: 'Ada', score: 12, active: true }],
];

describe.each(CASES)('%s descriptor', (_name, write, good) => {
  it('accepts exactly the declared fields and re-serialises them', () => {
    const result = validateWriteBody(write, Buffer.from(JSON.stringify(good), 'utf8'));

    expect(result).toEqual({ ok: true, body: good });
  });

  it('refuses a field the descriptor did not grant', () => {
    const result = body(write, { ...good, injected: 'nope' });

    expect(result).toMatchObject({
      ok: false,
      problem: { code: 'WRITE_FIELD_NOT_GRANTED' },
    });
  });

  it('refuses a missing required field and names it', () => {
    const required = write.fields.find((field) => field.required);
    const withoutRequired = { ...good } as Record<string, unknown>;
    delete withoutRequired[required?.name ?? ''];

    const result = body(write, withoutRequired);

    expect(result).toMatchObject({ ok: false, problem: { code: 'WRITE_BODY_INVALID' } });
    if (!result.ok) expect(result.problem.detail).toContain(required?.name ?? '');
  });

  it('refuses an object where a scalar was declared', () => {
    const first = write.fields[0]?.name ?? '';
    const result = body(write, { ...good, [first]: { nested: true } });

    expect(result).toMatchObject({ ok: false, problem: { code: 'WRITE_BODY_INVALID' } });
    if (!result.ok) expect(result.problem.detail).toContain('must be a string');
  });
});

describe('coercion', () => {
  it('accepts a numeric or boolean value n8n sent as text', () => {
    const result = body(CONTACT, {
      email: 'a@example.test',
      firstname: 'Ada',
      score: '42',
      active: 'false',
    });

    expect(result).toEqual({
      ok: true,
      body: { email: 'a@example.test', firstname: 'Ada', score: 42, active: false },
    });
  });

  it('refuses a numeric field that does not parse', () => {
    const result = body(CONTACT, { email: 'a@example.test', firstname: 'Ada', score: 'twelve' });

    expect(result).toMatchObject({
      ok: false,
      problem: { code: 'WRITE_BODY_INVALID' },
    });
  });
});

describe('bounds', () => {
  it('enforces maxLength and the declared pattern', () => {
    expect(body(PROJECT, { name: 'x'.repeat(256), identifier: 'ok-1' })).toMatchObject({
      ok: false,
    });
    expect(body(PROJECT, { name: 'Apollo', identifier: 'Not Valid!' })).toMatchObject({
      ok: false,
    });
  });

  it('drops an optional empty value rather than sending it', () => {
    const result = body(PROJECT, { name: 'Apollo', identifier: 'ok-1', description: '' });

    expect(result).toEqual({
      ok: true,
      body: { name: 'Apollo', identifier: 'ok-1' },
    });
  });
});

describe('malformed bodies', () => {
  it('refuses an empty body, non-JSON and a non-object', () => {
    expect(validateWriteBody(PROJECT, null)).toMatchObject({ ok: false });
    expect(validateWriteBody(PROJECT, Buffer.from('not json'))).toMatchObject({ ok: false });
    expect(validateWriteBody(PROJECT, Buffer.from('[]'))).toMatchObject({ ok: false });
    expect(validateWriteBody(PROJECT, Buffer.from('null'))).toMatchObject({ ok: false });
  });
});

describe('substituteLookup', () => {
  it('substitutes only declared values, URI-encoded', () => {
    const query = substituteLookup(PROJECT.naturalKey, { identifier: 'a b&c' });

    expect(query).toContain(encodeURIComponent('a b&c'));
    expect(query).not.toContain('a b&c');
  });

  it('answers null when the natural key is not in the body, so the caller refuses', () => {
    expect(substituteLookup(PROJECT.naturalKey, { name: 'Apollo' })).toBeNull();
  });

  it('answers an empty string when the descriptor declares no query', () => {
    expect(substituteLookup({ ...PROJECT.naturalKey, lookupQuery: undefined }, {})).toBe('');
  });
});

describe('resolveFoundPath', () => {
  it('walks an object and an array index', () => {
    expect(resolveFoundPath({ elements: [{ id: 17 }] }, 'elements.0.id')).toBe(17);
    expect(resolveFoundPath({ contacts: [] }, 'contacts.0.id')).toBeUndefined();
    expect(resolveFoundPath(null, 'a.b')).toBeUndefined();
  });

  /*
   * Mautic answers its exact-match lookup with a map keyed by record id
   * (`{"total":1,"contacts":{"1791":{…}}}`), so no numeric segment can name the entry. `*` reads the
   * first value, and reads the first element of an array as well — one descriptor then survives a
   * product that answers either shape.
   */
  it('takes the first entry of a collection, list or map', () => {
    expect(resolveFoundPath({ total: 1, contacts: { 1791: { id: 1791 } } }, 'contacts.*.id')).toBe(
      1791,
    );
    expect(resolveFoundPath({ contacts: [{ id: 7 }] }, 'contacts.*.id')).toBe(7);
    expect(resolveFoundPath({ total: 0, contacts: {} }, 'contacts.*.id')).toBeUndefined();
    expect(resolveFoundPath({ contacts: 'none' }, 'contacts.*.id')).toBeUndefined();
  });

  it('keeps a numeric segment a key lookup on a map, not a wildcard', () => {
    expect(resolveFoundPath({ contacts: { 0: { id: 9 } } }, 'contacts.0.id')).toBe(9);
  });
});

describe('bodyDigest', () => {
  it('hashes bytes and reports null for no body', () => {
    expect(bodyDigest(Buffer.from('{}'))).toHaveLength(64);
    expect(bodyDigest(Buffer.from('{}'))).toBe(bodyDigest(Buffer.from('{}')));
    expect(bodyDigest(null)).toBeNull();
  });
});
