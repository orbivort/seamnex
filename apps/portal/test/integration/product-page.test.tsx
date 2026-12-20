import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { Scenario } from '@seamnex/domain';
import { server } from '@seamnex/mocks/server';
import { App } from '../../src/app';
import { openAs } from '../helpers';
import { tile } from '../tile-fixture';

function openProduct(slug: string, role = 'R5', scenario: Scenario = 'degraded'): void {
  openAs(role, scenario, `/product/${slug}`);
  render(<App />);
}

describe('product page', () => {
  it('describes an entitled product, its address, version and sign-in path', async () => {
    openProduct('krayin');

    expect(await screen.findByRole('heading', { level: 1, name: 'Krayin CRM' })).toBeDefined();
    expect(screen.getByText(/krayin\.seamnex\.local/)).toBeDefined();
    expect(screen.getByText('All applications')).toBeDefined();
    expect(screen.getByRole('button', { name: /^Open Krayin CRM$/ })).toBeDefined();
    expect(screen.getAllByText('Gate credential').length).toBeGreaterThan(0);
  });

  it('shows the catalog pin only when the deployment is behind it', async () => {
    openProduct('krayin', 'R4');

    expect(await screen.findByText('Catalog pin')).toBeDefined();
    // Krayin runs 2.2.0 while the catalog pins 2.2.8.
    expect(screen.getAllByText('v2.2.0').length).toBeGreaterThan(0);
    expect(screen.getByText('v2.2.8 available')).toBeDefined();
  });

  it('explains a degraded deployment in plain language', async () => {
    openProduct('people', 'R1');

    expect(await screen.findByText('The application is currently degraded')).toBeDefined();
    expect(screen.getByText(/Some features are temporarily unavailable/)).toBeDefined();
  });

  it('presents a proxy gate as a gated product, not single sign-on', async () => {
    openProduct('projects');

    expect(await screen.findByRole('heading', { level: 1, name: 'OpenProject' })).toBeDefined();
    // The badge says what the class guarantees, never who holds the password: ADR-BE-22 lets the
    // platform hold a per-user account for a gate, so "own credential" would be a false promise.
    expect(screen.getAllByText('Gate credential').length).toBeGreaterThan(0);
    expect(screen.queryByText('Own credential')).toBeNull();
    expect(screen.getByText('This is not single sign-on')).toBeDefined();
    // ADR-BE-22 signs some gates in with a platform-managed account, so neither the class
    // description nor step 4 may assert that the credential was issued outside the platform.
    expect(
      screen.getByText(/signs you in with an account the platform manages for you/i),
    ).toBeDefined();
    expect(screen.getByText(/the sign-in path is shown below/i)).toBeDefined();
    expect(screen.queryByText(/never creates, stores or resets/i)).toBeNull();
  });

  it('presents a native single sign-on product without the gate notice', async () => {
    openProduct('erp', 'R1');

    expect(await screen.findByRole('heading', { level: 1, name: 'ERPNext' })).toBeDefined();
    expect(screen.getAllByText('Single sign-on').length).toBeGreaterThan(0);
    expect(screen.getByText('What SSO means here')).toBeDefined();
    expect(
      screen.getByText(/Uses your existing portal session; opens in a new tab\./),
    ).toBeDefined();
    expect(
      screen.getByText(/identity-provider session is used directly/i),
    ).toBeDefined();
    expect(screen.queryByText('This is not single sign-on')).toBeNull();
  });

  it('says a role cannot launch a native product', async () => {
    server.use(
      http.get('/api/v1/portal/products/:slug', () =>
        HttpResponse.json(
          tile({
            slug: 'erp',
            product: 'ERPNext',
            guaranteeClass: 'native',
            ssoState: 'sso',
            launchable: false,
          }),
        ),
      ),
    );
    openProduct('erp', 'R1');

    const launch = await screen.findByRole('button', { name: 'Not launchable' });
    expect((launch as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Your role cannot launch this product.')).toBeDefined();
  });

  it('refuses to describe a product the role does not hold', async () => {
    openProduct('mautic');

    // No entitlement and no such product answer identically, so the endpoint cannot enumerate.
    expect(await screen.findByText('This product is not available to your role')).toBeDefined();
    expect(screen.queryByRole('heading', { level: 1, name: 'Mautic' })).toBeNull();
  });

  it('reports an unreachable API with a retry', async () => {
    openAs('R5', 'offline', '/product/krayin');
    render(<App />);

    expect(await screen.findByText(/Platform API is unreachable/i)).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText(/Platform API is unreachable/i)).toBeDefined();
  });

  it('warns when the sign-in path is wired but unproven', async () => {
    server.use(
      http.get('/api/v1/portal/products/:slug', () =>
        HttpResponse.json({
          ...tile({ slug: 'krayin' }),
          ssoState: 'sso_unverified',
          guaranteeClass: 'fa_header',
          authLabel: 'SSO unverified',
          ssoHealth: {
            checked: true,
            ok: false,
            checkedAt: '2026-11-04T08:00:00.000Z',
            detail: 'the product answered 502',
            reason: 'failed',
          },
        }),
      ),
    );
    openProduct('krayin');

    expect(await screen.findByText('End-to-end sign-in check')).toBeDefined();
    expect(screen.getByText(/the product answered 502/)).toBeDefined();
    expect(screen.getByText('SSO unverified')).toBeDefined();
  });

  it('says a deployment is not launchable by this role without blaming the product', async () => {
    server.use(
      http.get('/api/v1/portal/products/:slug', () =>
        HttpResponse.json(tile({ slug: 'krayin', launchable: false, plainStatus: 'available' })),
      ),
    );
    openProduct('krayin');

    const launch = await screen.findByRole('button', { name: 'Not launchable' });
    expect((launch as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText('Sign-in required: it is not launchable for you right now.'),
    ).toBeDefined();
  });

  it('lists a maintenance window and an unknown version honestly', async () => {
    server.use(
      http.get('/api/v1/portal/products/:slug', () =>
        HttpResponse.json(
          tile({
            slug: 'krayin',
            plainStatus: 'maintenance',
            maintenanceTitle: 'Scheduled database upgrade',
            version: null,
            availableVersion: '10.0.12',
          }),
        ),
      ),
    );
    openProduct('krayin');

    expect(await screen.findByText('Scheduled database upgrade')).toBeDefined();
    expect(screen.getByText('Not known')).toBeDefined();
    expect(screen.getByText('v10.0.12 available')).toBeDefined();
  });

  it('offers the launch dialog from the header action', async () => {
    openProduct('krayin');

    const launch = await screen.findByRole('button', { name: /^Open Krayin CRM$/ });
    launch.click();

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Launch target')).toBeDefined();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
