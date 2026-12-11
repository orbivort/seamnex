import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@seamnex/api-client';
import type {
  InstanceDetail,
  OperationWrite,
  ProblemDetail,
  RegistryEntry,
  WriteGrantState,
} from '@seamnex/domain';
import { WriteGrantsTab } from '../../src/features/instances/tabs/WriteGrantsTab';
import { present } from '../helpers';

/**
 * ADR-BE-45 — the grant screen, one branch at a time.
 *
 * The integration suite drives the seeded fixture end to end, which is the right shape for "does a
 * grant survive a round trip". It cannot show the states a single fixture does not hold: a grant
 * whose descriptor no longer matches, a grant for an operation the catalogue stopped declaring, a
 * registry that answers while the grant list does not, and the refusals the form itself has to make
 * before it calls the API. Those are the states the screen exists for, so they are rendered here
 * with the four hooks replaced and everything else — `toProblem`, the table, the dialogs — real.
 */
const state = vi.hoisted(() => ({
  registry: {
    isPending: false,
    isLoading: false,
    isError: false,
    data: undefined as unknown,
    error: null as unknown,
    refetch: () => undefined,
  },
  grants: {
    isPending: false,
    isError: false,
    data: undefined as unknown,
    error: null as unknown,
    refetch: () => undefined,
  },
  // The screen passes a payload and an `onSuccess`; a stub that only accepted the payload would
  // type-check nowhere and would hide the fact that the dialog closes on the callback.
  create: {
    mutate: (_input: unknown, _options?: { onSuccess?: () => void }): void => undefined,
    isPending: false,
    reset: () => undefined,
    error: null as unknown,
  },
  revoke: {
    mutate: (_operation: string, _options?: { onSuccess?: () => void }): void => undefined,
    isPending: false,
    reset: () => undefined,
    error: null as unknown,
  },
}));

vi.mock('@seamnex/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useRegistry: () => state.registry,
    useWriteGrants: () => state.grants,
    useCreateWriteGrant: () => state.create,
    useRevokeWriteGrant: () => state.revoke,
  };
});

/** The tab reads the id and the product name; the rest of the detail belongs to other tabs. */
const INSTANCE = { id: 'inst-projects', product: 'OpenProject' } as unknown as InstanceDetail;

const WRITE: OperationWrite = {
  fields: [
    { name: 'name', type: 'string', required: true, maxLength: 255 },
    { name: 'identifier', type: 'string', required: true, pattern: '^[a-z0-9][a-z0-9_-]+$' },
  ],
  naturalKey: {
    lookupPath: '/api/v3/projects',
    foundPath: 'elements.0.id',
    field: 'identifier',
  },
  maxPerHour: 60,
};

function entry(operations: RegistryEntry['operations']): RegistryEntry {
  return {
    instanceId: INSTANCE.id,
    entryKey: 'D09-01',
    product: 'OpenProject',
    slug: 'projects',
    route: 'https://projects.seamnex.local',
    version: '16.5.1',
    apiBaseUrl: 'https://projects.seamnex.local/api/v3',
    authMethod: 'bearer',
    guaranteeClass: 'native',
    operations,
    eventModes: [],
    credentialGranularity: 'account',
    writeMode: 'bounded',
    sloSupported: false,
    writeEligible: true,
    workflowEligible: true,
    owner: 'Delivery',
    verifiedAt: '2026-11-20T09:00:00.000Z',
    nextReviewAt: '2027-02-20T09:00:00.000Z',
    stale: false,
    verifiedFacts: [],
  };
}

function grant(overrides: Partial<WriteGrantState> = {}): WriteGrantState {
  return {
    instanceId: INSTANCE.id,
    entryKey: 'D09-01',
    operation: 'projects.write',
    grantedBy: 'Mara Vogel',
    justification: 'Create a delivery project from a qualified opportunity.',
    fieldsDigest: 'a'.repeat(64),
    maxPerHour: 60,
    grantedAt: '2026-12-01T10:00:00.000Z',
    reviewAt: null,
    revokedAt: null,
    digestCurrent: true,
    declared: true,
    ...overrides,
  };
}

