import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformRole, RegistryEntry, Workflow, WorkflowNode } from '@seamnex/domain';
import { WorkflowCanvas } from '../../src/features/workflows/WorkflowCanvas';

/**
 * FR-5.2/FR-5.6 — the canvas, driven directly.
 *
 * The page-level suites reach this component through the mock platform, where every definition is a
 * chain and the registry always answers: the sentence is read in one shape, the palette always has
 * entries, and the plane never has anything to pan. This file supplies the definitions those suites
 * cannot produce — an empty draft, a cycle, a converging branch, two roots, an orphan step, a search
 * with no answer, a registry still loading — and the keyboard path the canvas owns.
 *
 * `useRegistry` and `useSession` are the only replacements; `can` stays real, so the reviewer cases
 * exercise the same capability matrix the app consults. `MappingWorkbench` is doubled because it
 * needs a query client to open a drawer, and what this component owes it is the node and the two
 * `onOpenChange` outcomes — the drawer itself has its own suite.
 */
const registry = vi.hoisted(() => ({
  data: undefined as RegistryEntry[] | undefined,
  isPending: false,
}));

vi.mock('@seamnex/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, useRegistry: () => registry };
});

const session = vi.hoisted(() => ({ role: 'R1' as PlatformRole }));

vi.mock('../../src/session', () => ({ useSession: () => ({ session }) }));

vi.mock('../../src/features/workflows/field-mapping/mapping-workbench', () => ({
  MappingWorkbench: (props: {
    node: WorkflowNode;
    open: boolean;
    onOpenChange: (next: boolean) => void;
  }) => (
    <div role="dialog" aria-label={`Mapping workbench for ${props.node.label}`}>
      <p>{props.open ? 'workbench open' : 'workbench closed'}</p>
      <button type="button" onClick={() => props.onOpenChange(true)}>
        Keep workbench open
      </button>
      <button type="button" onClick={() => props.onOpenChange(false)}>
        Close workbench
      </button>
    </div>
  ),
}));

/*
 * The source operation picker reads the registry, so it needs a query client too. Doubling it keeps
 * this suite about the canvas: what the canvas owes it is the node and the authored role, and the
 * picker's own behaviour has its own coverage.
 */
vi.mock('../../src/features/workflows/source-operation', () => ({
  SourceOperation: (props: { node: WorkflowNode; canAuthor: boolean }) => (
    <p>{`source picker: ${props.node.operation ?? 'none'} · ${props.canAuthor ? 'editable' : 'read-only'}`}</p>
  ),
}));

function must<T>(value: T | null | undefined, what: string): T {
  if (value == null) throw new Error(`Expected ${what}, but nothing matched`);
  return value;
}

function node(overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id: 'n-project',
    kind: 'action',
    label: 'Create work package',
    product: 'OpenProject',
    entryKey: 'D09-01',
    operation: 'work_packages.write',
    mode: 'write',
    x: 0,
    y: 0,
    summary: 'Creates the delivery epic in the Services project.',
    mappings: [],
    ...overrides,
  };
}

function triggerNode(overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return node({
    id: 'n-trigger',
    kind: 'trigger',
    label: 'Deal won',
    product: 'Krayin CRM',
    entryKey: 'D01-02',
    operation: 'opportunity.won',
    mode: 'read',
    summary: 'Webhook from D01-02 with the opportunity payload.',
    ...overrides,
  });
}

function workflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf-canvas',
    name: 'Canvas fixture',
    description: null,
    owner: { id: 'usr-revenue', name: 'Revenue Operations Owner' },
    state: 'draft',
    version: 1,
    irHash: 'sha256:1f8c4a90d2e7b653a0c81f4d92e36b70c5a1d8e4f92b037c6d51e8a04b7c3f26',
    trigger: {
      type: 'webhook',
      label: 'D01-02 Krayin CRM — opportunity.won',
      config: 'token seamnex_trg_7c1a… / HMAC-SHA256',
      timezone: null,
    },
    writeTargets: [],
    nodes: [],
    edges: [],
    credentialScopes: [],
    validation: { valid: true, checkedAt: null, issues: [] },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastRunAt: null,
    lastRunState: null,
    enabled: false,
    ...overrides,
  };
}

function registryEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    instanceId: 'inst-projects',
    entryKey: 'D09-01',
    product: 'OpenProject',
    slug: 'openproject',
    route: 'projects',
    version: '15.0.0',
    apiBaseUrl: 'https://projects.example/api/v3',
    authMethod: 'native',
    guaranteeClass: 'native',
    operations: [
      {
        id: 'work_packages.write',
        label: 'Writes a work package',
        mode: 'write',
        description: 'Creates the delivery epic.',
      },
      {
        id: 'time_entries.read',
        label: 'Lists time entries',
        mode: 'read',
        description: 'Reads the time ledger.',
      },
    ],
    eventModes: [{ mode: 'webhook', label: 'Webhook' }],
    credentialGranularity: 'scoped',
    sloSupported: true,
    writeEligible: true,
    workflowEligible: true,
    owner: 'Delivery',
    verifiedAt: '2026-01-01T00:00:00.000Z',
    nextReviewAt: '2026-07-01T00:00:00.000Z',
    stale: false,
    verifiedFacts: [],
    ...overrides,
  };
}

/** A trigger and one write step: the shape the create flow drafts, and the shortest run order. */
function chain(): Workflow {
  return workflow({
    nodes: [triggerNode(), node({ x: 240 })],
    edges: [{ id: 'e1', source: 'n-trigger', target: 'n-project', mappings: [] }],
  });
}

function renderCanvas(
  options: {
    definition?: Workflow;
    selectedId?: string | null;
    onSelect?: (id: string) => void;
  } = {},
) {
  return render(
    <WorkflowCanvas
      workflow={options.definition ?? chain()}
      selectedId={options.selectedId ?? null}
      onSelect={options.onSelect ?? (() => {})}
    />,
  );
}

beforeEach(() => {
  session.role = 'R1';
  registry.isPending = false;
  registry.data = [registryEntry()];
});

describe('canvas frame', () => {
  it('describes a draft with no steps and nothing to draw', () => {
    const { container } = renderCanvas({ definition: workflow() });

    // "0 nodes · 0 connections", not a bare canvas with a legend under it.
    expect(screen.getByText('0 nodes · 0 connections')).toBeDefined();
    // No clause: the sentence is the trigger alone, with no dangling "then".
    expect(screen.getByText('Starts when a webhook arrives.')).toBeDefined();
    expect(screen.queryAllByRole('button', { pressed: false })).toHaveLength(0);
    expect(container.querySelectorAll('path[marker-end]')).toHaveLength(0);
  });

  it('counts one node without a plural', () => {
    renderCanvas({ definition: workflow({ nodes: [triggerNode()] }) });

    expect(screen.getByText('1 node · 0 connections')).toBeDefined();
    expect(
      screen.getByText('Starts when a webhook arrives, then reads from Krayin CRM.'),
    ).toBeDefined();
  });

  it('names the trigger once when the label restates its type', () => {
    renderCanvas({
      definition: workflow({
        trigger: {
          type: 'manual',
          label: 'Manual',
          config: 'button in the console',
          timezone: null,
        },
        nodes: [triggerNode()],
      }),
    });

    expect(screen.getByText('Trigger: Manual')).toBeDefined();
  });

  it('names the type and the label when they say different things', () => {
    renderCanvas({ definition: workflow({ nodes: [triggerNode()] }) });

    expect(
      screen.getByText('Trigger: Webhook — D01-02 Krayin CRM — opportunity.won'),
    ).toBeDefined();
  });

  it('falls back to the raw trigger type and a plain verb for a type it does not know', () => {
    // The contract enumerates the types, so this is a forward-compatibility guard: a document from
    // a later contract must still read as a sentence, not as "Trigger: undefined".
    renderCanvas({
      definition: workflow({
        trigger: {
          type: 'cron' as Workflow['trigger']['type'],
          label: 'Nightly at 02:00',
          config: 'cron 0 2 * * *',
          timezone: 'UTC',
        },
        nodes: [triggerNode()],
      }),
    });

    expect(screen.getByText('Trigger: cron — Nightly at 02:00')).toBeDefined();
    expect(screen.getByText('Runs, then reads from Krayin CRM.')).toBeDefined();
  });
});

