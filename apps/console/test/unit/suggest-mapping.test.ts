import { describe, expect, it } from 'vitest';
import type { FieldDescriptor } from '@seamnex/domain';
import {
  conversionFor,
  foldFieldName,
  suggestMappings,
  transformLabel,
} from '../../src/features/workflows/field-mapping/suggest-mapping';
import type { SampleField } from '../../src/features/workflows/field-mapping/parse-sample';

/**
 * FR-5.5 — what "suggest a mapping" is allowed to claim.
 *
 * Every pair here is a guess the author reviews, so the rules are deliberately narrow: a name that
 * matches, a name that differs only in punctuation, or a name that is a prefix of the product's own
 * spelling. A loose match (any field containing the leaf) is worse than no suggestion, because the
 * author has to audit every row the panel proposes.
 */
function descriptor(
  name: string,
  type: FieldDescriptor['type'] = 'string',
  required = false,
): FieldDescriptor {
  return { name, label: null, type, required };
}

function sample(path: string, type: SampleField['type'] = 'string'): SampleField {
  return { path, value: 'x', type };
}

describe('suggestMappings', () => {
  it('matches the leaf name exactly, and carries the product’s own spelling', () => {
    const suggestions = suggestMappings([sample('lead.lastName')], [descriptor('lastName')]);

    expect(suggestions).toEqual([
      {
        from: 'lead.lastName',
        to: 'lastName',
        transform: null,
        reason: 'same name',
        match: 'exact',
      },
    ]);
  });

  it('matches a leaf that is a prefix of the product’s name', () => {
    // The failure this replaces: `lead.email` was offered as `email`, which the product refused,
    // while the name it accepts — `emailAddress` — was three rows away in the accepted list.
    const [suggestion] = suggestMappings([sample('lead.email')], [descriptor('emailAddress')]);

    expect(suggestion?.to).toBe('emailAddress');
    expect(suggestion?.reason).toBe('name starts with “email”');
  });

  it('ignores punctuation and case, and says which difference it bridged', () => {
    const punctuation = suggestMappings([sample('lead.first_name')], [descriptor('firstName')]);
    expect(punctuation[0]?.to).toBe('firstName');
    expect(punctuation[0]?.reason).toBe('same name without punctuation');

    const casing = suggestMappings([sample('lead.LastName')], [descriptor('lastname')]);
    expect(casing[0]?.to).toBe('lastname');
    expect(casing[0]?.reason).toBe('same name, different case');
  });

  it('does not match a short leaf to any name that merely starts with it', () => {
    // `id` is inside `identifier`, but it is not a name.
    expect(suggestMappings([sample('lead.id')], [descriptor('identifier')])).toEqual([]);
  });

  it('claims a target once, in source order, and skips fields the draft already writes', () => {
    const suggestions = suggestMappings(
      [sample('lead.email'), sample('lead.emailAddress')],
      [descriptor('emailAddress')],
    );

    expect(suggestions.map((suggestion) => suggestion.to)).toEqual(['emailAddress']);

    expect(
      suggestMappings(
        [sample('lead.email')],
        [descriptor('emailAddress')],
        new Set(['emailAddress']),
      ),
    ).toEqual([]);
  });

  it('suggests the leaf name when the product publishes no schema at all', () => {
    const [suggestion] = suggestMappings([sample('lead.email')], []);

    expect(suggestion?.to).toBe('email');
    expect(suggestion?.reason).toBe('name from the path');
    expect(suggestion?.match).toBe('name-only');
  });

  it('adds the conversion the type difference needs, and never one for a plain copy', () => {
    const [textToNumber] = suggestMappings(
      [sample('lead.budget')],
      [descriptor('budget', 'number')],
    );
    expect(textToNumber?.transform).toBe('number');

    const [sameType] = suggestMappings([sample('lead.email')], [descriptor('email', 'string')]);
    expect(sameType?.transform).toBeNull();
  });

  it('leaves a field with no name to offer out of the list', () => {
    // `tags[0]` has no leaf name, so there is nothing to match; the author names the target.
    expect(suggestMappings([sample('tags[0]', 'array')], [descriptor('tags')])).toEqual([]);
  });
});

describe('conversionFor', () => {
  it('offers only pairs a catalogue conversion can bridge', () => {
    expect(conversionFor('string', 'number')).toBe('number');
    expect(conversionFor('number', 'string')).toBe('text');
    expect(conversionFor('string', 'date')).toBe('date_iso');
    expect(conversionFor('array', 'string')).toBeNull();
    expect(conversionFor('unknown', 'number')).toBeNull();
    expect(conversionFor('string', 'string')).toBeNull();
  });

  it('prints the catalogue label, and falls back to the name for an unknown conversion', () => {
    expect(transformLabel('number')).toBe('Number');
    expect(transformLabel('prose → EUR')).toBe('prose → EUR');
  });
});

describe('foldFieldName', () => {
  it('drops case and punctuation so the two spellings compare', () => {
    expect(foldFieldName('Email_Address')).toBe('emailaddress');
    expect(foldFieldName('due-date')).toBe('duedate');
  });
});