function problem(overrides: Partial<ProblemDetail> = {}): ProblemDetail {
  return {
    type: 'https://platform.seamnex.local/problems/validation-failed',
    title: 'The grant was not recorded',
    status: 422,
    detail: 'OpenProject "projects.write" declares no write descriptor.',
    code: 'VALIDATION_FAILED',
    fieldErrors: [],
    remediation: 'Declare the descriptor in the catalogue, rebuild the registry, then grant it.',
    ...overrides,
  };
}

beforeEach(() => {
  state.registry = {
    ...state.registry,
    isPending: false,
    isLoading: false,
    isError: false,
    data: [entry([WRITE_OPERATION()])],
    error: null,
  };
  state.grants = { ...state.grants, isPending: false, isError: false, data: [], error: null };
  state.create = { mutate: vi.fn(), isPending: false, reset: vi.fn(), error: null };
  state.revoke = { mutate: vi.fn(), isPending: false, reset: vi.fn(), error: null };
});

function WRITE_OPERATION(): RegistryEntry['operations'][number] {
  return {
    id: 'projects.write',
    label: 'Create project',
    mode: 'write',
    description: 'Create a project from a new opportunity.',
    path: '/api/v3/projects',
    method: 'POST',
    write: WRITE,
    writable: true,
  };
}

function readOperation(): RegistryEntry['operations'][number] {
  return {
    id: 'projects.read',
    label: 'List projects',
    mode: 'read',
    description: 'Read the projects this deployment holds.',
    path: '/api/v3/projects',
    method: 'GET',
    writable: false,
  };
}

function row(operation: string): HTMLElement {
  return present(screen.getByText(operation).closest('tr'), `the ${operation} row`);
}

