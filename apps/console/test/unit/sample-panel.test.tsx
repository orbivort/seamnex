import type { ComponentProps } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SamplePanel } from '../../src/features/workflows/field-mapping/sample-panel';

/**
 * FR-5.5 — the left rail of the mapping workbench.
 *
 * Two things on this rail are load-bearing: the operation picker must say why it is empty (a bound
 * node that looks unbound is how an author loses an hour), and the field list is the only place the
 * source paths are discoverable at all. Every case below renders the component through its real
 * props — no internal state is poked — so what is asserted is what an author sees.
 */
type PanelProps = ComponentProps<typeof SamplePanel>;

const OPERATIONS: PanelProps['operations'] = [
  {
    id: 'op.read',
    label: 'Read contact',
    mode: 'read',
    description: 'Reads one contact by email.',
    callable: true,
  },
  {
    id: 'op.write',
    label: 'Write contact',
    mode: 'write',
    description: 'Upserts one contact.',
    callable: false,
  },
];

const FIELDS: PanelProps['parsed'] = [
  { path: 'lead.email', value: 'chen@example.com', type: 'string' },
  { path: 'lead.lastName', value: 'Chen', type: 'string' },
];

const IDLE_RUN: PanelProps['run'] = {
  loading: false,
  capturedAt: null,
  runId: null,
  truncated: false,
  error: null,
};

function renderPanel(overrides: Partial<PanelProps> = {}) {
  const onOperation = vi.fn();
  const onSource = vi.fn();
  const onSampleText = vi.fn();
  const onToggle = vi.fn();
  const onPickMany = vi.fn();

  const props: PanelProps = {
    entryKey: 'contacts',
    product: 'crm',
    mode: 'read',
    operation: 'op.read',
    operations: OPERATIONS,
    sourceStep: null,
    onOperation,
    operationBusy: false,
    operationsPending: false,
    source: 'paste',
    onSource,
    sampleText: '',
    onSampleText,
    parseError: null,
    parsed: FIELDS,
    published: [],
    truncated: false,
    run: IDLE_RUN,
    mapped: new Set<string>(),
    onToggle,
    onPickMany,
    canAuthor: true,
    ...overrides,
  };

  const view = render(<SamplePanel {...props} />);
  return { onOperation, onSource, onSampleText, onToggle, onPickMany, ...view };
}

/** The picker is a native `<select>`, so its accessible name is the `aria-label` the panel sets. */
function operationPicker(name: 'Read operation' | 'Write operation' = 'Read operation') {
  return screen.getByRole('combobox', { name }) as HTMLSelectElement;
}

