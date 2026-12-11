import { describe, expect, it } from 'vitest';
import type { FieldDescriptor, FieldMapping } from '@seamnex/domain';
import {
  bodyPreview,
  requiredCoverage,
  reviewRows,
  validateRows,
} from '../../src/features/workflows/field-mapping/use-mapping-draft';

/**
 * FR-5.5 — the rules the mapping ledger enforces before it offers to save.
 *
 * These are the errors an author fixes in place instead of discovering from a failed run: a row with
 * one side missing, two rows claiming one source path, and a target the product does not accept. The
 * last one is deliberately conditional — no schema means no error, because the platform cannot know.
 */
function mapping(from: string, to: string): FieldMapping {
  return { from, to, transform: null };
}

const ESPO: readonly FieldDescriptor[] = [
  { name: 'emailAddress', label: 'Email', type: 'string', required: true },
  { name: 'lastName', label: 'Last name', type: 'string', required: true },
  { name: 'description', label: null, type: 'string', required: false },
];

describe('validateRows', () => {
  it('passes a complete row whose target the product publishes', () => {
    expect(
      validateRows([mapping('lead.email', 'emailAddress')], new Set(['emailAddress'])),
    ).toEqual([null]);
  });

  it('names the missing side instead of one generic "invalid row"', () => {
    const issues = validateRows([mapping('', 'emailAddress'), mapping('lead.email', '')], null);

    expect(issues[0]?.from).toBe(
      'Source path is required. Pick a field from the left, or type its path.',
    );
    expect(issues[0]?.to).toBeNull();
    expect(issues[1]?.from).toBeNull();
    expect(issues[1]?.to).toBe('Target field is required. Pick a name this operation accepts.');
  });

  it('refuses two rows that read the same path or write the same field', () => {
    const issues = validateRows(
      [mapping('lead.email', 'emailAddress'), mapping('lead.email', 'lastName')],
      null,
    );

    expect(issues[0]?.from).toBe(
      'This path is already mapped by another row. Each source path can be mapped once.',
    );
    expect(issues[1]?.from).toBe(
      'This path is already mapped by another row. Each source path can be mapped once.',
    );

    const targets = validateRows(
      [mapping('lead.email', 'emailAddress'), mapping('lead.workEmail', 'emailAddress')],
      null,
    );
    expect(targets[0]?.to).toBe(
      'Another row already writes this field. The product takes one value per field.',
    );
  });

  it('compares the trimmed value, because that is what the save sends', () => {
    // `' lead.email'` and `'lead.email'` used to look like two sources here and arrived at the
    // product as one field written twice.
    const issues = validateRows(
      [mapping(' lead.email ', 'emailAddress'), mapping('lead.email', 'lastName')],
      null,
    );

    expect(issues[0]?.from).toBe(
      'This path is already mapped by another row. Each source path can be mapped once.',
    );
    expect(issues[1]?.from).toBe(
      'This path is already mapped by another row. Each source path can be mapped once.',
    );
  });

  it('reports a target the product does not accept when the schema is known', () => {
    const issues = validateRows(
      [mapping('lead.email', 'contact.emailAddress')],
      new Set(['emailAddress']),
    );

    expect(issues[0]?.to).toContain('Not a field this operation accepts.');
  });

  /**
   * A refused name is a dead end unless the nearest accepted name is named: the author is otherwise
   * comparing the typo with a list of thirty names by eye.
   */
  it('names the closest accepted field for a misspelled target', () => {
    const issues = validateRows(
      [mapping('lead.email', 'emailAdress')],
      new Set(['emailAddress', 'lastName']),
    );

    expect(issues[0]?.to).toContain('The closest accepted name is “emailAddress”.');
  });

  it('accepts any target when no schema was published', () => {
    // `null` is "the product told us nothing", which is not the author's mistake.
    expect(validateRows([mapping('lead.email', 'whatever')], null)).toEqual([null]);
  });

  it('keeps the first of two equally close names, so the advice does not flip about', () => {
    const issues = validateRows(
      [mapping('lead.email', 'emailAdres')],
      new Set(['emailAddress', 'emailAds']),
    );

    expect(issues[0]?.to).toContain('The closest accepted name is “emailAddress”.');
  });
});