describe('run-order sentence', () => {
  it('states a chain in run order and describes each step position', () => {
    renderCanvas();

    expect(screen.getByText('2 nodes · 1 connection')).toBeDefined();
    expect(
      screen.getByText(
        'Starts when a webhook arrives, then reads from Krayin CRM and writes to OpenProject.',
      ),
    ).toBeDefined();

    const project = screen.getByRole('button', { name: /Create work package/ });
    const describedBy = project.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    // The position is a description, not part of the name: the button is not searchable by it.
    expect(
      must(document.getElementById(must(describedBy, 'the position id')), 'the position span')
        .textContent,
    ).toBe('Step 2 of 2, after “Deal won”.');
    expect(screen.getByText('Step 1 of 2, the first step.')).toBeDefined();
  });

  it('says "writes to X" once when two steps write to the same product', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          triggerNode(),
          node({ id: 'n-a', label: 'Create work package', x: 240 }),
          node({ id: 'n-b', label: 'Add the time entry', x: 480, operation: 'time_entries.write' }),
        ],
        edges: [
          { id: 'e1', source: 'n-trigger', target: 'n-a', mappings: [] },
          { id: 'e2', source: 'n-a', target: 'n-b', mappings: [] },
        ],
      }),
    });

    expect(
      screen.getByText(
        'Starts when a webhook arrives, then reads from Krayin CRM and writes to OpenProject.',
      ),
    ).toBeDefined();
  });

  it('reads a converging branch depth-first, so no step is reported twice', () => {
    // `n-merge` has two inbound edges: the walk must not append it a second time.
    renderCanvas({
      definition: workflow({
        nodes: [
          triggerNode(),
          node({ id: 'n-a', label: 'Create work package', x: 240 }),
          node({
            id: 'n-b',
            kind: 'condition',
            label: 'Budget above €10k',
            x: 240,
            y: 120,
            entryKey: null,
            operation: 'budget > 10000',
          }),
          node({
            id: 'n-c',
            label: 'Add the time entry',
            x: 480,
            operation: 'time_entries.read',
            mode: 'read',
          }),
        ],
        edges: [
          { id: 'e1', source: 'n-trigger', target: 'n-a', mappings: [] },
          { id: 'e2', source: 'n-trigger', target: 'n-b', mappings: [] },
          { id: 'e3', source: 'n-a', target: 'n-c', mappings: [] },
          { id: 'e4', source: 'n-b', target: 'n-c', mappings: [] },
        ],
      }),
    });

    expect(screen.getByText('4 nodes · 4 connections')).toBeDefined();
    expect(
      screen.getByText(
        'Starts when a webhook arrives, then reads from Krayin CRM, writes to OpenProject, reads from OpenProject and checks “Budget above €10k”.',
      ),
    ).toBeDefined();
    // Depth-first from the trigger: the merge is reached once, before the second branch.
    expect(screen.getByText('Step 3 of 4, after “Create work package”.')).toBeDefined();
  });

  it('orders the roots by trigger first, then by column', () => {
    // Two roots means the comparator decides the sentence; the trigger is the entry point even when
    // it is not the leftmost card, and two plain steps are read left to right.
    const trigger = triggerNode({ x: 40 });
    const action = node({ x: 0 });
    const manual = {
      type: 'manual' as const,
      label: 'Manual',
      config: 'button in the console',
      timezone: null,
    };

    const { container, rerender } = render(
      <WorkflowCanvas
        workflow={workflow({ trigger: manual, nodes: [trigger, action] })}
        selectedId={null}
        onSelect={() => {}}
      />,
    );
    expect(
      within(container).getByText(
        'Runs on demand, then reads from Krayin CRM and writes to OpenProject.',
      ),
    ).toBeDefined();

    // The same two nodes in the other array order: the sort, not the array, fixes the run order.
    rerender(
      <WorkflowCanvas
        workflow={workflow({ trigger: manual, nodes: [action, trigger] })}
        selectedId={null}
        onSelect={() => {}}
      />,
    );
    expect(within(container).getByText('Step 1 of 2, the first step.')).toBeDefined();
    expect(within(container).getByText('Step 2 of 2, after “Deal won”.')).toBeDefined();
  });

  it('orders two plain roots by column, so the sentence follows the drawing', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          node({
            id: 'n-later',
            label: 'Add the time entry',
            x: 200,
            operation: 'time_entries.read',
            mode: 'read',
          }),
          node({ id: 'n-first', label: 'Create work package', x: 0 }),
        ],
      }),
    });

    expect(
      screen.getByText(
        'Starts when a webhook arrives, then writes to OpenProject and reads from OpenProject.',
      ),
    ).toBeDefined();
    expect(screen.getByText('Step 1 of 2, the first step.')).toBeDefined();
  });

  it('names an approval and a built-in step in the sentence', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          triggerNode(),
          node({
            id: 'n-approval',
            kind: 'approval',
            label: 'Delivery approval',
            product: 'Platform',
            entryKey: null,
            operation: 'human-in-the-loop',
            mode: 'read',
            x: 240,
          }),
          node({
            id: 'n-builtin',
            kind: 'action',
            label: 'Post to #delivery',
            product: 'Platform',
            entryKey: null,
            operation: null,
            mode: 'read',
            x: 480,
          }),
        ],
        edges: [
          { id: 'e1', source: 'n-trigger', target: 'n-approval', mappings: [] },
          { id: 'e2', source: 'n-approval', target: 'n-builtin', mappings: [] },
        ],
      }),
    });

    expect(
      screen.getByText(
        'Starts when a webhook arrives, then reads from Krayin CRM, waits for “Delivery approval” and runs a built-in step.',
      ),
    ).toBeDefined();
  });

  it('counts the steps a cycle leaves unreachable, in the plural', () => {
    // Nothing points at a trigger inside a cycle, so its nodes never enter the walk.
    renderCanvas({
      definition: workflow({
        trigger: {
          type: 'manual',
          label: 'Manual',
          config: 'button in the console',
          timezone: null,
        },
        nodes: [
          triggerNode(),
          node({ id: 'n-a', x: 240 }),
          node({
            id: 'n-c1',
            kind: 'condition',
            label: 'Wait for the batch',
            x: 480,
            entryKey: null,
            operation: 'batch.complete',
          }),
          node({
            id: 'n-c2',
            kind: 'action',
            label: 'Retry the batch',
            x: 720,
            entryKey: null,
            operation: null,
          }),
        ],
        edges: [
          { id: 'e1', source: 'n-trigger', target: 'n-a', mappings: [] },
          { id: 'e2', source: 'n-c1', target: 'n-c2', mappings: [] },
          { id: 'e3', source: 'n-c2', target: 'n-c1', mappings: [] },
        ],
      }),
    });

    expect(screen.getByText('4 nodes · 3 connections')).toBeDefined();
    expect(
      screen.getByText(
        'Runs on demand, then reads from Krayin CRM and writes to OpenProject. 2 more steps are not connected to this path, so they do not run.',
      ),
    ).toBeDefined();

    // An unpositioned card gets no step sentence at all — the sr-only span is not rendered.
    const orphan = screen.getByRole('button', { name: /Wait for the batch/ });
    expect(orphan.getAttribute('aria-describedby')).toBeNull();
  });

  it('names a single unreachable step with a singular sentence', () => {
    renderCanvas({
      definition: workflow({
        trigger: {
          type: 'manual',
          label: 'Manual',
          config: 'button in the console',
          timezone: null,
        },
        nodes: [
          triggerNode(),
          node({ id: 'n-a', x: 240 }),
          node({
            id: 'n-loop',
            kind: 'action',
            label: 'Retry itself',
            x: 480,
            entryKey: null,
            operation: null,
          }),
        ],
        edges: [
          { id: 'e1', source: 'n-trigger', target: 'n-a', mappings: [] },
          { id: 'e2', source: 'n-loop', target: 'n-loop', mappings: [] },
        ],
      }),
    });

    expect(screen.getByText('3 nodes · 2 connections')).toBeDefined();
    expect(
      screen.getByText(
        'Runs on demand, then reads from Krayin CRM and writes to OpenProject. 1 more step is not connected to this path, so it does not run.',
      ),
    ).toBeDefined();
  });

  it('stops the walk at an edge whose target is not a node', () => {
    // A stale edge is a data defect: the reachable steps are still described, and no connector is
    // drawn for the pair that cannot be resolved.
    const { container } = renderCanvas({
      definition: workflow({
        trigger: {
          type: 'manual',
          label: 'Manual',
          config: 'button in the console',
          timezone: null,
        },
        nodes: [triggerNode()],
        edges: [{ id: 'e-ghost', source: 'n-trigger', target: 'n-deleted', mappings: [] }],
      }),
    });

    expect(screen.getByText('1 node · 1 connection')).toBeDefined();
    expect(screen.getByText('Runs on demand, then reads from Krayin CRM.')).toBeDefined();
    expect(container.querySelectorAll('path[marker-end]')).toHaveLength(0);
  });
});