describe('SamplePanel operation picker', () => {
  it('names the control after the mode and offers every published operation', () => {
    renderPanel();

    expect(screen.getByText('Read operation')).toBeDefined();
    const select = operationPicker('Read operation');
    expect(select.value).toBe('op.read');

    const labels = within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(labels).toEqual(['Read contact · read', 'Write contact · write · no endpoint']);
    // A description from the registry replaces the generated fallback.
    expect(screen.getByText('Reads one contact by email.')).toBeDefined();
  });

  it('switches the caption to the write wording and reports the chosen operation', () => {
    const { onOperation } = renderPanel({ mode: 'write' });

    expect(screen.getByText('Write operation')).toBeDefined();
    const select = operationPicker('Write operation');
    fireEvent.change(select, { target: { value: 'op.write' } });

    expect(onOperation).toHaveBeenCalledWith('op.write');
  });

  it('offers a placeholder when nothing is bound yet, and none once it is', () => {
    const { unmount } = renderPanel({ operation: null });
    const empty = operationPicker();
    expect(empty.value).toBe('');
    expect(within(empty).getByRole('option', { name: 'Choose an operation…' })).toBeDefined();
    unmount();

    renderPanel({ operation: 'op.read' });
    const bound = operationPicker();
    expect(within(bound).queryByRole('option', { name: 'Choose an operation…' })).toBeNull();
  });

  it('keeps naming the bound operation while the registry is still answering', () => {
    renderPanel({ operations: [], operationsPending: true });

    const select = operationPicker();
    // The value stays put: blanking it made a bound node look unbound.
    expect(select.value).toBe('op.read');
    expect(select.disabled).toBe(true);
    expect(within(select).getByRole('option', { name: 'op.read' })).toBeDefined();
    expect(screen.getByText(/Reading the operations this product publishes/)).toBeDefined();
    // Pending is not "none published": the warning must not appear yet.
    expect(screen.queryByText(/publishes no operation this step can run/)).toBeNull();
  });

  it('says the registry is loading when nothing is bound and nothing has arrived', () => {
    renderPanel({ operations: [], operationsPending: true, operation: null });

    const select = operationPicker();
    expect(within(select).getByRole('option', { name: 'Loading operations…' })).toBeDefined();
  });

  it('labels the empty option once the registry has answered with nothing', () => {
    renderPanel({ operations: [], operationsPending: false, operation: null });

    const select = operationPicker();
    expect(within(select).getByRole('option', { name: 'No operations published' })).toBeDefined();
  });

  it('warns, naming the product and entry, when the registry publishes nothing', () => {
    renderPanel({ operations: [], operationsPending: false });

    expect(
      screen.getByText(
        'crm publishes no operation this step can run. Pick another step, or ask an administrator to verify the registry entry for contacts.',
      ),
    ).toBeDefined();
    expect(screen.queryByText(/Reading the operations this product publishes/)).toBeNull();
  });

  it('falls back to "this product" when the node has no entry key', () => {
    renderPanel({ operations: [], operationsPending: false, entryKey: null });

    expect(screen.getByText(/verify the registry entry for this product\./)).toBeDefined();
  });

  it('explains that an uncallable operation cannot be run', () => {
    renderPanel({ operation: 'op.write' });

    expect(screen.getByText(/No endpoint is published for this operation/)).toBeDefined();
  });

  it('stays silent about endpoints for a callable operation', () => {
    renderPanel({ operation: 'op.read' });

    expect(screen.queryByText(/No endpoint is published for this operation/)).toBeNull();
  });

  it('disables the picker while a change is being saved', () => {
    renderPanel({ operationBusy: true });

    expect(operationPicker().disabled).toBe(true);
  });

  it('gives a viewer the operation as text, with no control to change it', () => {
    renderPanel({ canAuthor: false });

    expect(screen.queryByRole('combobox', { name: 'Read operation' })).toBeNull();
    expect(screen.getByText('op.read')).toBeDefined();
  });

  it('tells a viewer when no operation is bound at all', () => {
    renderPanel({ canAuthor: false, operation: null });

    expect(screen.getByText('No operation bound')).toBeDefined();
  });

  it('describes a read node from its registry entry, else from the mode', () => {
    const { unmount } = renderPanel({ operation: 'missing' });
    expect(screen.getByText('contacts · crm — reads from the product.')).toBeDefined();
    unmount();

    renderPanel({ operation: 'missing', mode: 'write' });
    expect(screen.getByText('contacts · crm — sends the request body built here.')).toBeDefined();
  });

  it('uses the platform as the owner when the entry key is unknown', () => {
    renderPanel({ operation: null, entryKey: null });

    expect(screen.getByText('Platform · crm — reads from the product.')).toBeDefined();
  });

  it('names the upstream step that produces the sample', () => {
    const { unmount } = renderPanel({
      sourceStep: { label: 'Find contact', entryKey: 'contacts', operation: 'op.read' },
    });
    expect(screen.getByText('Sample comes from Find contact (contacts · op.read).')).toBeDefined();
    unmount();

    renderPanel({
      sourceStep: { label: 'Find contact', entryKey: null, operation: null },
    });
    expect(
      screen.getByText('Sample comes from Find contact (platform · no operation).'),
    ).toBeDefined();
  });

  it('says the sample is the node’s own output when it has no inbound edge', () => {
    renderPanel({ sourceStep: null });

    expect(
      screen.getByText("No upstream step: the sample is this node's own output."),
    ).toBeDefined();
  });
});

