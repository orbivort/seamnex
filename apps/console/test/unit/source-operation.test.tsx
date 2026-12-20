import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@seamnex/api-client';
import type { OperationsResponse, ProblemDetail, WorkflowNode } from '@seamnex/domain';
import { SourceOperation } from '../../src/features/workflows/source-operation';

/**
 * FR-5.2 — the source step's operation picker, driven directly.
 *
 * The source step is the workflow's `trigger` node. Its inspector printed the read operation as
 * text for so long that a source bound to the wrong operation — or to none — could not be repaired
 * anywhere in the product, so the case that matters most here is the one the fixture cannot show:
 * a node bound to an operation the registry does not publish, and the list filtered to the reads.
 *
 * Only the registry query and the node mutation are replaced; the panel's own copy and filtering are
 * what these cases assert.
 */
const registry = vi.hoisted(() => ({
  data: undefined as OperationsResponse | undefined,
  isPending: false,
}));

const patch = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
  isError: false,
  error: null as unknown,
}));

vi.mock('@seamnex/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useRegistryOperations: () => registry,
    usePatchWorkflowNode: () => patch,
  };
});

function node(overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id: 'n-trigger',
    kind: 'trigger',
    label: 'Read contacts',
    product: 'Krayin CRM',
    entryKey: 'D01-02',
    operation: 'contacts.read',
    mode: 'read',
    x: 0,
    y: 0,
    summary: 'Reads the contacts the run starts from.',
    mappings: [],
    ...overrides,
  };
}

function operations(overrides: Partial<OperationsResponse> = {}): OperationsResponse {
  return {
    target: 'D01-02',
    operations: [
      {
        id: 'contacts.read',
        label: 'Read contacts',
        mode: 'read',
        description: 'Lists contacts from Krayin CRM.',
        path: '/api/v1/Contacts',
        method: 'GET',
      },
      {
        id: 'opportunities.read',
        label: 'Read opportunities',
        mode: 'read',
        description: 'Lists opportunities from Krayin CRM.',
      },
      {
        id: 'contacts.write',
        label: 'Write contacts',
        mode: 'write',
        description: 'Creates a contact.',
      },
    ],
    eventModes: [{ mode: 'webhook', label: 'Webhook' }],
    ...overrides,
  };
}

const READ_LABELS = ['Read contacts · read', 'Read opportunities · read · no endpoint'];

function renderPicker(overrides: { definition?: WorkflowNode; canAuthor?: boolean } = {}) {
  render(
    <SourceOperation
      workflowId="wf-deal-to-project"
      node={overrides.definition ?? node()}
      canAuthor={overrides.canAuthor ?? true}
    />,
  );
}

function picker(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Read operation' }) as HTMLSelectElement;
}

beforeEach(() => {
  registry.data = operations();
  registry.isPending = false;
  patch.mutate.mockReset();
  patch.isPending = false;
  patch.isError = false;
  patch.error = null;
});

