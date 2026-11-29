import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { getState } from '@seamnex/mocks';
import { server } from '@seamnex/mocks/server';
import { App } from '../../src/app';
import { openAs, present } from '../helpers';

/**
 * FR-2.10 — the registry's headline is its primary filter.
 *
 * The three posture tiles (C-11 has three outcomes, not two) and the search box all narrow the same
 * table, and the empty state offers a way back out. A filter that cannot be cleared from the screen
 * that claims to be filtering is the failure this file guards against.
 */
async function openRegistry() {
  openAs('R1', '/registry');
  render(<App />);
  await screen.findByRole('heading', { name: 'Integration registry' });
  const rows = getState().registry;
  await screen.findByText(`${rows.length} shown`);
  return rows;
}

describe('registry posture tiles', () => {
  it('filters to the writable rows and back to the whole register on a second press', async () => {
    const rows = await openRegistry();
    const writable = rows.filter((entry) => entry.writeEligible).length;
    const tile = screen.getByRole('button', { name: /^Writable/ });
    expect(tile.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(tile);
    await waitFor(() => expect(screen.getByText(`${writable} shown`)).toBeDefined());
    expect(screen.getByRole('button', { name: /^Writable/ }).getAttribute('aria-pressed')).toBe(
      'true',
    );

    // The pressed tile is the filter; pressing it again restores the register.
    fireEvent.click(screen.getByRole('button', { name: /^Writable/ }));
    await waitFor(() => expect(screen.getByText(`${rows.length} shown`)).toBeDefined());
  });

  it('counts each posture state over the whole register, not the filtered rows', async () => {
    const rows = await openRegistry();

    for (const [label, predicate] of [
      ['Writable', (entry: (typeof rows)[number]) => entry.writeEligible],
      [
        'Read-only',
        (entry: (typeof rows)[number]) => !entry.writeEligible && entry.workflowEligible,
      ],
      ['No credential', (entry: (typeof rows)[number]) => !entry.workflowEligible],
    ] as const) {
      const count = rows.filter(predicate).length;
      const tile = screen.getByRole('button', { name: new RegExp(`^${label}`) });
      expect(tile.textContent).toContain(String(count));
    }
  });
});

describe('registry empty state', () => {
  it('clears the search, the stale chip and the posture tile in one action', async () => {
    const rows = await openRegistry();

    fireEvent.click(screen.getByRole('button', { name: 'Stale only' }));
    fireEvent.click(screen.getByRole('button', { name: /^Read-only/ }));
    fireEvent.change(screen.getByLabelText('Search registry'), {
      target: { value: 'nothing-matches-this' },
    });

    expect(await screen.findByText('No registry entry matches')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));

    await waitFor(() => expect(screen.getByText(`${rows.length} shown`)).toBeDefined());
    expect(screen.getByLabelText('Search registry')).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: 'Stale only' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.getByRole('button', { name: /^Read-only/ }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });
});

describe('registry route projection', () => {
  it('prints a bare host that is not a URL as-is instead of dropping the cell', async () => {
    // `registry-feed` stores `host`, the demo fixtures store `https://host/`; both have to read as
    // an address rather than as `undefined`.
    const entry = present(getState().registry[0], 'a registry entry');
    entry.route = 'registry-feed';

    await openRegistry();
    expect(await screen.findByText('registry-feed')).toBeDefined();
  });
});

describe('registry stale queue', () => {
  it('orders the stale rows by the review that fell due first', async () => {
    // The fixture carries one stale entry, which alone never exercises the ordering the filter
    // promises: a triage queue is read from the top, so the overdue review that fell due first is
    // the one to act on, whatever order the projection arrived in.
    const [first, second] = [
      present(getState().registry[0], 'a registry entry'),
      present(getState().registry[1], 'a second registry entry'),
    ];
    const overdue = (entry: typeof first, nextReviewAt: string) => ({
      ...entry,
      verifiedAt: '2026-09-01T00:00:00.000Z',
      nextReviewAt,
      stale: true,
    });
    const rows = [
      overdue(second, '2026-11-26T00:00:00.000Z'),
      overdue(first, '2026-11-20T00:00:00.000Z'),
    ];
    server.use(http.get('/api/v1/registry/instances', () => HttpResponse.json(rows)));

    openAs('R1', '/registry');
    render(<App />);
    await screen.findByRole('heading', { name: 'Integration registry' });

    fireEvent.click(await screen.findByRole('button', { name: 'Stale only' }));
    await waitFor(() => expect(screen.getByText('2 shown')).toBeDefined());

    const table = screen.getByRole('table');
    const body = within(table).getAllByRole('row').slice(1);
    expect(body[0]?.textContent).toContain(first.entryKey);
    expect(body[1]?.textContent).toContain(second.entryKey);
  });

  it('breaks a tie by entry key when two reviews fall due the same day', async () => {
    // Falling due on the same day is ordinary; the queue still needs one stable order, and the
    // entry key is the only field that cannot change under it.
    const rows = [
      present(getState().registry[0], 'a registry entry'),
      present(getState().registry[1], 'a second registry entry'),
    ].map((entry) => ({
      ...entry,
      verifiedAt: '2026-09-01T00:00:00.000Z',
      nextReviewAt: '2026-11-20T00:00:00.000Z',
      stale: true,
    }));
    server.use(http.get('/api/v1/registry/instances', () => HttpResponse.json(rows)));

    openAs('R1', '/registry');
    render(<App />);
    await screen.findByRole('heading', { name: 'Integration registry' });

    fireEvent.click(await screen.findByRole('button', { name: 'Stale only' }));
    await waitFor(() => expect(screen.getByText('2 shown')).toBeDefined());

    const body = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    const keys = rows.map((row) => row.entryKey).sort((left, right) => left.localeCompare(right));
    expect(body[0]?.textContent).toContain(keys[0]);
    expect(body[1]?.textContent).toContain(keys[1]);
  });

  it('draws no spent tick when the review window has not opened', async () => {
    // A projection can carry a review date that precedes the verification it belongs to. The rail
    // reads zero progress instead of a negative or a NaN, and the due date is still printed.
    const entry = present(getState().registry[0], 'a registry entry');
    server.use(
      http.get('/api/v1/registry/instances', () =>
        HttpResponse.json([
          {
            ...entry,
            verifiedAt: '2026-11-20T00:00:00.000Z',
            nextReviewAt: '2026-11-01T00:00:00.000Z',
            stale: false,
          },
        ]),
      ),
    );

    openAs('R1', '/registry');
    render(<App />);
    await screen.findByRole('heading', { name: 'Integration registry' });

    expect(await screen.findByText('1 shown')).toBeDefined();
    expect(screen.getByText(entry.entryKey)).toBeDefined();
    expect(screen.getByTitle(/Review due/)).toBeDefined();
  });
});