describe('operation palette', () => {
  it('says the registry has discovered nothing, rather than that a search failed', () => {
    registry.data = [];
    renderCanvas();

    expect(screen.getByText('The registry has discovered no operations yet.')).toBeDefined();
    expect(screen.queryByText(/No operation matches/)).toBeNull();
  });

  it('says which query found nothing', () => {
    renderCanvas();

    fireEvent.change(screen.getByLabelText('Search operations'), { target: { value: 'zebra' } });

    expect(screen.getByText('No operation matches “zebra”.')).toBeDefined();
    expect(screen.queryByText('Writes a work package')).toBeNull();
  });

  it('keeps every operation of a product the query named, and filters the rest by operation', () => {
    registry.data = [
      registryEntry(),
      registryEntry({
        instanceId: 'inst-krayin',
        entryKey: 'D01-02',
        product: 'Krayin CRM',
        slug: 'espocrm',
        route: 'crm',
        operations: [
          {
            id: 'contacts.write',
            label: 'Creates a contact',
            mode: 'write',
            description: 'Writes the matching contact.',
          },
        ],
      }),
    ];
    renderCanvas();

    const search = screen.getByLabelText('Search operations');
    fireEvent.change(search, { target: { value: 'openproject' } });

    // A product match keeps the product's whole inventory: that is the question "can we reach X".
    expect(screen.getByText('Writes a work package')).toBeDefined();
    expect(screen.getByText('Lists time entries')).toBeDefined();
    expect(screen.queryByText('Creates a contact')).toBeNull();

    // An operation match narrows to the operations that matched, by id as well as by label.
    fireEvent.change(search, { target: { value: 'time_entries' } });
    expect(screen.getByText('Lists time entries')).toBeDefined();
    expect(screen.queryByText('Writes a work package')).toBeNull();
  });

  it('holds the palette open with a skeleton while the registry is still loading', () => {
    registry.isPending = true;
    registry.data = undefined;

    const { container } = renderCanvas();

    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    // A pending read is not an empty one: neither message may be shown yet.
    expect(screen.queryByText('The registry has discovered no operations yet.')).toBeNull();
    expect(screen.queryByText(/No operation matches/)).toBeNull();
  });
});