describe('reviewRows hints', () => {
  const BUDGET: readonly FieldDescriptor[] = [
    { name: 'budget', label: 'Budget', type: 'number', required: false },
  ];

  it('advises the conversion when the sample carries text and the target expects a number', () => {
    const { issues, hints } = reviewRows([mapping('lead.amount', 'budget')], new Set(['budget']), {
      accepted: BUDGET,
      sourceTypes: new Map([['lead.amount', 'string']]),
    });

    expect(issues).toEqual([null]);
    // A hint is not an error: an imperfect conversion is still a row the product may accept.
    expect(hints[0]?.to).toBe(
      '“budget” expects a number, but this path sends text. Add the Number conversion under the target field.',
    );
  });

  it('stops advising once the row already carries the conversion', () => {
    const { hints } = reviewRows(
      [{ from: 'lead.amount', to: 'budget', transform: 'number' }],
      new Set(['budget']),
      { accepted: BUDGET, sourceTypes: new Map([['lead.amount', 'string']]) },
    );

    expect(hints).toEqual([null]);
  });

  it('names a conversion with the wrong output rather than the same advice again', () => {
    const { hints } = reviewRows(
      [{ from: 'lead.amount', to: 'budget', transform: 'lower' }],
      new Set(['budget']),
      { accepted: BUDGET, sourceTypes: new Map([['lead.amount', 'string']]) },
    );

    expect(hints[0]?.to).toContain('The “Lowercase” conversion produces text');
  });

  it('says nothing about types when no schema or no sample type is known', () => {
    expect(reviewRows([mapping('lead.amount', 'budget')], new Set(['budget'])).hints).toEqual([
      null,
    ]);
    expect(
      reviewRows([mapping('lead.amount', 'budget')], new Set(['budget']), { accepted: BUDGET })
        .hints,
    ).toEqual([null]);
  });

  it('does not stack a hint on a row that already cannot be saved', () => {
    const { issues, hints } = reviewRows([mapping('lead.amount', '')], new Set(['budget']), {
      accepted: BUDGET,
      sourceTypes: new Map([['lead.amount', 'string']]),
    });

    expect(issues[0]?.to).toBe('Target field is required. Pick a name this operation accepts.');
    expect(hints).toEqual([null]);
  });

  it('says nothing when the product declared no type for the target', () => {
    // `unknown` is the descriptor saying it does not know, so there is nothing to advise against.
    const OPAQUE: readonly FieldDescriptor[] = [
      { name: 'payload', label: null, type: 'unknown', required: false },
    ];
    const { hints } = reviewRows([mapping('lead.payload', 'payload')], new Set(['payload']), {
      accepted: OPAQUE,
      sourceTypes: new Map([['lead.payload', 'string']]),
    });

    expect(hints).toEqual([null]);
  });

  it('says nothing about a sampled null or a value the sample did not type', () => {
    const withNull = reviewRows([mapping('lead.amount', 'budget')], new Set(['budget']), {
      accepted: BUDGET,
      sourceTypes: new Map([['lead.amount', 'null']]),
    });
    const withUnknown = reviewRows([mapping('lead.amount', 'budget')], new Set(['budget']), {
      accepted: BUDGET,
      sourceTypes: new Map([['lead.amount', 'unknown']]),
    });

    expect(withNull.hints).toEqual([null]);
    expect(withUnknown.hints).toEqual([null]);
  });

  it('names the dead end when no conversion bridges the two types', () => {
    const { hints } = reviewRows([mapping('lead.tags', 'description')], new Set(['description']), {
      accepted: ESPO,
      sourceTypes: new Map([['lead.tags', 'array']]),
    });

    expect(hints[0]?.to).toBe(
      '“description” expects text, but this path sends a list, and no conversion bridges the two. Map a different source field.',
    );
  });
});

describe('requiredCoverage', () => {
  it('counts the product-required fields the draft writes and names the rest', () => {
    const coverage = requiredCoverage([mapping('lead.email', 'emailAddress')], ESPO);

    expect(coverage.required).toBe(2);
    expect(coverage.covered).toBe(1);
    expect(coverage.missing).toEqual(['lastName']);
  });

  it('reports nothing missing for an operation that marks no field required', () => {
    expect(requiredCoverage([], [])).toEqual({ required: 0, covered: 0, missing: [] });
  });
});

describe('bodyPreview', () => {
  it('compiles each mapping into the expression the runner sends', () => {
    const preview = bodyPreview([
      mapping('lead.email', 'emailAddress'),
      mapping('lead.consentSource', 'description'),
    ]);

    expect(JSON.parse(preview)).toEqual({
      emailAddress: '{{ $json.lead.email }}',
      description: '{{ $json.lead.consentSource }}',
    });
  });

  it('leaves an unfinished row out rather than previewing a broken expression', () => {
    expect(JSON.parse(bodyPreview([mapping('lead.email', '')]))).toEqual({});
    expect(JSON.parse(bodyPreview([mapping('', 'emailAddress')]))).toEqual({});
  });

  it('reads a bracket path the way the compiler does, not as $json.[…]', () => {
    /*
     * The sample parser emits `["first name"]` for a key that is not an identifier. Prefixing it with
     * `$json.` produced `$json.["first name"]`, which n8n rejects when it evaluates the expression —
     * so the preview has to show the form that actually runs.
     */
    const preview = JSON.parse(bodyPreview([mapping('["first name"]', 'firstName')]));

    expect(preview).toEqual({ firstName: '{{ $json["first name"] }}' });
    expect(bodyPreview([mapping('$', 'payload')]).includes('$json.')).toBe(false);
  });

  /**
   * FR-5.5 — the preview is derived from the compiler's own function, so a conversion or a missing
   * guard the author set is visible here rather than only in a failed run.
   */
  it('shows the conversion and the guard the compiler will emit', () => {
    const preview = JSON.parse(
      bodyPreview([{ from: 'lead.amount', to: 'budget', transform: 'number', required: true }]),
    );

    expect(preview.budget).toContain('Number($json.lead.amount)');
    expect(preview.budget).toContain('throw new Error');
    expect(preview.budget.startsWith('{{ ')).toBe(true);
  });
});
