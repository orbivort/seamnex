import { describe, expect, it } from 'vitest';
import type { OperationWrite } from '@seamnex/domain';
import {
  canonicalJson,
  parseWriteDescriptor,
  writeDescriptorDigest,
} from '../../../../src/common/workflow/write-descriptor';

/**
 * ADR-BE-45 — a grant is bound to the descriptor by this digest, so the digest is the difference
 * between "the owner approved this shape" and "the owner approved an operation id".
 *
 * Two properties decide whether that binding works: the same descriptor must hash the same however
 * it was serialised (key order differs between a catalogue file and a snapshot), and anything that
 * is not a descriptor must be refused rather than hashed into a value nothing can match.
 */
describe('canonical JSON', () => {
  it('writes primitives the way JSON does, and null for a value JSON cannot carry', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson('create')).toBe('"create"');
    expect(canonicalJson(60)).toBe('60');
    expect(canonicalJson(true)).toBe('true');
    // `JSON.stringify(undefined)` is `undefined`; a descriptor position must still be a value.
    expect(canonicalJson(undefined)).toBe('null');
  });

  it('sorts object keys at every depth without reordering arrays', () => {
    const left = { b: 1, a: { d: [3, 1, 2], c: 'x' } };
    const right = { a: { c: 'x', d: [3, 1, 2] }, b: 1 };

    expect(canonicalJson(left)).toBe('{"a":{"c":"x","d":[3,1,2]},"b":1}');
    expect(canonicalJson(right)).toBe(canonicalJson(left));
  });

  it('keeps an empty array and an empty object distinct', () => {
    expect(canonicalJson([])).toBe('[]');
    expect(canonicalJson({})).toBe('{}');
  });
});

const WRITE = {
  fields: [
    { name: 'name', type: 'string', required: true, maxLength: 255 },
    { name: 'identifier', type: 'string', required: true, pattern: '^[a-z0-9][a-z0-9_-]+$' },
  ],
  naturalKey: {
    lookupPath: '/api/v3/projects',
    lookupQuery: 'filters=[{"identifier":{"operator":"=","values":["{identifier}"]}}]',
    foundPath: 'elements.0.id',
    field: 'identifier',
  },
  maxPerHour: 60,
} as const;

/** The fixture is only useful normalised: an unparsed descriptor is exactly what the digest refuses. */
function descriptor(raw: unknown): OperationWrite {
  const parsed = parseWriteDescriptor(raw);
  if (parsed === null) throw new Error('the fixture descriptor must parse');
  return parsed;
}

describe('write descriptor digest', () => {
  it('hashes the same descriptor the same way regardless of key order', () => {
    const reordered = {
      maxPerHour: WRITE.maxPerHour,
      naturalKey: {
        field: 'identifier',
        foundPath: 'elements.0.id',
        lookupQuery: WRITE.naturalKey.lookupQuery,
        lookupPath: '/api/v3/projects',
      },
      fields: WRITE.fields,
    };

    expect(writeDescriptorDigest(descriptor(reordered))).toBe(
      writeDescriptorDigest(descriptor(WRITE)),
    );
  });

  it('hashes a changed bound to a different value, which is what invalidates a grant', () => {
    const widened = parseWriteDescriptor({
      ...WRITE,
      fields: [{ name: 'name', type: 'string', required: true, maxLength: 4_096 }, WRITE.fields[1]],
    });

    expect(widened).not.toBeNull();
    if (widened === null) return;
    expect(writeDescriptorDigest(widened)).not.toBe(writeDescriptorDigest(descriptor(WRITE)));
  });
});

describe('parseWriteDescriptor', () => {
  it('applies the declared defaults, so a descriptor hashed without them still matches', () => {
    const parsed = parseWriteDescriptor({
      fields: [{ name: 'identifier', type: 'string' }],
      naturalKey: {
        lookupPath: '/api/v3/projects',
        foundPath: 'elements.0.id',
        field: 'identifier',
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.maxPerHour).toBe(60);
    expect(parsed?.fields[0]?.required).toBe(false);
  });

  it('answers null for anything that is not a descriptor', () => {
    expect(parseWriteDescriptor(undefined)).toBeNull();
    expect(parseWriteDescriptor({})).toBeNull();
    // `lookupPath` must be absolute from the product origin; a relative one is a guess.
    expect(
      parseWriteDescriptor({
        fields: [{ name: 'identifier', type: 'string' }],
        naturalKey: { lookupPath: 'projects', foundPath: 'elements.0.id', field: 'identifier' },
      }),
    ).toBeNull();
  });
});