describe('node cards', () => {
  it('says only the product when the operation label repeats the step', () => {
    // The label seeded from the operation and the operation's own name are one fact: printing both
    // said the same thing twice. The product answers "which system does this reach".
    renderCanvas({
      definition: workflow({ nodes: [node({ id: 'n-same', label: 'Writes a work package' })] }),
    });

    const card = screen.getByRole('button', { name: /Writes a work package/ });
    expect(within(card).getByText('OpenProject')).toBeDefined();
    expect(within(card).queryByText(/OpenProject · /)).toBeNull();
  });

  it('names the product and the operation when the step is labelled differently', () => {
    renderCanvas({ definition: workflow({ nodes: [node()] }) });

    expect(
      within(screen.getByRole('button', { name: /Create work package/ })).getByText(
        'OpenProject · Writes a work package',
      ),
    ).toBeDefined();
  });

  it('falls back to the product when the registry does not list the operation', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          node({
            id: 'n-missing',
            label: 'Archive the deal',
            entryKey: 'D42-42',
            operation: 'deals.archive',
          }),
        ],
      }),
    });

    expect(
      within(screen.getByRole('button', { name: /Archive the deal/ })).getByText('OpenProject'),
    ).toBeDefined();
  });

  it('names a platform step as built in, and names the mapping kind', () => {
    // A platform step comes from no product and calls no operation; FR-5.6 still requires its kind.
    renderCanvas({
      definition: workflow({
        nodes: [
          node({
            id: 'n-builtin',
            kind: 'mapping',
            label: 'Map the payload',
            product: 'Platform',
            entryKey: null,
            operation: null,
          }),
        ],
      }),
    });

    const card = screen.getByRole('button', { name: /Map the payload/ });
    expect(within(card).getByText('Built-in step')).toBeDefined();
    expect(within(card).getByText('Mapping')).toBeDefined();
    expect(within(card).queryByText(/Platform · /)).toBeNull();
  });

  it('counts the issues of a node and ignores an issue that names no node', () => {
    renderCanvas({
      definition: workflow({
        nodes: [triggerNode(), node()],
        edges: [{ id: 'e1', source: 'n-trigger', target: 'n-project', mappings: [] }],
        validation: {
          valid: false,
          checkedAt: '2026-01-02T00:00:00.000Z',
          issues: [
            {
              id: 'vi-1',
              nodeId: 'n-project',
              severity: 'error',
              code: 'MAPPING_REQUIRED',
              message: 'Required field `budget` is unbound.',
              remediation: 'Map opportunity.amount onto budget.',
            },
            {
              id: 'vi-2',
              nodeId: 'n-project',
              severity: 'warning',
              code: 'OWNER_ACK',
              message: 'A write workflow needs an owner acknowledgement.',
              remediation: 'Confirm the owner on the workspace header.',
            },
            {
              id: 'vi-3',
              nodeId: null,
              severity: 'error',
              code: 'TRIGGER_UNREACHABLE',
              message: 'The trigger endpoint is not published.',
              remediation: 'Activate the definition.',
            },
          ],
        },
      }),
    });

    const card = screen.getByRole('button', { name: /Create work package/ });
    expect(within(card).getByText('2')).toBeDefined();
    expect(within(screen.getByRole('button', { name: /Deal won/ })).queryByText('2')).toBeNull();
  });

  it('hands the clicked node to the page and marks the selected one', () => {
    const onSelect = vi.fn();
    renderCanvas({ selectedId: 'n-project', onSelect });

    const card = screen.getByRole('button', { name: /Create work package/ });
    expect(card.getAttribute('aria-pressed')).toBe('true');
    expect(card.getAttribute('title')).toBe('D09-01 · work_packages.write');

    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledWith('n-project');
  });
});

