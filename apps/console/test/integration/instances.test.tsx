import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { getState } from '@seamnex/mocks';
import { server } from '@seamnex/mocks/server';
import { App } from '../../src/app';
import { openAs } from '../helpers';

/**
 * The fleet and one deployment. Two facts matter most here: the list never claims an empty fleet
 * when a filter is what emptied it, and the lifecycle controls are only enabled when the state
 * machine and the role both allow the action.
 */
describe('deployment inventory', () => {
  it('counts the fleet and states which rows are matching', async () => {
    openAs('R1', '/instances');
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Instances' })).toBeDefined();
    const instances = getState().instances;
    expect(await screen.findByText(`${instances.length} deployments`)).toBeDefined();
  });

  it('searches the fleet on the server', async () => {
    openAs('R1', '/instances');
    render(<App />);
    await screen.findByRole('heading', { name: 'Instances' });
    await screen.findByText('Krayin CRM');

    fireEvent.change(screen.getByLabelText('Search instances'), {
      target: { value: 'OpenProject' },
    });

    await waitFor(() => expect(screen.queryByText('Krayin CRM')).toBeNull());
    expect(await screen.findByText('OpenProject')).toBeDefined();
  });

  it('keeps the applied search in the address bar so the view can be shared', async () => {
    openAs('R1', '/instances');
    render(<App />);
    await screen.findByRole('heading', { name: 'Instances' });
    await screen.findByText('Krayin CRM');

    fireEvent.change(screen.getByLabelText('Search instances'), {
      target: { value: 'OpenProject' },
    });
    await screen.findByText('OpenProject');

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get('q')).toBe('OpenProject');
      // The session parameters point the request pipeline at the mock platform; dropping them
      // while rewriting the filter would send the next request somewhere else.
      expect(params.get('role')).toBe('R1');
    });
  });

  it('clears a search filter from the empty state instead of restoring it', async () => {
    openAs('R1', '/instances');
    render(<App />);
    await screen.findByRole('heading', { name: 'Instances' });
    await screen.findByText('Krayin CRM');

    fireEvent.change(screen.getByLabelText('Search instances'), {
      target: { value: 'no-such-product' },
    });
    await screen.findByText('No instance matches this filter');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    // The regression: a value still inside the debounce window was written back over the clear, so
    // the button looked inert and the empty state stayed on screen.
    expect(await screen.findByText('Krayin CRM')).toBeDefined();
    expect((screen.getByLabelText('Search instances') as HTMLInputElement).value).toBe('');
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('q')).toBeNull());
  });

  it('explains a filter that matches nothing without claiming the fleet is empty', async () => {
    openAs('R1', '/instances');
    render(<App />);
    await screen.findByRole('heading', { name: 'Instances' });

    fireEvent.change(screen.getByLabelText('Search instances'), {
      target: { value: 'no-such-product' },
    });

    expect(await screen.findByText('No instance matches this filter')).toBeDefined();
    expect(screen.queryByText('No deployments yet')).toBeNull();
  });

  it('offers the catalog when the platform really has no deployment', async () => {
    getState().instances = [];

    openAs('R1', '/instances');
    render(<App />);

    expect(await screen.findByText('No deployments yet')).toBeDefined();
    expect(screen.getByRole('link', { name: /Browse the catalog/ })).toBeDefined();
    expect(screen.getByText('0 deployments')).toBeDefined();
  });

  it('reports an unreadable fleet instead of zeros', async () => {
    server.use(http.get('/api/v1/instances', () => HttpResponse.error()));

    openAs('R1', '/instances');
    render(<App />);

    expect(await screen.findByText('The platform API could not be reached')).toBeDefined();
    expect(screen.queryByText('No deployments yet')).toBeNull();
  });

  it('hides the fleet from a role without instance.view_logs', async () => {
    openAs('R5', '/instances');
    render(<App />);

    expect(await screen.findByText(/not permitted for your role/i)).toBeDefined();
  });

  it('shows the derived state, readiness and portal status of each deployment', async () => {
    openAs('R1', '/instances');
    render(<App />);
    await screen.findByRole('heading', { name: 'Instances' });

    const table = await screen.findByRole('table');
    await waitFor(() => expect(within(table).getByText('OrangeHRM')).toBeDefined());
    expect(within(table).getAllByText('Degraded').length).toBeGreaterThanOrEqual(1);
    expect(within(table).getAllByText('not ready').length).toBeGreaterThanOrEqual(1);
  });
});

