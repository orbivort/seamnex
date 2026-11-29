import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/app';
import { openAs } from '../helpers';

describe('access request queue (FR-3.13)', () => {
  it('opens on the requests still waiting for a decision', async () => {
    openAs('R1', '/governance/access-requests');
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Access requests' })).toBeDefined();
    expect(await screen.findByText('External Guest Auditor')).toBeDefined();
    // A decided request is not in the default scope; it is reachable from the All chip.
    expect(screen.queryByText('Staff User')).toBeNull();
  });

  it('names the requester in the decision control, not the row', async () => {
    openAs('R1', '/governance/access-requests');
    render(<App />);

    expect(
      await screen.findByRole('button', {
        name: /Approve request \S+ from External Guest Auditor/i,
      }),
    ).toBeDefined();
  });

  it('asks before it decides, then records the decision', async () => {
    openAs('R1', '/governance/access-requests');
    render(<App />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: /Approve request \S+ from External Guest Auditor/i,
      }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Approving grants the requested access now/i)).toBeDefined();
    // Opening the dialog decides nothing: the row is still open behind it.
    expect(screen.getByText('Open')).toBeDefined();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve and grant' }));

    // The approved row leaves the open scope and reports who decided it.
    expect(await screen.findByText(/Nothing is waiting for a decision/i)).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const row = (await screen.findByText('External Guest Auditor')).closest('tr');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText('Platform Administrator')).toBeDefined();
    expect(within(row as HTMLElement).getByText('Approved')).toBeDefined();
  });

  it('narrows the queue by search', async () => {
    openAs('R1', '/governance/access-requests');
    render(<App />);

    await screen.findByText('External Guest Auditor');
    fireEvent.change(screen.getByLabelText(/Search access requests/i), {
      target: { value: 'openproject' },
    });

    expect(screen.getByText('External Guest Auditor')).toBeDefined();
    expect(screen.queryByText('Staff User')).toBeNull();
  });
});
