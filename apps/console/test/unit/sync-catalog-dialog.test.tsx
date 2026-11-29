import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@seamnex/api-client';
import type { CatalogRepositoryView, ProblemDetail } from '@seamnex/domain';
import { SyncCatalogDialog } from '../../src/features/catalog/SyncCatalogDialog';
import { present } from '../helpers';

/**
 * ADR-BE-42 §10.4 — the sync dialog's contract with the operator, driven directly.
 *
 * The route-level suite (`test/integration/catalog-sync.test.tsx`) proves that a sync can be started
 * and that a refusal is reported. What it cannot present is a repository view the fixture never
 * holds — a source with no default ref, or with no host at all (AC-22, the air-gapped
 * configuration) — so the component is mounted here with the state under test and the mutation
 * stubbed. Every case is about the confirmation gate: a sync can remove entries, so the action must
 * stay withheld until the operator has accepted that, and the dialog must never invent a ref, a
 * commit or a repair it does not have.
 */

type SyncMutation = Parameters<typeof SyncCatalogDialog>[0]['sync'];
type MutateOptions = { onSuccess?: () => void };

/**
 * Only the four members the dialog reads. The rest of the mutation result is the hook's business, so
 * the stub is cast rather than rebuilt — a hand-written mock of the query observer would pin the
 * dialog to react-query's internals instead of to the four values it actually consumes.
 */
function makeSync() {
  return {
    mutate: vi.fn<(variables: { ref: string }, options?: MutateOptions) => void>(),
    reset: vi.fn<() => void>(),
    isPending: false,
    error: null as unknown,
  };
}

type SyncStub = ReturnType<typeof makeSync>;

const asMutation = (sync: SyncStub): SyncMutation => sync as unknown as SyncMutation;

function repositoryView(overrides: Partial<CatalogRepositoryView> = {}): CatalogRepositoryView {
  return {
    revision: 'c47a1e0d9b7f2c53a1e8d4b6f0a2c9e7d5b3f1a8',
    source: {
      configured: true,
      host: 'github.com/orbivort/seamnex-catalog',
      ref: 'catalog-2026.11.0',
    },
    commit: {
      sha: 'c47a1e0d9b7f2c53a1e8d4b6f0a2c9e7d5b3f1a8',
      actor: 'marta.nowak',
      message: 'catalog sync catalog-2026.11.0',
      recordedAt: '2026-11-25T09:30:00.000Z',
    },
    staged: null,
    ...overrides,
  };
}

/** A refusal that carries the git tail in `detail`, the way the sync endpoint reports one. */
function refused(overrides: Partial<ProblemDetail> = {}): ApiError {
  return new ApiError({
    type: 'https://platform.seamnex.local/problems/source-ref-not-found',
    title: 'The source has no such tag',
    status: 404,
    detail: 'fatal: remote error: upload-pack: not our ref refs/tags/catalog-2026.10.9',
    code: 'SOURCE_REF_NOT_FOUND',
    fieldErrors: [],
    remediation: 'Use catalog-2026.11.0, or name a tag that exists in the mirror.',
    ...overrides,
  });
}

/** The page owns `open`, so the harness honours the close request to make reopening reachable. */
function Harness({
  repository,
  sync,
  onSynced,
}: {
  repository: CatalogRepositoryView;
  sync: SyncMutation;
  onSynced: () => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen catalogue sync
      </button>
      <SyncCatalogDialog
        open={open}
        onOpenChange={setOpen}
        repository={repository}
        sync={sync}
        onSynced={onSynced}
      />
    </>
  );
}

function mount({
  repository = repositoryView(),
  sync = makeSync(),
  onSynced = vi.fn<() => void>(),
}: {
  repository?: CatalogRepositoryView;
  sync?: SyncStub;
  onSynced?: () => void;
} = {}) {
  const view = render(
    <Harness repository={repository} sync={asMutation(sync)} onSynced={onSynced} />,
  );
  return { ...view, sync, onSynced };
}

const refField = () => screen.getByLabelText(/Tag or commit/i);
const acknowledge = () =>
  screen.getByRole('checkbox', { name: /I understand a sync can remove entries/i });
const syncNow = () => screen.getByRole('button', { name: 'Sync now' });
const close = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
};
const reopen = () => fireEvent.click(screen.getByRole('button', { name: 'Reopen catalogue sync' }));

