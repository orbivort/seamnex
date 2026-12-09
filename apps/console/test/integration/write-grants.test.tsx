import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/app';
import { openAs, present } from '../helpers';

/**
 * ADR-BE-45 — the grant screen is the human control the whole bounded-write design rests on.
 *
 * The assertions are about state, not layout: the seeded grant reads as `bounded`, revoking it
 * leaves the operation declared and ungranted (so it can be taken again), and taking it again
 * restores the bound. The mock's registry projection is updated by the same calls, so the state the
 * screen shows is the state the workflow picker would read.
 */
async function openTab(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }));
  return screen.findByRole('tabpanel');
}

describe('instance write grants', () => {
  it('shows the seeded bounded operation, then revokes and re-grants it', async () => {
    openAs('R1', '/instances/inst-projects');
    render(<App />);
    await screen.findByRole('heading', { name: 'OpenProject' });

    const panel = await openTab('Write grants');
    expect(await within(panel).findByText('projects.write')).toBeDefined();
    expect(within(panel).getByText('bounded')).toBeDefined();
    expect(within(panel).getByText('60/h')).toBeDefined();

    fireEvent.click(within(panel).getByRole('button', { name: 'Revoke' }));
    const revokeDialog = await screen.findByRole('dialog');
    fireEvent.click(within(revokeDialog).getByRole('button', { name: 'Revoke grant' }));

    await waitFor(() => expect(within(panel).getByText('not granted')).toBeDefined());

    const row = present(within(panel).getByText('projects.write').closest('tr'), 'the grant row');
    fireEvent.click(within(row).getByRole('button', { name: 'Grant write' }));
    const grantDialog = await screen.findByRole('dialog');
    fireEvent.change(within(grantDialog).getByLabelText(/Justification/), {
      target: { value: 'Create a delivery project from a qualified opportunity.' },
    });
    fireEvent.click(within(grantDialog).getByRole('button', { name: 'Record grant' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(panel).getByText('bounded')).toBeDefined());
  });

  it('is not offered to a role that cannot decide credentials', async () => {
    openAs('R2', '/instances/inst-projects');
    render(<App />);
    await screen.findByRole('heading', { name: 'OpenProject' });

    expect(screen.queryByRole('tab', { name: 'Write grants' })).toBeNull();
  });
});
