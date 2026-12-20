import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/app';
import { openAs } from '../helpers';

function openEntitlements(role = 'R5'): void {
  openAs(role, 'degraded', '/entitlements');
  render(<App />);
}

describe('entitlement page', () => {
  it('lists every granted application with its role, sign-in path and sync state', async () => {
    openEntitlements();

    expect(await screen.findByRole('heading', { level: 1, name: 'My access' })).toBeDefined();
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Krayin CRM')).toBeDefined();
    expect(within(table).getByText('OpenProject')).toBeDefined();
    expect(within(table).getByText('Redash')).toBeDefined();
    // The proxy gate is the one row the platform cannot sync; it says so instead of guessing.
    expect(within(table).getAllByText('Unsupported').length).toBeGreaterThan(0);
    // Every deployment an end user holds is gated, so no group mapping is applied by the platform.
    expect(within(table).queryByText('Applied')).toBeNull();
    expect(within(table).getAllByText('User').length).toBeGreaterThan(0);
    // The application cell is the row's link to the product page.
    expect(
      within(table)
        .getAllByRole('link', { name: /Krayin CRM/ })
        .some((link) => link.getAttribute('href') === '/product/krayin'),
    ).toBe(true);
  });

  it('summarises the identity, the coverage counts and the sync rule', async () => {
    openEntitlements();

    expect((await screen.findAllByText('Staff User')).length).toBeGreaterThan(0);
    expect(screen.getByText(/staff\.user@seamnex\.local · staff\.user/)).toBeDefined();
    expect(screen.getByText(/MFA satisfied · TOTP authenticator/)).toBeDefined();
    expect(screen.getByText('Platform roles')).toBeDefined();
    expect(screen.getAllByText('R5 · End user').length).toBeGreaterThan(0);
    expect(screen.getByText('Directory groups')).toBeDefined();
    expect(screen.getByText('all-staff')).toBeDefined();
    expect(screen.getByText('Entitlement summary')).toBeDefined();
    expect(screen.getByText('3 grants')).toBeDefined();
    expect(screen.getByText(/Roles come from identity-provider groups/)).toBeDefined();
  });

  it('flags a grant the identity provider has not propagated yet', async () => {
    // Only the platform-wide roles hold the ERPNext grant, and it is the one whose group mapping is
    // still pending — so the page has to count it rather than report zero.
    openEntitlements('R1');

    const pending = await screen.findByText('Pending sync');
    await waitFor(() => expect(pending.parentElement?.textContent).toContain('1'));
    expect(pending.parentElement?.textContent).not.toContain('—');
  });

  it('refreshes the grants from the header action', async () => {
    openEntitlements();
    await screen.findByRole('table');

    const refresh = screen.getByRole('button', { name: /Refresh/ });
    fireEvent.click(refresh);

    // The button reflects the in-flight refetch without unmounting the table.
    expect(screen.getByRole('table')).toBeDefined();
  });

  it('refuses the route itself for a guest instead of explaining inside the page', async () => {
    // ADR-FE-01: the guard now refuses `/entitlements` for a guest, so the page is never rendered
    // and its own "guest access is scoped to one product" branch is gone with it.
    openEntitlements('R6');

    expect(await screen.findByText('This surface is not available to your role')).toBeDefined();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText('Request access')).toBeNull();
  });

  it('opens the sign-out dialog from the account action', async () => {
    openEntitlements();
    await screen.findByRole('heading', { level: 1, name: 'My access' });

    fireEvent.click(screen.getByRole('button', { name: 'Sign out…' }));

    expect(await screen.findByRole('dialog')).toBeDefined();
  });
});
