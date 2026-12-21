import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { findEntry, getState, scaffoldFor } from '@seamnex/mocks';
import { server } from '@seamnex/mocks/server';
import { App } from '../../src/app';
import { openAs } from '../helpers';

/**
 * The branches the happy path never reaches: filter combinations, a partial repository reload,
 * an entry that cannot be re-read, and the empty, stale and ineligible shapes of the tabs.
 *
 * Why these cases matter: the catalog is the declarative source of truth. A receipt that hides a
 * refused environment file, or a detail screen that paints a refused read as "nothing here", is
 * exactly the failure the screen exists to prevent — so each branch below is asserted on its copy,
 * not only on the number beside it.
 */

/** A refused read/write in the shape the API sends (`application/problem+json`). */
function problemResponse(status: number, title: string, detail: string, code = 'FORBIDDEN') {
  return HttpResponse.json(
    {
      type: 'https://platform.seamnex.local/problems/refused',
      title,
      status,
      detail,
      code,
      fieldErrors: [],
      remediation: 'Ask the platform administrator.',
    },
    { status },
  );
}

/**
 * The fixture entry, or a failure that names the missing fixture. Spreading a possibly-absent
 * entry would send `{}` to the screen and turn a fixture mistake into a confusing DOM assertion.
 */
function entryFor(key: string) {
  const entry = findEntry(key);
  if (entry === undefined) throw new Error(`the mock platform has no catalog entry ${key}`);
  return entry;
}

/** Radix activates a tab on pointer-down, not on click. */
async function openTab(name: string | RegExp) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }));
  return screen.findByRole('tabpanel');
}