describe('one deployment', () => {
  it('states the container truth, version and backup posture', async () => {
    openAs('R1', '/instances/inst-krayin');
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Krayin CRM' })).toBeDefined();
    expect(screen.getByText('Instance facts')).toBeDefined();
    expect(screen.getByText('Resolved deployment source')).toBeDefined();
    expect(screen.getByText('Resource usage')).toBeDefined();
    expect(screen.getByText('Backup posture')).toBeDefined();
    // Krayin CRM runs the catalogued release, so the page prints one version and no pin.
    expect(screen.getAllByText('2.2.0').length).toBeGreaterThan(0);
  });

  it('reports a degraded instance with the reason it is not ready', async () => {
    openAs('R1', '/instances/inst-people');
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'OrangeHRM' })).toBeDefined();
    expect(await screen.findByText(/not ready/i)).toBeDefined();
  });

  it('refreshes the status against the platform and records it as a manual observation', async () => {
    openAs('R1', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    fireEvent.click(screen.getByRole('button', { name: /Refresh status/ }));

    await waitFor(() => expect(screen.getByText(/source manual/)).toBeDefined());
  });

  it('offers the lifecycle actions on a ready instance and confirms before acting', async () => {
    openAs('R1', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    for (const name of [
      'Start',
      'Stop',
      'Restart',
      'Reconfigure',
      'Upgrade',
      'Roll back',
      'Export',
      'Delete',
    ]) {
      expect(screen.getByRole('button', { name })).toBeDefined();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Restart instance?')).toBeDefined();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart' }));

    // The API accepts a job and the console moves to that job's page.
    expect(await screen.findByRole('heading', { name: /Restart|Job detail/ })).toBeDefined();
    expect(getState().jobs.some((job) => job.kind === 'restart')).toBe(true);
  });

  it('explains a stopped instance rather than offering an impossible stop', async () => {
    // The dataset ships every deployment running; the stopped state is forced here so the lifecycle
    // controls are exercised against it without inventing a seventh deployment.
    const instance = getState().instances.find((item) => item.id === 'inst-projects');
    if (instance === undefined) throw new Error('fixture inst-projects is missing');
    instance.state = 'stopped';
    instance.ready = false;
    const status = getState().statuses['inst-projects'];
    if (status !== undefined) {
      status.state = 'stopped';
      status.ready = false;
      status.plainStatus = 'unavailable';
    }

    openAs('R1', '/instances/inst-projects');
    render(<App />);
    await screen.findByRole('heading', { name: 'OpenProject' });

    expect(screen.getByRole('button', { name: 'Start' }).hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: 'Stop' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Restart' }).hasAttribute('disabled')).toBe(true);
  });

  it('shows an administrator-only read-only lifecycle to an auditor', async () => {
    openAs('R2', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    expect(screen.getByText('read-only lifecycle')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('hides the environment tab from a role that may not read secrets', async () => {
    openAs('R2', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).not.toContain('Environment');
  });

  it('keeps the Environment tab for a role with a scoped grant', async () => {
    openAs('R3', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toContain('Environment');
  });

  it('warns before an irreversible delete and makes the data choice explicit', async () => {
    openAs('R1', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getAllByText('Delete instance').length).toBeGreaterThan(0);
    expect(within(dialog).getByText('What happens to the data')).toBeDefined();
    for (const label of [/Keep volumes/, /Export then delete/, /Delete everything/]) {
      expect(within(dialog).getByRole('radio', { name: label })).toBeDefined();
    }
  });

  it('plans an upgrade before running it', async () => {
    // Krayin CRM is the deployment that runs behind its catalog pin, so it has a target to upgrade to.
    openAs('R1', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    fireEvent.click(screen.getByRole('button', { name: 'Upgrade' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Upgrade instance')).toBeDefined();
    expect(await within(dialog).findByText(/pre-upgrade backup/i)).toBeDefined();
    expect(within(dialog).getByRole('button', { name: /Run upgrade|Starting/ })).toBeDefined();
  });

  it('reports a refused lifecycle action without navigating away', async () => {
    server.use(
      http.post('/api/v1/instances/:id/:action', () =>
        HttpResponse.json(
          {
            type: 'https://platform.seamnex.local/problems/forbidden',
            title: 'Lifecycle actions are not permitted for your role',
            status: 403,
            detail: 'restart needs instance.lifecycle.',
            code: 'FORBIDDEN',
            fieldErrors: [],
            remediation: 'Ask the platform administrator.',
          },
          { status: 403 },
        ),
      ),
    );

    openAs('R1', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart' }));

    expect(
      await screen.findByText('Lifecycle actions are not permitted for your role'),
    ).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Krayin CRM' })).toBeDefined();
  });

  it('reports a missing instance instead of an empty shell', async () => {
    openAs('R1', '/instances/inst-unknown');
    render(<App />);

    expect((await screen.findAllByText(/No instance matches|not found/i)).length).toBeGreaterThan(
      0,
    );
  });

  it('reports a failed status refresh next to the control that caused it', async () => {
    server.use(http.get('/api/v1/instances/inst-krayin/status', () => HttpResponse.error()));

    openAs('R1', '/instances/inst-krayin');
    render(<App />);
    await screen.findByRole('heading', { name: 'Krayin CRM' });

    fireEvent.click(screen.getByRole('button', { name: /Refresh status/ }));

    // The failure is reported once, in the header slot, and the facts stay on screen.
    expect(await screen.findByText('The platform API could not be reached')).toBeDefined();
    expect(screen.getByText('Instance facts')).toBeDefined();
  });
});