describe('workflow settings', () => {
  it('lists the scopes still active and says when none has been issued', () => {
    const { unmount } = renderCanvas({
      definition: workflow({
        writeTargets: [
          { entryKey: 'D09-01', product: 'OpenProject', mode: 'write' },
          { entryKey: 'D06-01', product: 'ERPNext', mode: 'write' },
        ],
        credentialScopes: [
          {
            id: 'cs-1',
            instanceId: 'inst-projects',
            product: 'OpenProject',
            operations: ['work_packages.write'],
            mode: 'write',
            issuedAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-04-01T00:00:00.000Z',
            revokedAt: null,
            brokered: true,
          },
          {
            id: 'cs-2',
            instanceId: 'inst-erp',
            product: 'ERPNext',
            operations: ['items.write'],
            mode: 'write',
            issuedAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-04-01T00:00:00.000Z',
            revokedAt: '2026-01-05T00:00:00.000Z',
            brokered: true,
          },
        ],
      }),
    });

    expect(screen.getByText('Workflow settings')).toBeDefined();
    expect(screen.getByText('D09-01 OpenProject, D06-01 ERPNext')).toBeDefined();
    // A revoked scope is history, not an active grant: "2 active" would overstate the authority.
    expect(screen.getByText('1 active')).toBeDefined();
    expect(screen.getByText(/work_packages.write · write · expires 2026-04-01/)).toBeDefined();

    unmount();

    renderCanvas({ definition: workflow() });
    expect(screen.getByText('None yet — issued on activation')).toBeDefined();
    expect(screen.getByText(/No credential has been issued for this definition/)).toBeDefined();
  });

  it('shows the role what it may do with the mapping', () => {
    session.role = 'R2';
    renderCanvas({ definition: workflow({ nodes: [node()] }), selectedId: 'n-project' });

    expect(screen.getByText(/mappings read-only/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'View mapping' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Map fields' })).toBeNull();
    expect(screen.getByText('Read-only: editing needs the workflow author.')).toBeDefined();

    session.role = 'R1';
  });

  it('offers the author the mapping editor and says so in the footer', () => {
    renderCanvas({ definition: workflow({ nodes: [node()] }), selectedId: 'n-project' });

    expect(screen.getByText(/mappings editable/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Map fields' })).toBeDefined();
    expect(screen.queryByText(/Read-only: editing needs/)).toBeNull();
  });
});

describe('inspector', () => {
  it('describes a platform step with no product and no operation', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          node({
            id: 'n-condition',
            kind: 'condition',
            label: 'Deal value ≥ €25,000',
            product: 'Platform',
            entryKey: null,
            operation: null,
            mode: 'read',
            summary: 'Routes large deals through delivery approval.',
          }),
        ],
      }),
      selectedId: 'n-condition',
    });

    expect(screen.getByText('Built-in · Platform')).toBeDefined();
    expect(screen.getByText('—')).toBeDefined();
    // The kind and the mode appear on the card and in the inspector; both copies are the point.
    expect(screen.getAllByText('Condition').length).toBeGreaterThan(0);
    expect(screen.getByText('Read')).toBeDefined();
    expect(screen.getByText(/No field mapping yet/)).toBeDefined();
    expect(screen.getByText('0 mapped')).toBeDefined();
  });

  it('offers the source step a read-operation picker, and still no mapping of its own', () => {
    renderCanvas({ selectedId: 'n-trigger' });

    expect(screen.getByText(/The source step fetches the record/)).toBeDefined();
    expect(screen.getByText('source picker: opportunity.won · editable')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Map fields' })).toBeNull();
  });

  it('gives a viewer the source picker without the ability to change it', () => {
    session.role = 'R2';
    renderCanvas({ selectedId: 'n-trigger' });

    expect(screen.getByText('source picker: opportunity.won · read-only')).toBeDefined();
  });

  it('says the trigger carries the payload when it has no product at all', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          triggerNode({
            product: 'Platform',
            entryKey: null,
            operation: null,
            summary: 'Webhook payload as received.',
          }),
        ],
      }),
      selectedId: 'n-trigger',
    });

    expect(
      screen.getByText(
        'The trigger carries the incoming payload; map fields on the nodes it feeds.',
      ),
    ).toBeDefined();
    expect(screen.queryByText(/source picker:/)).toBeNull();
  });

  it('shows three mappings and counts the rest', () => {
    renderCanvas({
      definition: workflow({
        nodes: [
          node({
            mappings: [
              { from: 'opportunity.name', to: 'subject', transform: null },
              { from: 'opportunity.amount', to: 'budget', transform: 'number' },
              { from: 'opportunity.closeDate', to: 'dueDate', transform: 'date_iso' },
              { from: 'opportunity.owner', to: 'assignee', transform: null },
            ],
          }),
        ],
      }),
      selectedId: 'n-project',
    });

    expect(screen.getByText('4 mapped')).toBeDefined();
    expect(screen.getByText('opportunity.name → subject')).toBeDefined();
    expect(screen.getByText('+1 more')).toBeDefined();
    expect(screen.queryByText('opportunity.owner → assignee')).toBeNull();
  });

  it('lists the issues of the selected node with severity and remediation', () => {
    renderCanvas({
      definition: workflow({
        nodes: [node()],
        validation: {
          valid: false,
          checkedAt: '2026-01-02T00:00:00.000Z',
          issues: [
            {
              id: 'vi-1',
              nodeId: 'n-project',
              severity: 'error',
              code: 'MAPPING_REQUIRED',
              message: 'Required field `budget` is unbound.',
              remediation: 'Map opportunity.amount onto budget.',
            },
            {
              id: 'vi-2',
              nodeId: 'n-project',
              severity: 'warning',
              code: 'OWNER_ACK',
              message: 'A write workflow needs an owner acknowledgement.',
              remediation: 'Confirm the owner on the workspace header.',
            },
          ],
        },
      }),
      selectedId: 'n-project',
    });

    expect(screen.getByText('error')).toBeDefined();
    expect(screen.getByText('warning')).toBeDefined();
    expect(screen.getByText('MAPPING_REQUIRED')).toBeDefined();
    expect(screen.getByText('Map opportunity.amount onto budget.')).toBeDefined();
  });

  it('says a clean node has no issues', () => {
    renderCanvas({ selectedId: 'n-project' });

    expect(screen.getByText('no issues on this node')).toBeDefined();
  });
});