describe('catalog list filters', () => {
  it('narrows the list by packaging, cluster and search, then widens it again', async () => {
    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    // Packaging alone: all six entries ship a compose file.
    fireEvent.click(await screen.findByRole('button', { name: 'Compose' }));
    expect(await screen.findByText('6 shown')).toBeDefined();

    // The chip states that it is the active filter, not only the rows that changed.
    expect(screen.getByRole('button', { name: 'Compose' }).getAttribute('aria-pressed')).toBe(
      'true',
    );

    // A cluster narrows it further; both filters are carried on the same request.
    fireEvent.change(screen.getByLabelText('Filter by domain cluster'), {
      target: { value: 'Core Operations' },
    });
    expect(await screen.findByText('4 shown')).toBeDefined();

    // Search is debounced, so it is its own request once it settles — and here nothing matches.
    fireEvent.change(screen.getByLabelText('Search catalog'), { target: { value: 'Krayin CRM' } });
    expect(
      await screen.findByText(
        'No entry matches this filter. Clear the filters to see the full catalog.',
      ),
    ).toBeDefined();

    // Clearing the filters puts the full catalog back: the "all" branches are what keep an empty
    // `packaging`/`cluster` parameter out of the query key.
    fireEvent.change(screen.getByLabelText('Search catalog'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'All packaging' }));
    fireEvent.change(screen.getByLabelText('Filter by domain cluster'), {
      target: { value: 'all' },
    });

    expect(await screen.findByText('6 shown')).toBeDefined();
    expect(screen.getByRole('button', { name: 'All packaging' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  /**
   * The filter set used to be component state only: a shared link carried the whole catalog, and a
   * Back step from an entry returned to it. The URL is now the input on mount and the record of what
   * was applied, so both directions are asserted.
   */
  it('opens a catalog that is already filtered by the query string', async () => {
    openAs('R1', '/catalog');
    const url = new URL(window.location.href);
    url.searchParams.set('q', 'Mautic');
    window.history.replaceState({}, '', url);

    render(<App />);

    expect(await screen.findByText('1 shown')).toBeDefined();
    expect((screen.getByLabelText('Search catalog') as HTMLInputElement).value).toBe('Mautic');
  });

  it('writes the applied filters to the URL without dropping the session parameters', async () => {
    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    fireEvent.click(await screen.findByRole('button', { name: 'Compose' }));
    fireEvent.change(screen.getByLabelText('Filter by domain cluster'), {
      target: { value: 'Core Operations' },
    });
    fireEvent.change(screen.getByLabelText('Search catalog'), { target: { value: 'OpenProject' } });

    // The search half lands after the debounce, so the address is read once it settles.
    await waitFor(() => expect(window.location.search).toContain('q=OpenProject'));
    const params = new URLSearchParams(window.location.search);
    expect(params.get('packaging')).toBe('compose');
    expect(params.get('cluster')).toBe('Core Operations');
    // `SessionProvider` reads the same query string; the catalog must not strip `role`.
    expect(params.get('role')).toBe('R1');
  });

  it('clears every filter from the empty state', async () => {
    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    fireEvent.change(screen.getByLabelText('Search catalog'), {
      target: { value: 'nothing-matches' },
    });
    expect(
      await screen.findByText(
        'No entry matches this filter. Clear the filters to see the full catalog.',
      ),
    ).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(await screen.findByText('6 shown')).toBeDefined();
    expect((screen.getByLabelText('Search catalog') as HTMLInputElement).value).toBe('');
  });

  it('names each row action after the product it opens', async () => {
    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    // Six links announced as "Open" do not say where any of them goes.
    const open = await screen.findByRole('link', { name: 'Open Krayin CRM (D01-02)' });
    expect(open.getAttribute('href')).toBe('/catalog/D01-02');
  });

  it('reports a catalog that cannot be read and lists it when the operator retries', async () => {
    let attempts = 0;
    server.use(
      http.get('/api/v1/catalog', () => {
        attempts += 1;
        return attempts === 1
          ? problemResponse(
              403,
              'Browsing the catalog needs a catalog reader',
              'catalog.browse is required.',
            )
          : HttpResponse.json(getState().catalog);
      }),
    );

    openAs('R1', '/catalog');
    render(<App />);

    // The list is the page: a failure that left no data replaces it, and the retry is the only
    // way back without a reload.
    expect(await screen.findByText('Browsing the catalog needs a catalog reader')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Krayin CRM')).toBeDefined();
    expect(attempts).toBe(2);
  });

  it('counts an entry that is not deployed as its own deployment', async () => {
    const entries = getState().catalog.map((entry) =>
      entry.key === 'D01-02' ? { ...entry, primaryInstanceId: null } : entry,
    );
    server.use(http.get('/api/v1/catalog', () => HttpResponse.json(entries)));

    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Krayin CRM');

    // An entry with no instance still owns a deployment slot of its own; without that fallback the
    // header would report the instance ids behind the remaining entries.
    const header = screen.getByText(/\d+ domain entries, \d+ deployments/);
    expect(header.textContent).toContain('6 domain entries');
    expect(header.textContent).toContain('6 deployments');
  });
});

describe('catalog reload receipt', () => {
  it('names every refused file, unapplied artefact and change of a partial reload', async () => {
    server.use(
      http.post('/api/v1/catalog/reload', () =>
        HttpResponse.json({
          reloadedAt: '2026-10-21T09:00:00.000Z',
          revision: 'b40e771',
          entries: 13,
          added: 1,
          changed: 1,
          removed: 0,
          reconciled: [
            { key: 'D03-01', change: 'updated', detail: 'D03-01 httpPort 8080 → 80' },
            { key: 'D04-01', change: 'unchanged', detail: 'D04-01 matches repository revision' },
          ],
          environment: {
            added: 1,
            changed: 1,
            removed: 0,
            refused: [
              {
                key: 'D02-01',
                name: 'MAUTIC_DB_PASSWORD',
                reason: 'a running instance reads the current value',
              },
              { key: 'D07-01', name: null, reason: 'the file declares no variables' },
            ],
            applied: [{ key: 'D09-01', added: 1, changed: 0, removed: 0 }],
          },
          invalid: [
            {
              path: 'catalog/env/D05-01.json',
              scope: 'environment',
              key: 'D05-01',
              reason: 'the file is not parseable JSON',
            },
          ],
        }),
      ),
    );

    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    fireEvent.click(await screen.findByRole('button', { name: 'Reload from repository' }));

    // A refusal is not a success: the title says so instead of claiming the repository reloaded.
    expect(
      await screen.findByText(/Repository reloaded at revision b40e771, with changes refused/),
    ).toBeDefined();

    // Each refused file is named, with and without the variable it was about.
    const receipt = screen.getByText(/Repository reloaded at revision b40e771/).closest('div');
    expect(within(receipt as HTMLElement).getByText(/MAUTIC_DB_PASSWORD/)).toBeDefined();
    expect(
      within(receipt as HTMLElement).getByText(
        /File skipped, nothing was written: the file declares no variables/,
      ),
    ).toBeDefined();

    // An artefact that could not even be read is reported separately from a refusal.
    expect(
      within(receipt as HTMLElement).getByText(
        /Not applied, left as projected: the file is not parseable JSON/,
      ),
    ).toBeDefined();

    // The delta names what moved and what the environment reconciled.
    expect(within(receipt as HTMLElement).getByText('D03-01 httpPort 8080 → 80')).toBeDefined();
    expect(within(receipt as HTMLElement).getByText('updated')).toBeDefined();
    expect(
      within(receipt as HTMLElement).getByText(/environment: 1 added, 0 changed, 0 removed/),
    ).toBeDefined();
    expect(within(receipt as HTMLElement).getByText('env')).toBeDefined();
  });

  /**
   * S-1 / S-2 — the coverage verdict on the receipt.
   *
   * A reload that leaves a declared product undeployable is not a success just because every file it
   * read was well-formed: the receipt has to say how much of the catalogue is documented, which
   * declarations were refused, and what the floor is measured against.
   */
  it('states coverage, the refused declarations and the floor beside the delta', async () => {
    server.use(
      http.post('/api/v1/catalog/reload', () =>
        HttpResponse.json({
          reloadedAt: '2026-10-21T09:00:00.000Z',
          revision: 'f00dc0de',
          entries: 6,
          added: 3,
          changed: 0,
          removed: 0,
          reconciled: [],
          environment: { added: 0, changed: 0, removed: 0, refused: [], applied: [] },
          invalid: [],
          coverage: {
            entries: 6,
            deployments: 5,
            declaredEnvironments: 3,
            documentedEnvironments: 1,
            refused: [{ key: 'D07-01', reason: 'no entry document for the declaration' }],
            byClass: { native: 2, fa_header: 2, fa_delegated: 0, fa_gate: 1 },
            nativeDeployments: 2,
            floor: 6,
            baseline: 12,
            floorMet: false,
            shortfall: 4,
          },
        }),
      ),
    );

    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    fireEvent.click(await screen.findByRole('button', { name: 'Reload from repository' }));

    const receipt = (await screen.findByText(/Repository reloaded at revision f00dc0de/)).closest(
      'div',
    );
    const scope = receipt as HTMLElement;
    expect(within(scope).getByText('3 declared')).toBeDefined();
    expect(within(scope).getByText('1 documented')).toBeDefined();
    expect(within(scope).getByText('1 refused')).toBeDefined();
    // The floor is stated against the entries, not hidden on another screen.
    expect(within(scope).getByText('2 native of 6 required')).toBeDefined();
    expect(within(scope).getByText(/5 deployments, shared instances counted once/)).toBeDefined();
    // The refused declaration is named with its remedy rather than counted.
    expect(within(scope).getByText('entry document missing')).toBeDefined();
    expect(within(scope).getByText(/Refused: no entry document for the declaration/)).toBeDefined();
  });

  it('says nothing moved when the projection already matched the revision', async () => {
    // An older API omits the environment half entirely; the receipt must still read as a success
    // rather than printing "Environment: undefined added".
    server.use(
      http.post('/api/v1/catalog/reload', () =>
        HttpResponse.json({
          reloadedAt: '2026-10-21T09:00:00.000Z',
          revision: 'c0ffee1',
          entries: 13,
          added: 0,
          changed: 0,
          removed: 0,
          reconciled: [
            { key: 'D01-02', change: 'unchanged', detail: 'D01-02 matches repository revision' },
          ],
        }),
      ),
    );

    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    fireEvent.click(await screen.findByRole('button', { name: 'Reload from repository' }));

    expect(await screen.findByText(/Repository reloaded at revision c0ffee1/)).toBeDefined();
    expect(
      screen.getByText(
        /No drift: every entry and environment schema already matched this revision/,
      ),
    ).toBeDefined();
    expect(screen.queryByText(/Environment: \d+ added/)).toBeNull();
  });

  it('keeps the action unavailable while the reload is in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('/api/v1/catalog/reload', async () => {
        await gate;
        return HttpResponse.json({
          reloadedAt: '2026-10-21T09:00:00.000Z',
          revision: 'd1e2f30',
          entries: 13,
          added: 0,
          changed: 0,
          removed: 0,
          reconciled: [],
          environment: { added: 0, changed: 0, removed: 0, refused: [], applied: [] },
          invalid: [],
        });
      }),
    );

    openAs('R1', '/catalog');
    render(<App />);
    await screen.findByText('Domain catalog');

    fireEvent.click(await screen.findByRole('button', { name: 'Reload from repository' }));

    // A second click would start a second reconciliation against the same working tree.
    const pending = await screen.findByRole('button', { name: 'Reloading…' });
    expect(pending.hasAttribute('disabled')).toBe(true);

    release();
    expect(await screen.findByText(/Repository reloaded at revision d1e2f30/)).toBeDefined();
  });
});

describe('catalog entry actions', () => {
  it('keeps prefetch and deploy to the platform administrator', async () => {
    openAs('R2', '/catalog/D01-02');
    render(<App />);

    await screen.findByRole('heading', { name: /Krayin CRM/ });

    // Preparing the images consumes host bandwidth, CPU and disk, so a scoped reader is told who
    // may run it.
    const prefetch = await screen.findByRole('button', { name: /Prefetch images/ });
    expect(prefetch.hasAttribute('disabled')).toBe(true);
    expect(prefetch.getAttribute('title')).toMatch(/R1 prepares images/);

    // No deploy link either: the badge states the rule instead of an action that would be refused.
    expect(screen.queryByRole('link', { name: /Deploy/ })).toBeNull();
    expect(screen.getByText('deploy: platform administrator')).toBeDefined();
  });

  it('says the images are being prepared before the API answers', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('/api/v1/catalog/D01-02/prefetch', async () => {
        await gate;
        return HttpResponse.json({
          jobId: 'job-prefetch-d1',
          links: {
            self: '/api/v1/jobs/job-prefetch-d1',
            logs: '/api/v1/jobs/job-prefetch-d1/logs',
          },
        });
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    fireEvent.click(await screen.findByRole('button', { name: /Prefetch images/ }));

    const pending = await screen.findByRole('button', { name: 'Starting…' });
    expect(pending.hasAttribute('disabled')).toBe(true);

    release();
    expect(await screen.findByText(/Preparing the images for D01-02/)).toBeDefined();
  });

  it('reports a prefetch that the API refused', async () => {
    server.use(
      http.post('/api/v1/catalog/D01-02/prefetch', () =>
        problemResponse(
          403,
          'Pulling images needs the platform administrator',
          'metadata.manage is required.',
        ),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    fireEvent.click(await screen.findByRole('button', { name: /Prefetch images/ }));

    // A refused pull must not look like a pull that started.
    expect(
      await screen.findByText('Pulling images needs the platform administrator'),
    ).toBeDefined();
    expect(screen.queryByText(/Preparing the images for D01-02/)).toBeNull();
  });

  it('will not record a verification that changes nothing', async () => {
    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    // FR-2.15: re-submitting the facts already on file would restart the review clock on nothing.
    const submit = await screen.findByRole('button', { name: /Record verified review/ });
    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(
      screen.getByText('Change at least one fact before recording a verification.'),
    ).toBeDefined();
  });

  it('records only the facts that changed', async () => {
    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    fireEvent.change(screen.getByLabelText(/Session maximum/), { target: { value: '481' } });
    fireEvent.click(await screen.findByRole('button', { name: /Record verified review/ }));

    // The receipt names what was verified, so a review is auditable from the screen.
    expect(await screen.findByText(/Verified: Session maximum/)).toBeDefined();
  });

  it('names the reviewer instead of showing their subject id in the receipt', async () => {
    server.use(
      http.patch('/api/v1/catalog/D01-02/integration-metadata', () => {
        const entry = entryFor('D01-02');
        // An older API stored the actor's subject id; the screen must not print a UUID as a person.
        return HttpResponse.json({
          ...entry,
          integration: { ...entry.integration, verifiedBy: 'usr-r1-platform-admin' },
        });
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    fireEvent.change(screen.getByLabelText(/Session maximum/), { target: { value: '481' } });
    fireEvent.click(await screen.findByRole('button', { name: /Record verified review/ }));

    expect(await screen.findByText(/Review recorded by Platform Administrator/)).toBeDefined();
    expect(screen.queryByText(/Review recorded by usr-r1-platform-admin/)).toBeNull();
  });

  it('reports a review that the API refused', async () => {
    server.use(
      http.patch('/api/v1/catalog/D01-02/integration-metadata', () =>
        problemResponse(
          403,
          'Recording a review needs metadata.manage',
          'A scoped grant may not record a verification.',
        ),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    fireEvent.change(screen.getByLabelText(/Session maximum/), { target: { value: '481' } });
    fireEvent.click(await screen.findByRole('button', { name: /Record verified review/ }));

    expect(await screen.findByText('Recording a review needs metadata.manage')).toBeDefined();
    expect(screen.queryByText(/metadata verified/)).toBeNull();
  });

  it('says the review is being recorded while the call is in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.patch('/api/v1/catalog/D01-02/integration-metadata', async () => {
        await gate;
        return HttpResponse.json(entryFor('D01-02'));
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    fireEvent.change(screen.getByLabelText(/Session maximum/), { target: { value: '481' } });
    fireEvent.click(await screen.findByRole('button', { name: /Record verified review/ }));

    const pending = await screen.findByRole('button', { name: 'Recording…' });
    expect(pending.hasAttribute('disabled')).toBe(true);

    release();
    expect(await screen.findByText('D01-02 metadata verified')).toBeDefined();
  });

  it('keeps the cached entry and offers a retry when a re-read fails', async () => {
    const entry = entryFor('D01-02');
    let rereadFails = false;
    server.use(
      http.get('/api/v1/catalog/D01-02', () =>
        rereadFails
          ? problemResponse(
              403,
              'Reading the entry needs catalog.read_metadata',
              'Re-read refused.',
            )
          : HttpResponse.json(entry),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    // Recording a review invalidates the entry, so the next read is the one that fails.
    rereadFails = true;
    fireEvent.change(screen.getByLabelText(/Session maximum/), { target: { value: '481' } });
    fireEvent.click(await screen.findByRole('button', { name: /Record verified review/ }));

    expect(await screen.findByText('Showing the last data that loaded')).toBeDefined();
    // The cached detail surface stays: a failed *refetch* is not an empty entry.
    expect(screen.getByRole('heading', { name: /Krayin CRM/ })).toBeDefined();
    expect(screen.getByText('Re-read refused.')).toBeDefined();

    rereadFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(screen.queryByText('Showing the last data that loaded')).toBeNull());
  });

  it('retries an entry that could not be read at all', async () => {
    let attempts = 0;
    server.use(
      http.get('/api/v1/catalog/D01-02', () => {
        attempts += 1;
        return attempts === 1
          ? problemResponse(403, 'Reading the entry needs catalog.read_metadata', 'No read scope.')
          : HttpResponse.json(entryFor('D01-02'));
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);

    // Nothing is cached, so the whole screen is a gate — and the gate's retry is the way back.
    expect(await screen.findByText('No read scope.')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('heading', { name: /Krayin CRM/ })).toBeDefined();
    expect(attempts).toBe(2);
  });

  it('says an entry has no deployment, no dependencies and a digest nothing can pin', async () => {
    server.use(
      http.get('/api/v1/catalog/D01-02', () =>
        HttpResponse.json({
          ...entryFor('D01-02'),
          primaryInstanceId: null,
          dependencies: [],
          imageDigest: 'sha256:9c1f4a7e2b',
        }),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    // "Not deployed" and "None" are statements, not blanks: an empty cell reads as unknown.
    expect(await screen.findByText('Not deployed')).toBeDefined();
    expect(screen.getByText('None')).toBeDefined();
    // A digest that is not a sha256 of 64 hex characters can never match a registry manifest.
    expect(screen.getByText(/Not a sha256:<64 hex> digest/)).toBeDefined();
    expect(screen.queryByText(/The tag is for humans/)).toBeNull();
  });

  it('confirms a digest that a deployment can actually pin', async () => {
    // The fixtures carry a synthetic digest, so the other side of the FR-1.5 check needs a real
    // one: without it the screen would never state that the pin is what a deployment resolves.
    const pinned = `sha256:${'a1'.repeat(32)}`;
    server.use(
      http.get('/api/v1/catalog/D01-02', () =>
        HttpResponse.json({ ...entryFor('D01-02'), imageDigest: pinned }),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    expect(await screen.findByText(/The tag is for humans/)).toBeDefined();
    expect(screen.getByText(pinned)).toBeDefined();
  });

  it('names the entry it shares a deployment with', async () => {
    openAs('R1', '/catalog/D06-01');
    render(<App />);
    await screen.findByRole('heading', { name: /ERPNext/ });

    // D06-01 still declares D05-01 as sharing its deployment, even though D05-01 has no record.
    expect(await screen.findByText('D05-01')).toBeDefined();
  });

  it('states the upstream release it is behind and the open advisory', async () => {
    server.use(
      http.get('/api/v1/catalog/D01-02', () => {
        const entry = entryFor('D01-02');
        return HttpResponse.json({
          ...entry,
          upstream: { ...entry.upstream, advisory: 'GHSA-2026-0001-2f7c-9a11' },
        });
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    expect(await screen.findByText('2.2.8 (update available)')).toBeDefined();
    expect(screen.getByText(/GHSA-/)).toBeDefined();
    expect(screen.getByText(/Tracked in the patch register/)).toBeDefined();
  });

  it('warns before a granularity change makes the entry write-ineligible', async () => {
    server.use(
      http.get('/api/v1/catalog/D01-02', () => {
        const entry = entryFor('D01-02');
        return HttpResponse.json({
          ...entry,
          integration: { ...entry.integration, credentialGranularity: 'scoped' },
        });
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const select = (await screen.findByLabelText('Credential granularity')) as HTMLSelectElement;
    expect(select.value).toBe('scoped');

    fireEvent.change(select, { target: { value: 'none' } });

    // The verdict, not the label: the operator sees the consequence before submitting.
    expect(await screen.findByText('What this granularity costs')).toBeDefined();
    expect(screen.getAllByText('write-ineligible').length).toBeGreaterThan(0);
    expect(screen.getAllByText('workflow-ineligible').length).toBeGreaterThan(0);
    // The receipt names the fact that would be written, so the button is not a blind action.
    expect(screen.getByText(/Recording: Credential granularity/)).toBeDefined();

    // Back to the recorded value and the draft is no longer a pending change.
    fireEvent.change(select, { target: { value: 'scoped' } });

    await waitFor(() => expect(screen.queryByText(/Recording: Credential granularity/)).toBeNull());
    expect(screen.queryByText('What this granularity costs')).toBeNull();
  });
});

describe('integration metadata tab', () => {
  it('flags an overdue review and a product that cannot support single logout', async () => {
    server.use(
      http.get('/api/v1/catalog/D02-01', () => {
        const entry = entryFor('D02-01');
        return HttpResponse.json({
          ...entry,
          integration: { ...entry.integration, stale: true },
        });
      }),
    );

    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Integration metadata');

    expect(await within(panel).findByText('Metadata review is overdue')).toBeDefined();
    expect(within(panel).getByText('Not supported')).toBeDefined();
  });

  it('falls back to the raw identifier for a trigger the label map does not know', async () => {
    const entry = entryFor('D01-02');
    server.use(
      http.get('/api/v1/catalog/D01-02', () =>
        HttpResponse.json({
          ...entry,
          integration: {
            ...entry.integration,
            eventModes: [{ mode: 'none', label: 'Nothing is published' }],
          },
        }),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const panel = await openTab('Integration metadata');

    // `none` is a declared mode with no label; printing nothing would hide the declaration.
    expect(await within(panel).findByText('none')).toBeDefined();
    expect(within(panel).getByText('Nothing is published')).toBeDefined();
  });

  it('says an entry with no event mechanism would fall back to polling', async () => {
    const entry = entryFor('D01-02');
    server.use(
      http.get('/api/v1/catalog/D01-02', () =>
        HttpResponse.json({
          ...entry,
          integration: { ...entry.integration, eventModes: [] },
        }),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const panel = await openTab('Integration metadata');

    expect(
      await within(panel).findByText(
        /This entry declares no event mechanism; workflows would fall back to polling/,
      ),
    ).toBeDefined();
  });

  it('says a write-ineligible entry may still be read from', async () => {
    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Integration metadata');

    // `account` granularity: writes are refused, reads are not — the screen used to say nothing.
    expect(
      await within(panel).findByText('Write workflows are ineligible for this entry'),
    ).toBeDefined();
    expect(within(panel).getByText(/Workflows may still read from it/)).toBeDefined();
  });

  it('says no workflow of any kind may target an entry with no credential to broker', async () => {
    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const panel = await openTab('Integration metadata');

    expect(
      await within(panel).findByText('Write workflows are ineligible for this entry'),
    ).toBeDefined();
    expect(within(panel).getByText(/No workflow of any kind may target it/)).toBeDefined();
  });
});

describe('environment schema tab', () => {
  it('names the repository revision the declaration was projected from', async () => {
    server.use(
      http.get('/api/v1/catalog/D01-02/env-schema', () =>
        HttpResponse.json([
          {
            name: 'SMTP_HOST',
            purpose: 'Outbound mail relay used for notifications and password resets.',
            type: 'string',
            required: true,
            defaultValue: 'smtp.seamnex.local',
            constraint: 'hostname or IP',
            conditional: null,
            secret: false,
            overrideCeiling: 'profile_only',
            revision: 'a91f0c4f6d2e7b19',
          },
        ]),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const panel = await openTab(/Environment schema/);

    // "What is declared" without "where from" leaves the operator guessing whether a reload ran.
    expect(await within(panel).findByText(/projected from revision a91f0c4f6d2/)).toBeDefined();
  });

  it('says the entry declares no variables at all', async () => {
    server.use(http.get('/api/v1/catalog/D01-02/env-schema', () => HttpResponse.json([])));

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const panel = await openTab(/Environment schema/);

    expect(await within(panel).findByText('No declared variables')).toBeDefined();
    // With nothing declared there is no file to name, so the provenance line is not rendered.
    expect(within(panel).queryByText(/Declared in/)).toBeNull();
  });

  it('reports a schema that cannot be read and lists it when the operator retries', async () => {
    // Kept failing until the operator retries: the loader answers 5xx, which the query retries
    // on its own, so a one-shot failure would be recovered without the retry being involved.
    let failing = true;
    server.use(
      http.get('/api/v1/catalog/D01-02/env-schema', () =>
        failing
          ? problemResponse(
              503,
              'The environment schema could not be projected',
              'The loader crashed.',
              'INTERNAL',
            )
          : HttpResponse.json([
              {
                name: 'SMTP_HOST',
                purpose: 'Outbound mail relay used for notifications and password resets.',
                type: 'string',
                required: true,
                defaultValue: 'smtp.seamnex.local',
                constraint: 'hostname or IP',
                conditional: null,
                secret: false,
                overrideCeiling: 'profile_only',
              },
            ]),
      ),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const panel = await openTab(/Environment schema/);

    expect(
      await within(panel).findByText('The environment schema could not be projected'),
    ).toBeDefined();

    failing = false;
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry' }));

    expect(await within(panel).findByText('SMTP_HOST')).toBeDefined();
  });
});

describe('scaffold draft tab', () => {
  it('says the confirmation is in flight and hides the action meanwhile', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Confirming invalidates the whole `catalog` key space, so the draft is re-read afterwards:
    // the handler has to report the approval or the refetch would undo it on screen.
    let confirmed = false;
    server.use(
      http.get('/api/v1/catalog/D02-01', () =>
        HttpResponse.json({ ...entryFor('D02-01'), packaging: 'none' }),
      ),
      http.get('/api/v1/catalog/D02-01/scaffold', () =>
        HttpResponse.json({
          ...scaffoldFor('D02-01'),
          approvedBy: confirmed ? 'Platform Administrator' : null,
        }),
      ),
      http.post('/api/v1/catalog/D02-01/scaffold/:draftId/confirm', async () => {
        await gate;
        confirmed = true;
        return HttpResponse.json({
          ...scaffoldFor('D02-01'),
          approvedBy: 'Platform Administrator',
        });
      }),
    );

    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Scaffold draft');
    fireEvent.click(await within(panel).findByRole('button', { name: /Confirm artefacts/ }));

    // A second confirmation would commit a second time against the same draft.
    const pending = await within(panel).findByRole('button', { name: 'Confirming…' });
    expect(pending.hasAttribute('disabled')).toBe(true);

    release();
    // The confirmed draft replaces the cached one, so the action and the "pending review" copy
    // both go: the button existing still would mean the confirmation did not land.
    expect(await within(panel).findByText(/Approved by Platform Administrator/)).toBeDefined();
    expect(within(panel).queryByRole('button', { name: /Confirm/ })).toBeNull();
  });

  it('reports a confirmation the API refused and leaves the action available', async () => {
    server.use(
      http.get('/api/v1/catalog/D02-01', () =>
        HttpResponse.json({ ...entryFor('D02-01'), packaging: 'none' }),
      ),
      http.get('/api/v1/catalog/D02-01/scaffold', () =>
        HttpResponse.json({ ...scaffoldFor('D02-01'), approvedBy: null }),
      ),
      http.post('/api/v1/catalog/D02-01/scaffold/:draftId/confirm', () =>
        problemResponse(
          403,
          'Confirming a draft needs the platform administrator',
          'Only R1 may commit generated artefacts.',
        ),
      ),
    );

    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Scaffold draft');
    fireEvent.click(await within(panel).findByRole('button', { name: /Confirm artefacts/ }));

    // A refused confirmation is shown in place, and the draft stays pending so it can be repeated
    // once the grant exists — hiding the button would strand the entry without a path forward.
    expect(
      await within(panel).findByText('Confirming a draft needs the platform administrator'),
    ).toBeDefined();
    expect(within(panel).getByRole('button', { name: /Confirm artefacts/ })).toBeDefined();
  });

  it('reports a draft that carries no diagnostics of its own', async () => {
    server.use(
      http.get('/api/v1/catalog/D02-01', () =>
        HttpResponse.json({ ...entryFor('D02-01'), packaging: 'none' }),
      ),
      http.get('/api/v1/catalog/D02-01/scaffold', () =>
        HttpResponse.json({ ...scaffoldFor('D02-01'), diagnostics: [] }),
      ),
    );

    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Scaffold draft');

    // Absence of results is not a pass: the copy says why the list is empty.
    expect(
      await within(panel).findByText(/No diagnostics are recorded on the draft/),
    ).toBeDefined();
  });

  it('reports a draft whose own check failed', async () => {
    server.use(
      http.get('/api/v1/catalog/D02-01', () =>
        HttpResponse.json({ ...entryFor('D02-01'), packaging: 'none' }),
      ),
      http.get('/api/v1/catalog/D02-01/scaffold', () =>
        HttpResponse.json({
          ...scaffoldFor('D02-01'),
          diagnostics: [
            {
              id: 'health',
              label: 'Health check present',
              state: 'fail',
              detail: 'No health check is declared for the `web` service.',
              remediation: null,
            },
          ],
        }),
      ),
    );

    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Scaffold draft');

    expect(await within(panel).findByText('fail')).toBeDefined();
    expect(
      within(panel).getByText('No health check is declared for the `web` service.'),
    ).toBeDefined();
  });

  it('reports a draft that cannot be read and shows it when the operator retries', async () => {
    let attempts = 0;
    server.use(
      http.get('/api/v1/catalog/D02-01', () =>
        HttpResponse.json({ ...entryFor('D02-01'), packaging: 'none' }),
      ),
      http.get('/api/v1/catalog/D02-01/scaffold', () => {
        attempts += 1;
        return attempts === 1
          ? problemResponse(
              404,
              'No scaffold draft for this entry',
              'The draft was pruned.',
              'SCAFFOLD_NOT_FOUND',
            )
          : HttpResponse.json(scaffoldFor('D02-01'));
      }),
    );

    openAs('R1', '/catalog/D02-01');
    render(<App />);
    await screen.findByRole('heading', { name: /Mautic/ });

    const panel = await openTab('Scaffold draft');

    expect(await within(panel).findByText('The draft was pruned.')).toBeDefined();

    fireEvent.click(within(panel).getByRole('button', { name: 'Retry' }));

    expect(await within(panel).findByText('Generated artefacts')).toBeDefined();
  });
});

/**
 * FR-1.9 — the per-volume quota is the number a deployment is refused against, so the two shapes an
 * entry can take here are the two the screen has to keep apart: nothing declared at all, and a total
 * that exceeds the disk reservation. The second used to be rendered as quietly as any other figure,
 * which is how "declared 40 GB on a 20 GB shape" reached a pre-flight refusal with no warning.
 */
describe('entry detail and its volume declaration', () => {
  it('says an entry declares no data volume instead of showing an empty list', async () => {
    server.use(
      http.get('/api/v1/catalog/D01-02', () => {
        const entry = entryFor('D01-02');
        return HttpResponse.json({ ...entry, volumes: [] });
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    expect(
      screen.getByText('This entry declares no data volume, so a backup holds the database only.'),
    ).toBeDefined();
    // A `0 B of 12 GB reserved` total would read as a shape with room to spare; nothing is claimed.
    expect(screen.queryByText('Declared total')).toBeNull();
  });

  it('marks a declared volume total above the disk reservation as the refusal it is', async () => {
    server.use(
      http.get('/api/v1/catalog/D01-02', () => {
        const entry = entryFor('D01-02');
        return HttpResponse.json({
          ...entry,
          volumes: [{ name: 'app-data', mountPath: '/var/www/html/data', quotaMb: 40_960 }],
        });
      }),
    );

    openAs('R1', '/catalog/D01-02');
    render(<App />);
    await screen.findByRole('heading', { name: /Krayin CRM/ });

    const declared = screen.getByText('Declared total').closest('li');
    const total = declared?.querySelector('span.font-mono');
    // 40 GB declared against a 12 GB shape: the pre-flight refuses this, so the total carries the
    // refusal colour rather than the muted grey of every other figure on the panel.
    expect(total?.textContent).toBe('40.0 GB of 12.0 GB reserved');
    expect(total?.className).toContain('text-danger');
    // The colour is not the whole message: the panel states the refusal and what clears it, so the
    // operator does not learn it from the deploy wizard.
    expect(screen.getByText('Volumes exceed the disk reservation')).toBeDefined();
    expect(screen.getByText(/A deployment is refused until a quota is reduced/)).toBeDefined();
  });

  it('offers a way back to the catalog from an entry that does not exist', async () => {
    server.use(
      http.get('/api/v1/catalog/D99-99', () =>
        problemResponse(
          404,
          'The resource does not exist',
          'No catalog entry D99-99.',
          'NOT_FOUND',
        ),
      ),
    );

    openAs('R1', '/catalog/D99-99');
    render(<App />);

    // Retry on a key that does not exist is a dead end; the error branch keeps the way back.
    const back = await screen.findByRole('link', { name: 'Back to catalog' });
    expect(back.getAttribute('href')).toBe('/catalog');
  });
});