describe('write grants tab', () => {
  it('lists a declared write operation as ungranted, and ignores a read operation', () => {
    state.registry.data = [entry([WRITE_OPERATION(), readOperation()])];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('projects.write')).toBeDefined();
    expect(screen.queryByText('projects.read')).toBeNull();
    const operationRow = row('projects.write');
    expect(within(operationRow).getByText('not granted')).toBeDefined();
    expect(within(operationRow).getAllByText('—')).toHaveLength(2);
    expect(within(operationRow).getByRole('button', { name: 'Grant write' })).toBeDefined();
  });

  it('shows the seeded grant as bounded, with its budget and owner', () => {
    state.grants.data = [grant()];

    render(<WriteGrantsTab instance={INSTANCE} />);

    const operationRow = row('projects.write');
    expect(within(operationRow).getByText('bounded')).toBeDefined();
    expect(within(operationRow).getByText('60/h')).toBeDefined();
    expect(within(operationRow).getByText(/Mara Vogel/)).toBeDefined();
    expect(within(operationRow).queryByRole('button', { name: 'Grant write' })).toBeNull();
    expect(within(operationRow).getByRole('button', { name: 'Revoke' })).toBeDefined();
  });

  it('asks for re-verification when the descriptor no longer matches the grant', () => {
    state.grants.data = [grant({ digestCurrent: false })];

    render(<WriteGrantsTab instance={INSTANCE} />);

    const operationRow = row('projects.write');
    expect(within(operationRow).getByText('re-verify')).toBeDefined();
    expect(within(operationRow).getByRole('button', { name: 'Re-verify' })).toBeDefined();
  });

  it('keeps a grant whose operation is no longer declared, revocable and not re-grantable', () => {
    state.grants.data = [grant({ operation: 'time_entries.write', declared: false })];

    render(<WriteGrantsTab instance={INSTANCE} />);

    const operationRow = row('time_entries.write');
    expect(within(operationRow).getByText('not declared')).toBeDefined();
    expect(within(operationRow).getByText('no longer declared')).toBeDefined();
    expect(within(operationRow).getByRole('button', { name: 'Revoke' })).toBeDefined();
  });

  it('still lists live grants when the catalogue operations cannot be read', () => {
    state.registry.isError = true;
    state.registry.error = new Error('registry unavailable');
    state.registry.data = undefined;
    state.grants.data = [grant({ declared: false })];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('Catalogue operations could not be read')).toBeDefined();
    expect(row('projects.write')).toBeDefined();
  });

  it('reports a catalogue read failure instead of claiming the product declares nothing', () => {
    state.registry.isError = true;
    state.registry.error = new Error('registry unavailable');
    state.registry.data = undefined;
    state.grants.data = [];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('Catalogue operations could not be read')).toBeDefined();
    expect(screen.queryByText('No bounded write operations')).toBeNull();
    expect(screen.queryByText(/is not in the registry yet/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined();
  });

  it('explains that a scoped product needs no grant, and offers no form', () => {
    state.registry.data = [
      { ...entry([WRITE_OPERATION()]), credentialGranularity: 'scoped', writeMode: 'scoped' },
    ];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('No grant is needed')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Grant write' })).toBeNull();
  });

  it('waits for the catalogue before deciding there is nothing to grant', () => {
    state.registry.isPending = true;
    state.registry.data = undefined;

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.queryByText('Deployment not in the registry')).toBeNull();
    expect(screen.queryByText('No bounded write operations')).toBeNull();
  });

  it('does not call the deployment missing while the catalogue read is in flight', () => {
    state.registry.isPending = true;
    state.registry.data = undefined;

    render(<WriteGrantsTab instance={INSTANCE} />);

    // The panel header is painted before the body picks a branch, so it has to hold this line too.
    expect(screen.queryByText(/is not in the registry yet/)).toBeNull();
    expect(screen.getByText(/Reading how OpenProject issues credentials/)).toBeDefined();
  });

  it('names a deployment the registry does not carry', () => {
    state.registry.data = [];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('Deployment not in the registry')).toBeDefined();
  });

  it('says there is nothing to grant when the deployment declares no write descriptor', () => {
    state.registry.data = [entry([readOperation()])];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('No bounded write operations')).toBeDefined();
    const header = screen.getByRole('button', { name: 'Grant write' }) as HTMLButtonElement;
    expect(header.disabled).toBe(true);
  });

  it('announces the grant list while it is loading', () => {
    state.grants.isPending = true;
    state.grants.data = undefined;

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByRole('status', { name: 'Loading write grants' })).toBeDefined();
  });

  it('refuses a short justification and an out-of-range budget without calling the API', () => {
    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Grant write' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Justification/), {
      target: { value: 'because' },
    });
    fireEvent.change(within(dialog).getByLabelText('Maximum per hour'), {
      target: { value: '0' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record grant' }));

    expect(screen.getByText('Write at least 20 characters of justification.')).toBeDefined();
    expect(screen.getByText('Use a whole number between 1 and 3600.')).toBeDefined();
    expect(state.create.mutate).not.toHaveBeenCalled();
  });

  it('sends the grant without a budget when the operator leaves it blank', () => {
    const recorded: unknown[] = [];
    state.create.mutate = vi.fn((input: unknown) => {
      recorded.push(input);
    });

    render(<WriteGrantsTab instance={INSTANCE} />);

    // The panel header opens the form without a preselected row: the first grantable operation is
    // the one it offers, and a blank budget means "the catalogue's declared budget".
    fireEvent.click(screen.getAllByRole('button', { name: 'Grant write' })[0] as HTMLElement);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Justification/), {
      target: { value: 'Create a delivery project from a qualified opportunity.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record grant' }));

    expect(recorded).toEqual([
      {
        operation: 'projects.write',
        justification: 'Create a delivery project from a qualified opportunity.',
      },
    ]);
  });

  it('sends the budget and the review date the operator typed, and closes on success', () => {
    const recorded: unknown[] = [];
    state.create.mutate = vi.fn((input: unknown, options?: { onSuccess?: () => void }) => {
      recorded.push(input);
      options?.onSuccess?.();
    });

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Grant write' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Justification/), {
      target: { value: 'Create a delivery project from a qualified opportunity.' },
    });
    fireEvent.change(within(dialog).getByLabelText('Maximum per hour'), {
      target: { value: '120' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Review by/), {
      target: { value: '2027-01-15' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record grant' }));

    expect(recorded).toEqual([
      {
        operation: 'projects.write',
        justification: 'Create a delivery project from a qualified opportunity.',
        maxPerHour: 120,
        reviewAt: '2027-01-15T00:00:00.000Z',
      },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the form open and names the problem when the API refuses the grant', () => {
    state.create.error = new ApiError(problem());

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Grant write' }));
    const dialog = screen.getByRole('dialog');

    expect(screen.getByRole('alert')).toBeDefined();
    expect(within(dialog).getByText('The grant was not recorded')).toBeDefined();
    expect(within(dialog).getByRole('button', { name: 'Record grant' })).toBeDefined();
  });

  it('revokes the grant the operator confirmed, and closes the dialog', () => {
    const revoked: unknown[] = [];
    state.grants.data = [grant()];
    state.revoke.mutate = vi.fn((operation: unknown, options?: { onSuccess?: () => void }) => {
      revoked.push(operation);
      options?.onSuccess?.();
    });

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Revoke' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Create a delivery project/)).toBeDefined();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke grant' }));

    expect(revoked).toEqual(['projects.write']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the revoke dialog open and names the problem when the API refuses it', () => {
    state.grants.data = [grant()];
    state.revoke.error = new ApiError(
      problem({ title: 'No live write grant', detail: 'It was revoked already.' }),
    );

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Revoke' }));
    const dialog = screen.getByRole('dialog');

    expect(within(dialog).getByText('No live write grant')).toBeDefined();
    expect(within(dialog).getByRole('button', { name: 'Keep grant' })).toBeDefined();
  });

  it('falls back to the operation id when a grant arrives without a declared label', () => {
    state.registry.data = undefined;
    state.grants.data = [grant({ operation: 'orphan.write', declared: false })];

    render(<WriteGrantsTab instance={INSTANCE} />);

    expect(screen.getByText('orphan.write')).toBeDefined();
    expect(screen.getByText('no longer declared')).toBeDefined();
  });

  it('re-verifies a stale grant, preselecting the operation it names', () => {
    state.registry.data = [
      entry([
        WRITE_OPERATION(),
        {
          ...WRITE_OPERATION(),
          id: 'time_entries.write',
          label: 'Log time',
          path: '/api/v3/time_entries',
        },
      ]),
    ];
    state.grants.data = [grant({ digestCurrent: false })];

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Re-verify' }));
    const dialog = screen.getByRole('dialog');
    const select = within(dialog).getByLabelText(/Operation/) as HTMLSelectElement;
    expect(select.value).toBe('projects.write');

    fireEvent.change(select, { target: { value: 'time_entries.write' } });
    expect(select.value).toBe('time_entries.write');
  });

  it('closes the grant form from its close button without recording anything', () => {
    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Grant write' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state.create.mutate).not.toHaveBeenCalled();
  });

  it('keeps the grant when the operator declines the confirmation', () => {
    state.grants.data = [grant()];

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Revoke' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep grant' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state.revoke.mutate).not.toHaveBeenCalled();
  });

  it('names the revoke in flight instead of offering it twice', () => {
    state.revoke.isPending = true;
    state.grants.data = [grant()];

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Revoke' }));
    const dialog = screen.getByRole('dialog');
    const revoking = within(dialog).getByRole('button', { name: 'Revoking…' });

    expect((revoking as HTMLButtonElement).disabled).toBe(true);
  });

  it('names the grant in flight instead of offering it twice', () => {
    state.create.isPending = true;

    render(<WriteGrantsTab instance={INSTANCE} />);

    fireEvent.click(within(row('projects.write')).getByRole('button', { name: 'Grant write' }));
    const dialog = screen.getByRole('dialog');
    const recording = within(dialog).getByRole('button', { name: 'Recording…' });

    expect((recording as HTMLButtonElement).disabled).toBe(true);
  });
});