describe('SourceOperation picker', () => {
  it('offers the read operations only, and names the bound one', () => {
    renderPicker();

    expect(screen.getByText('Read operation')).toBeDefined();
    expect(picker().value).toBe('contacts.read');
    expect(
      within(picker())
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(READ_LABELS);
    // The bound operation's registry description replaces the generated fallback.
    expect(screen.getByText('Lists contacts from Krayin CRM.')).toBeDefined();
  });

  it('binds the chosen operation with the label and summary that go with it', () => {
    renderPicker();

    fireEvent.change(picker(), { target: { value: 'opportunities.read' } });

    expect(patch.mutate).toHaveBeenCalledTimes(1);
    const [input] = patch.mutate.mock.calls[0] ?? [];
    expect(input).toEqual({
      nodeId: 'n-trigger',
      patch: {
        operation: 'opportunities.read',
        label: 'Read opportunities',
        summary: 'Lists opportunities from Krayin CRM.',
      },
    });
  });

  it('files nothing when the operation chosen is the one already bound', () => {
    renderPicker();

    fireEvent.change(picker(), { target: { value: 'contacts.read' } });

    expect(patch.mutate).not.toHaveBeenCalled();
  });

  it('tells the author that a change needs a new validation', () => {
    patch.mutate.mockImplementation((_input: unknown, options: { onSuccess?: () => void }) =>
      options.onSuccess?.(),
    );

    renderPicker();
    fireEvent.change(picker(), { target: { value: 'opportunities.read' } });

    expect(
      screen.getByText(
        'Source operation set to Read opportunities. The definition needs validating again.',
      ),
    ).toBeDefined();
    expect(screen.getByText(/files a new version and clears the validation/)).toBeDefined();
  });

  it('offers a placeholder when the source has no operation yet', () => {
    renderPicker({ definition: node({ operation: null }) });

    expect(picker().value).toBe('');
    expect(within(picker()).getByRole('option', { name: 'Choose an operation…' })).toBeDefined();
  });

  it('keeps the bound operation visible while the registry is still answering', () => {
    registry.data = undefined;
    registry.isPending = true;
    renderPicker();

    expect(picker().value).toBe('contacts.read');
    expect(picker().disabled).toBe(true);
    expect(within(picker()).getByRole('option', { name: 'contacts.read' })).toBeDefined();
    expect(screen.getByText(/Reading the operations this product publishes/)).toBeDefined();
    expect(screen.queryByText(/publishes no operation this step can run/)).toBeNull();
  });

  it('names the loading state when nothing is bound and nothing has arrived', () => {
    registry.data = undefined;
    registry.isPending = true;
    renderPicker({ definition: node({ operation: null }) });

    expect(within(picker()).getByRole('option', { name: 'Loading operations…' })).toBeDefined();
  });

  it('warns, naming the product and entry, when the registry publishes no read operation', () => {
    registry.data = operations({ operations: [] });
    renderPicker();

    // The bound operation stays on screen: "the list is empty" is the paragraph, not the value.
    expect(picker().value).toBe('contacts.read');
    expect(
      screen.getByText(
        'Krayin CRM publishes no operation this step can run. Pick another step, or ask an administrator to verify the registry entry for D01-02.',
      ),
    ).toBeDefined();
  });

  it('labels the empty option once the registry has answered with nothing', () => {
    registry.data = operations({ operations: [] });
    renderPicker({ definition: node({ operation: null }) });

    expect(within(picker()).getByRole('option', { name: 'No operations published' })).toBeDefined();
  });

  it('falls back to "this product" when the node has no entry key', () => {
    registry.data = operations({ operations: [] });
    renderPicker({ definition: node({ entryKey: null }) });

    expect(screen.getByText(/verify the registry entry for this product\./)).toBeDefined();
  });

  it('warns that an operation with no endpoint cannot be run', () => {
    renderPicker({ definition: node({ operation: 'opportunities.read' }) });

    expect(screen.getByText(/No endpoint is published for this operation/)).toBeDefined();
  });

  it('stays silent about endpoints for a callable operation', () => {
    renderPicker();

    expect(screen.queryByText(/No endpoint is published for this operation/)).toBeNull();
  });

  it('closes the picker while a change is being saved', () => {
    patch.isPending = true;
    renderPicker();

    expect(picker().disabled).toBe(true);
    expect(screen.getByText('Saving…')).toBeDefined();
  });

  it('renders the refusal when the source cannot be rebound', () => {
    patch.isError = true;
    patch.error = new ApiError({
      type: 'https://platform.seamnex.local/problems/version-conflict',
      title: 'The definition changed while you were editing',
      status: 409,
      detail: 'Version 3 was replaced by version 4.',
      code: 'VERSION_CONFLICT',
      fieldErrors: [],
      remediation: 'Reload the workspace and reapply the operation.',
    } satisfies ProblemDetail);

    renderPicker();

    expect(screen.getByText('The definition changed while you were editing')).toBeDefined();
  });

  it('gives a viewer the operation as text, with no control to change it', () => {
    renderPicker({ canAuthor: false });

    expect(screen.queryByRole('combobox', { name: 'Read operation' })).toBeNull();
    expect(screen.getByText('contacts.read')).toBeDefined();
    expect(screen.queryByText(/files a new version and clears the validation/)).toBeNull();
  });

  it('tells a viewer when no operation is bound at all', () => {
    renderPicker({ canAuthor: false, definition: node({ operation: null }) });

    expect(screen.getByText('No operation bound')).toBeDefined();
  });

  it('captions a write step with the write wording', () => {
    renderPicker({ definition: node({ mode: 'write', operation: 'contacts.write' }) });

    expect(screen.getByRole('combobox', { name: 'Write operation' })).toBeDefined();
  });
});