describe('SyncCatalogDialog', () => {
  it('seeds the ref from the source and links the host it will fetch from', () => {
    mount();

    expect(refField()).toHaveProperty('value', 'catalog-2026.11.0');
    // `host` never carries a scheme (ADR-BE-42 §10.3), so this link is the only place one is added —
    // and it points at deployment configuration, never at a host or URL the operator typed.
    const link = screen.getByRole('link', { name: 'github.com/orbivort/seamnex-catalog' });
    expect(link.getAttribute('href')).toBe('https://github.com/orbivort/seamnex-catalog');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer noopener');
  });

  it('leaves the field empty and withholds the action when the source declares no default ref', () => {
    mount({
      repository: repositoryView({
        source: {
          configured: true,
          host: 'github.com/orbivort/seamnex-catalog',
          ref: null,
        },
      }),
    });

    // The dialog does not fall back to the recorded commit or to a made-up tag: the ref is the
    // operator's decision, and the server refuses an empty one with SOURCE_REF_REQUIRED.
    expect(refField()).toHaveProperty('value', '');
    fireEvent.click(acknowledge());
    expect(syncNow().hasAttribute('disabled')).toBe(true);
  });

  it('discards an unsent ref and the acknowledgement when it reopens', async () => {
    const { rerender, sync, onSynced } = mount();
    fireEvent.change(refField(), { target: { value: 'catalog-2026.10.4' } });
    fireEvent.click(acknowledge());
    expect(syncNow().hasAttribute('disabled')).toBe(false);

    await close();
    // Nothing was refused, so there is no error to clear — only the acknowledgement and the field.
    expect(sync.reset).not.toHaveBeenCalled();

    rerender(
      <Harness
        repository={repositoryView({
          source: {
            configured: true,
            host: 'github.com/orbivort/seamnex-catalog',
            ref: null,
          },
        })}
        sync={asMutation(sync)}
        onSynced={onSynced}
      />,
    );
    reopen();

    // A ref typed for the last attempt is not carried over, and the agreement has to be given again:
    // the tree may have moved on, and the removal the operator accepted may be a different one.
    expect(refField()).toHaveProperty('value', '');
    expect(acknowledge()).toHaveProperty('checked', false);
    expect(syncNow().hasAttribute('disabled')).toBe(true);
  });

  it('says the source is not configured rather than linking a host it does not have', () => {
    mount({
      repository: repositoryView({
        source: { configured: false, host: null, ref: null },
      }),
    });

    expect(screen.getByText(/Source not configured/)).toBeDefined();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shortens the last synced commit and keeps only the date', () => {
    mount();

    // Twelve hex characters identify a commit in every git UI the operator already uses; the time of
    // day never was actionable, so only the date survives.
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Last synced commit c47a1e0d9b7f, recorded 2026-11-25.');
  });

  it('says so when the tree has never been synced through the platform', () => {
    mount({ repository: repositoryView({ commit: null }) });

    expect(screen.getByText(/No sync has been recorded for this tree/)).toBeDefined();
  });

  it('sends the trimmed ref and hands the receipt to the page when the sync lands', async () => {
    const { sync, onSynced } = mount();
    fireEvent.change(refField(), { target: { value: '  catalog-2026.10.4  ' } });
    fireEvent.click(acknowledge());
    fireEvent.click(syncNow());

    const [variables, options] = present(sync.mutate.mock.calls[0], 'the sync variables');
    // Whitespace is an artefact of pasting, not part of the tag.
    expect(variables).toEqual({ ref: 'catalog-2026.10.4' });

    // The receipt belongs to the page: the dialog reports that the action landed, then closes so the
    // page can show the one receipt on screen.
    act(() => options?.onSuccess?.());
    expect(onSynced).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('keeps the primary action closed while a sync is in flight', () => {
    const sync = makeSync();
    sync.isPending = true;
    mount({ sync });

    // A clone can take the better part of a minute, so the label says work is happening and the
    // action is gone: a second click must not queue a second fetch.
    const pending = screen.getByRole('button', { name: 'Syncing…' });
    expect(pending.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Sync now' })).toBeNull();
  });

  it('reports a refusal with the detail and the repair the source gave', () => {
    const sync = makeSync();
    sync.error = refused();
    mount({ sync });

    const refusal = screen.getByRole('alert');
    expect(within(refusal).getByText('The source has no such tag')).toBeDefined();
    expect(within(refusal).getByText(/fatal: remote error/)).toBeDefined();
    expect(within(refusal).getByText(/Use catalog-2026.11.0/)).toBeDefined();
  });

  it('clears the refusal of the previous attempt when it reopens, and only then', async () => {
    const sync = makeSync();
    sync.error = refused();
    mount({ sync });
    expect(screen.getByRole('alert')).toBeDefined();
    // A refusal that is already on screen belongs to the attempt that produced it; clearing it on
    // every render would also drop the successful receipt the page may still be showing.
    expect(sync.reset).not.toHaveBeenCalled();

    await close();
    reopen();

    expect(sync.reset).toHaveBeenCalledTimes(1);
  });
});
