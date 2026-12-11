import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FieldDescriptor, NodeFields } from '@seamnex/domain';
import { TargetCoverage } from '../../src/features/workflows/field-mapping/target-coverage';

/**
 * FR-5.5 / ADR-BE-45 — what the target pane says about its field list.
 *
 * The live failure this file pins down: `projects.write` has no product schema, so discovery
 * answered `unsupported` and the pane said "manual entry" while the registry already held the only
 * names the broker will accept. An author who followed that badge typed a name outside the grant and
 * had the write refused after a run.
 */
const DECLARED: readonly FieldDescriptor[] = [
  { name: 'name', label: null, type: 'string', required: true },
  { name: 'identifier', label: null, type: 'string', required: true },
  { name: 'description', label: null, type: 'string', required: false },
];

function schema(status: NodeFields['status'], overrides: Partial<NodeFields> = {}): NodeFields {
  return {
    nodeId: 'n-project',
    entryKey: 'D09-01',
    operation: 'projects.write',
    status,
    fields: [],
    fetchedAt: '2026-01-01T00:00:00.000Z',
    detail: null,
    ...overrides,
  };
}

function renderPanel(overrides: Partial<Parameters<typeof TargetCoverage>[0]> = {}): void {
  render(
    <TargetCoverage
      fields={schema('unsupported')}
      declared={DECLARED}
      fieldsError={null}
      loading={false}
      refreshing={false}
      onRefresh={vi.fn()}
      required={2}
      covered={1}
      missing={['identifier']}
      preview={'{\n  "name": "Kickoff"\n}'}
      mapped={1}
      {...overrides}
    />,
  );
}

describe('TargetCoverage from the product schema', () => {
  it('names the schema read and lists the accepted fields', () => {
    renderPanel({
      fields: schema('available', {
        fields: [
          { name: 'subject', label: 'Subject', type: 'string', required: true },
          { name: 'amount', label: null, type: 'number', required: false },
        ],
      }),
      declared: [],
    });

    expect(screen.getByText('schema read')).toBeDefined();
    expect(
      screen.getByText('1 of 2 required fields mapped — still missing: identifier.'),
    ).toBeDefined();
    expect(screen.queryByText(/declared write grant/)).toBeNull();

    const list = screen.getByText('2 accepted fields').closest('details');
    if (list === null) throw new Error('the accepted field list is missing');
    expect(within(list).getByText('subject')).toBeDefined();
    expect(within(list).getByText('required')).toBeDefined();
    expect(within(list).getByText('amount')).toBeDefined();
  });
});

describe('TargetCoverage from the declared write grant', () => {
  it('says the names come from the grant instead of asking for manual entry', () => {
    renderPanel();

    expect(screen.getByText('declared by write grant')).toBeDefined();
    expect(screen.queryByText('manual entry')).toBeNull();
    expect(screen.getByText(/these names come from its declared write grant/)).toBeDefined();
    expect(screen.queryByText(/This OpenProject operation is not a work package/)).toBeNull();
  });

  it('lists every declared field with its type and required mark', () => {
    renderPanel();

    const list = screen.getByText('3 accepted fields').closest('details');
    if (list === null) throw new Error('the accepted field list is missing');
    expect(within(list).getAllByText('required')).toHaveLength(2);
    expect(within(list).getByText('description')).toBeDefined();
    expect(within(list).getAllByText('string')).toHaveLength(3);
  });

  it('still reports the required fields the draft has not covered', () => {
    renderPanel();

    expect(
      screen.getByText('1 of 2 required fields mapped — still missing: identifier.'),
    ).toBeDefined();
  });

  it('prefers the product schema when discovery does have one', () => {
    renderPanel({
      fields: schema('available', {
        fields: [{ name: 'subject', label: null, type: 'string', required: true }],
      }),
    });

    expect(screen.getByText('schema read')).toBeDefined();
    expect(screen.queryByText(/declared write grant/)).toBeNull();
  });
});

describe('TargetCoverage without any field list', () => {
  it('keeps manual entry, and says why', () => {
    renderPanel({
      fields: schema('unsupported', {
        detail: 'This OpenProject operation is not a work package.',
      }),
      declared: [],
    });

    expect(screen.getByText('manual entry')).toBeDefined();
    expect(screen.getByText('This OpenProject operation is not a work package.')).toBeDefined();
  });

  it('claims no work while the answer is still being read', () => {
    renderPanel({ fields: undefined, declared: [], loading: true });

    expect(screen.getByText('reading schema…')).toBeDefined();
    expect(screen.queryByText('manual entry')).toBeNull();
  });

  it('surfaces the refusal of the request itself', () => {
    renderPanel({
      fields: undefined,
      declared: [],
      fieldsError: 'the field schema could not be read',
    });

    expect(screen.getByText('manual entry')).toBeDefined();
    expect(screen.getByText('the field schema could not be read')).toBeDefined();
  });

  it('says the target is unbound rather than blaming the product', () => {
    renderPanel({ fields: undefined, declared: [] });

    expect(
      screen.getByText('Bind an operation to this node before its fields can be read.'),
    ).toBeDefined();
  });

  it('always shows the request body that will be sent', () => {
    renderPanel();

    expect(screen.getByText(/"name": "Kickoff"/)).toBeDefined();

    renderPanel({ mapped: 0, preview: '' });
    expect(screen.getByText('{}')).toBeDefined();
  });
});