describe('SamplePanel sample source', () => {
  it('starts on paste and hands typed text back to the draft', () => {
    const { onSampleText } = renderPanel();

    expect(screen.getByRole('button', { name: 'Paste' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Last run' }).getAttribute('aria-pressed')).toBe(
      'false',
    );

    const textarea = screen.getByLabelText('Sample item JSON') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '{"lastName":"Chen"}' } });
    expect(onSampleText).toHaveBeenCalledWith('{"lastName":"Chen"}');
  });

  it('shows the parse error and hides it once the sample parses', () => {
    const { unmount } = renderPanel({ parseError: 'That is not valid JSON.' });
    expect(screen.getByRole('alert').textContent).toBe('That is not valid JSON.');
    unmount();

    renderPanel({ parseError: null });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('switches to the last run when the author asks for it', () => {
    const { onSource, unmount } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Last run' }));
    expect(onSource).toHaveBeenCalledWith('run');
    unmount();

    renderPanel({ source: 'run' });
    expect(screen.getByRole('button', { name: 'Last run' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.getByRole('button', { name: 'Paste' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.queryByLabelText('Sample item JSON')).toBeNull();
  });

  it('shows a skeleton while the last run is being read', () => {
    renderPanel({
      source: 'run',
      run: { ...IDLE_RUN, loading: true },
    });

    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText(/No sample has been captured/)).toBeNull();
  });

  it('reports a run it could not read', () => {
    renderPanel({
      source: 'run',
      run: { ...IDLE_RUN, error: 'session expired' },
    });

    expect(screen.getByText(/The last run could not be read: session expired/)).toBeDefined();
  });

  it('explains an empty rail when no run has been captured yet', () => {
    renderPanel({ source: 'run' });

    expect(screen.getByText(/No sample has been captured for this node yet/)).toBeDefined();
  });

  it('prints the capture time, the run id and the redaction note', () => {
    renderPanel({
      source: 'run',
      run: {
        loading: false,
        capturedAt: '2026-01-02T03:04:56.000Z',
        runId: 'abcdef123456',
        truncated: false,
        error: null,
      },
    });

    expect(screen.getByText(/Captured 2026-01-02 03:04 UTC/)).toBeDefined();
    expect(screen.getByText(/· run abcdef12/)).toBeDefined();
    expect(screen.getByText('Redacted before storage.')).toBeDefined();
    expect(screen.queryByText(/capped at the size limit/)).toBeNull();
  });

  it('omits the run id when the capture has none, and notes the size cap', () => {
    renderPanel({
      source: 'run',
      run: {
        loading: false,
        capturedAt: '2026-01-02T03:04:56.000Z',
        runId: null,
        truncated: true,
        error: null,
      },
    });

    expect(screen.queryByText(/· run /)).toBeNull();
    expect(screen.getByText('Redacted before storage and capped at the size limit.')).toBeDefined();
  });

  it('offers the unmapped fields of the run in one press', () => {
    const { onPickMany } = renderPanel({
      source: 'run',
      mapped: new Set(['lead.email']),
      run: {
        loading: false,
        capturedAt: '2026-01-02T03:04:56.000Z',
        runId: null,
        truncated: false,
        error: null,
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Use all 1 fields from this run' }));
    expect(onPickMany).toHaveBeenCalledWith([FIELDS[1]]);
  });

  it('offers nothing to pick when every field of the run is already mapped', () => {
    renderPanel({
      source: 'run',
      mapped: new Set(FIELDS.map((field) => field.path)),
      run: {
        loading: false,
        capturedAt: '2026-01-02T03:04:56.000Z',
        runId: null,
        truncated: false,
        error: null,
      },
    });

    expect(screen.queryByRole('button', { name: /Use all/ })).toBeNull();
  });
});

describe('SamplePanel field list', () => {
  it('counts the sample fields a mapping reads, not the mapping rows', () => {
    const { unmount } = renderPanel({ mapped: new Set(['lead.email']) });
    expect(screen.getByText('1 of 2 used')).toBeDefined();
    unmount();

    renderPanel({ parsed: [], mapped: new Set(['lead.email']) });
    expect(screen.getByText('none')).toBeDefined();
    expect(screen.getByText('Fields appear here once a sample is available.')).toBeDefined();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('lists each path with its preview and type, checked when it is mapped', () => {
    renderPanel({ mapped: new Set(['lead.email']) });

    const email = screen.getByRole('checkbox', { name: /lead\.email/ }) as HTMLInputElement;
    const lastName = screen.getByRole('checkbox', { name: /lead\.lastName/ }) as HTMLInputElement;
    expect(email.checked).toBe(true);
    expect(lastName.checked).toBe(false);
    expect(screen.getByText('chen@example.com')).toBeDefined();
    expect(screen.getAllByText('string')).toHaveLength(2);
  });

  it('reports a toggle with the field and its new state', () => {
    const { onToggle } = renderPanel();

    fireEvent.click(screen.getByRole('checkbox', { name: /lead\.lastName/ }));
    expect(onToggle).toHaveBeenCalledWith(FIELDS[1], true);
  });

  it('filters on path or value, case-insensitively and ignoring surrounding spaces', () => {
    renderPanel();
    const input = screen.getByLabelText('Filter fields') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '  LASTNAME  ' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: /lead\.lastName/ })).toBeDefined();

    // The value column is searched too, not just the path.
    fireEvent.change(input, { target: { value: 'EXAMPLE.COM' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByRole('checkbox', { name: /lead\.email/ })).toBeDefined();
  });

  it('says so, quoting the filter, when nothing matches', () => {
    renderPanel();
    fireEvent.change(screen.getByLabelText('Filter fields'), { target: { value: 'nope' } });

    expect(screen.getByText(/No field matches “nope”\./)).toBeDefined();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('hides the bulk action when a single field is left to map', () => {
    renderPanel({ mapped: new Set(['lead.email']) });

    expect(screen.queryByRole('button', { name: /Add all/ })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /lead\.lastName/ })).toBeDefined();
  });

  it('offers the bulk action only when more than one field is left to map', () => {
    const { unmount } = renderPanel();
    const button = screen.getByRole('button', { name: 'Add all 2 unmapped fields' });
    fireEvent.click(button);
    unmount();

    renderPanel({ mapped: new Set(FIELDS.map((field) => field.path)) });
    expect(screen.queryByRole('button', { name: /Add all/ })).toBeNull();
  });

  it('only bulk-adds what the filter leaves visible', () => {
    const { onPickMany } = renderPanel({
      parsed: [...FIELDS, { path: 'lead.company', value: 'Acme', type: 'string' }],
    });

    fireEvent.change(screen.getByLabelText('Filter fields'), { target: { value: 'lead.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add all 3 unmapped fields' }));
    expect(onPickMany).toHaveBeenCalledWith([
      FIELDS[0],
      FIELDS[1],
      { path: 'lead.company', value: 'Acme', type: 'string' },
    ]);
  });

  it('notes that a long sample is listed only in part', () => {
    const { unmount } = renderPanel({ truncated: true });
    expect(screen.getByText(/The sample is long; only its first entries are listed/)).toBeDefined();
    unmount();

    renderPanel({ truncated: false });
    expect(screen.queryByText(/The sample is long/)).toBeNull();
  });
});

describe('SamplePanel published source fields', () => {
  const PUBLISHED: PanelProps['published'] = [
    { path: 'accountName', value: '', type: 'string' },
    { path: 'amount', value: '', type: 'number' },
  ];

  it('offers the read operation’s own fields when no sample has been read', () => {
    /*
     * The rail used to say "Fields appear here once a sample is available" on a workflow that had
     * never run — the state every workflow is in when it is drafted — so the source half of a
     * mapping began with the author typing paths from memory.
     */
    renderPanel({
      parsed: [],
      published: PUBLISHED,
      sourceStep: { label: 'Read contacts', entryKey: 'contacts', operation: 'op.read' },
    });

    expect(screen.getByRole('checkbox', { name: /accountName/ })).toBeDefined();
    expect(screen.getAllByText('published · not read yet')).toHaveLength(2);
    expect(screen.getByText(/published by the source operation \(op\.read\)/)).toBeDefined();
    expect(screen.queryByText('Fields appear here once a sample is available.')).toBeNull();
  });

  it('keeps one row per path, and the sample’s value wins over the published name', () => {
    renderPanel({
      published: [...PUBLISHED, { path: 'lead.email', value: '', type: 'string' }],
    });

    // Two sampled plus two published; `lead.email` is not listed twice.
    expect(screen.getAllByRole('checkbox')).toHaveLength(4);
    expect(screen.getByText('chen@example.com')).toBeDefined();
    expect(screen.getAllByText('published · not read yet')).toHaveLength(2);
  });

  it('reports the published name back to the draft when it is picked', () => {
    const { onToggle } = renderPanel({ parsed: [], published: PUBLISHED });

    fireEvent.click(screen.getByRole('checkbox', { name: /amount/ }));
    expect(onToggle).toHaveBeenCalledWith(PUBLISHED[1], true);
  });

  it('counts published fields as available, so the ratio stays honest', () => {
    renderPanel({ parsed: [], published: PUBLISHED, mapped: new Set(['amount']) });

    expect(screen.getByText('1 of 2 used')).toBeDefined();
  });

  it('does not present a published field as a value from the last run', () => {
    renderPanel({
      parsed: [],
      published: PUBLISHED,
      source: 'run',
      run: {
        loading: false,
        capturedAt: '2026-01-02T03:04:56.000Z',
        runId: null,
        truncated: false,
        error: null,
      },
    });

    expect(screen.queryByRole('button', { name: /Use all .* from this run/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add all 2 unmapped fields' })).toBeDefined();
  });

  it('says why the rail is empty when the source publishes nothing either', () => {
    renderPanel({
      parsed: [],
      sourceStep: { label: 'Read contacts', entryKey: 'contacts', operation: 'op.read' },
    });

    expect(
      screen.getByText(
        'No fields to list: Read contacts published no field list, and no sample has been pasted or captured.',
      ),
    ).toBeDefined();
  });

  it('says the source field list is still being read instead of claiming it is empty', () => {
    renderPanel({
      parsed: [],
      publishedPending: true,
      sourceStep: { label: 'Read contacts', entryKey: 'contacts', operation: 'op.read' },
    });

    expect(screen.getByText('Reading the fields Read contacts publishes…')).toBeDefined();
    expect(screen.queryByText(/published no field list/)).toBeNull();
  });

  it('keeps the older sentence for a platform step, which has no product to ask', () => {
    renderPanel({
      parsed: [],
      sourceStep: { label: 'Normalise lead fields', entryKey: null, operation: 'field mapping' },
    });

    expect(screen.getByText('Fields appear here once a sample is available.')).toBeDefined();
  });

  /**
   * FR-5.5 — the filter is by the instrument that selected the sample, not by a guess about the
   * sample's shape. The list is narrowed on request and the sample is never discarded: the path the
   * operation does not name may still be the right one, so the rail counts what it is hiding.
   */
  it('narrows the rail to the names the read operation declares', () => {
    renderPanel({ published: PUBLISHED });

    expect(screen.getAllByRole('checkbox')).toHaveLength(4);
    expect(screen.getByText(/2 sample paths not in the read operation/)).toBeDefined();

    const toggle = screen.getByRole('button', { name: 'Declared fields only' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);

    expect(screen.queryByRole('checkbox', { name: /lead\.email/ })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /accountName/ })).toBeDefined();
    expect(screen.getByText('0 of 2 used')).toBeDefined();
    expect(screen.getByText('2 sample paths hidden.')).toBeDefined();

    fireEvent.click(toggle);
    expect(screen.getAllByRole('checkbox')).toHaveLength(4);
  });

  it('says every sampled path is declared when the two lists agree', () => {
    renderPanel({ published: [...PUBLISHED, ...FIELDS] });

    expect(screen.getByText('Every sampled path is in the read operation’s list.')).toBeDefined();
    expect(screen.queryByText(/sample paths not in/)).toBeNull();
  });
});