describe('mapping workbench', () => {
  it('opens on the selected node and closes only when the drawer asks it to', () => {
    renderCanvas({ selectedId: 'n-project' });

    fireEvent.click(screen.getByRole('button', { name: 'Map fields' }));

    const drawer = screen.getByRole('dialog', {
      name: 'Mapping workbench for Create work package',
    });
    expect(within(drawer).getByText('workbench open')).toBeDefined();

    // An `onOpenChange(true)` is not a close: the canvas must keep the node it was given.
    fireEvent.click(within(drawer).getByRole('button', { name: 'Keep workbench open' }));
    expect(
      screen.getByRole('dialog', { name: 'Mapping workbench for Create work package' }),
    ).toBeDefined();

    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Close workbench' }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("opens the same drawer read-only from a reviewer's View mapping", () => {
    session.role = 'R2';
    renderCanvas({ definition: workflow({ nodes: [node()] }), selectedId: 'n-project' });

    fireEvent.click(screen.getByRole('button', { name: 'View mapping' }));

    expect(
      screen.getByRole('dialog', { name: 'Mapping workbench for Create work package' }),
    ).toBeDefined();

    session.role = 'R1';
  });
});

describe('panning with the keyboard', () => {
  /** A chain whose plane is given a real scroll box, which jsdom never measures. */
  function renderPannable() {
    const view = renderCanvas();
    const scroller = must(view.container.querySelector('.overflow-x-auto'), 'the scroll plane');
    const scrollBy = vi.fn();
    Object.defineProperty(scroller, 'scrollBy', { configurable: true, value: scrollBy });
    const setBox = (
      box: { width: number; height: number },
      viewport: { width: number; height: number },
    ) => {
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: box.width });
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: box.height });
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: viewport.width });
      Object.defineProperty(scroller, 'clientHeight', {
        configurable: true,
        value: viewport.height,
      });
    };
    return { ...view, scrollBy, setBox };
  }

  it('pans the plane with an arrow key and leaves the page alone otherwise', () => {
    const { scrollBy, setBox } = renderPannable();
    const card = screen.getByRole('button', { name: /Create work package/ });
    setBox({ width: 1600, height: 900 }, { width: 800, height: 400 });

    // The key is swallowed only because it moved something.
    expect(fireEvent.keyDown(card, { key: 'ArrowRight' })).toBe(false);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 80, top: 0 });
    fireEvent.keyDown(card, { key: 'ArrowLeft' });
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -80, top: 0 });
    fireEvent.keyDown(card, { key: 'ArrowDown' });
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 0, top: 80 });
    fireEvent.keyDown(card, { key: 'ArrowUp' });
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 0, top: -80 });
    expect(scrollBy).toHaveBeenCalledTimes(4);

    // A key that is not an arrow belongs to the browser.
    expect(fireEvent.keyDown(card, { key: 'a' })).toBe(true);
    expect(scrollBy).toHaveBeenCalledTimes(4);
  });

  it('pans vertically when only the height overflows', () => {
    const { scrollBy, setBox } = renderPannable();
    const card = screen.getByRole('button', { name: /Create work package/ });
    setBox({ width: 800, height: 900 }, { width: 800, height: 400 });

    fireEvent.keyDown(card, { key: 'ArrowDown' });

    expect(scrollBy).toHaveBeenLastCalledWith({ left: 0, top: 80 });
  });

  it('leaves the arrow key to the page when the plane has nothing to scroll', () => {
    // jsdom measures everything as zero, which is the honest "fits" case: a key that cannot pan
    // must not be consumed, or the page stops scrolling.
    const { scrollBy } = renderPannable();
    const card = screen.getByRole('button', { name: /Create work package/ });

    expect(fireEvent.keyDown(card, { key: 'ArrowRight' })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
