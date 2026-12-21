import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/app';
import { openAs } from '../helpers';

describe('portal launcher', () => {
  it('renders only the entitled applications for an end user', async () => {
    openAs('R5');
    render(<App />);

    expect(await screen.findByText(/Welcome back, Staff User/i)).toBeDefined();
    expect(
      await screen.findByText(
        /Sign in once to the portal; each app states the sign-in it requires/i,
      ),
    ).toBeDefined();
    expect(screen.queryByText(/You are signed in once/i)).toBeNull();
    expect(await screen.findByText('Krayin CRM')).toBeDefined();
    expect(await screen.findByText('OpenProject')).toBeDefined();
    expect(screen.queryByText('Mautic')).toBeNull();
    expect(screen.getAllByText('Available').length).toBeGreaterThan(0);
  });

  it('shows the maintenance and degraded states without infrastructure detail', async () => {
    openAs('R1');
    render(<App />);

    expect((await screen.findAllByText('Degraded')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('Maintenance')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/HTTP 503/i)).toBeNull();
  });

  it('names the environment the listing describes, not the browser host', async () => {
    openAs('R5');
    render(<App />);

    const environment = await screen.findByText('sbx-frankfurt-01');
    expect(environment.closest('p')?.textContent).not.toContain(window.location.host);
  });

  it('shows each deployment’s own version and its catalog pin', async () => {
    openAs('R4');
    render(<App />);

    // Instances of one product are told apart by address and version, not by the product name.
    expect(await screen.findByText('v18.0.2')).toBeDefined();
    expect(await screen.findByText(/2\.2\.8 available/i)).toBeDefined();
    expect(screen.getByText('marketing')).toBeDefined();
  });

  it('lists applications in catalog-code order, not alphabetical product order', async () => {
    openAs('R1');
    render(<App />);
    await screen.findByText('Krayin CRM');

    // The code badge is the catalog key, one per card, so its DOM order is the grid order.
    const codes = screen.getAllByText(/^D\d{2}-\d{2}$/).map((node) => node.textContent);

    expect(codes).toEqual(['D01-02', 'D02-01', 'D06-01', 'D06-02', 'D07-01', 'D09-01']);
    const products = screen.getAllByRole('heading', { level: 3 }).map((node) => node.textContent);
    expect(products).toEqual([
      'Krayin CRM',
      'Mautic',
      'ERPNext',
      'Dolibarr',
      'OrangeHRM',
      'OpenProject',
    ]);
    // Alphabetical product order would have put Dolibarr before Krayin CRM.
    expect(products.indexOf('Krayin CRM')).toBeLessThan(products.indexOf('Dolibarr'));
  });

  it('gives the guest a single scoped surface and no entitlement navigation', async () => {
    openAs('R6');
    render(<App />);

    expect(await screen.findByText(/Hello, External Guest Auditor/i)).toBeDefined();
    expect(await screen.findByText(/Guest access · scoped invitation/i)).toBeDefined();
    expect(screen.queryByText('My access')).toBeNull();
  });
});
