import { readSession } from '../src/session';
import { applySessionTransport } from '../src/api-mode';
import { createOpenAs } from '@seamnex/config/vitest/helpers';
import { DEFAULT_SCENARIO, getState } from '@seamnex/mocks';

/**
 * Installs the URL-derived session and points the request pipeline at the mock adapter.
 * Mirrors `main.tsx`, which is not part of the test tree.
 *
 * The behaviour is shared with the portal (`createOpenAs`); only these app imports stay here,
 * because they resolve the console's flags, default role and transport factory. The scenario
 * default comes from `@seamnex/mocks` rather than a literal, so the harness reset and `openAs` cannot
 * drift apart.
 */
export const openAs = createOpenAs({
  readSession,
  applySessionTransport,
  defaultScenario: DEFAULT_SCENARIO,
});

/**
 * A query result that must not stay `undefined` for the rest of the test.
 *
 * `noUncheckedIndexedAccess` types every `getAllByRole(...)[0]`, every `find(...)` and every store
 * lookup as possibly missing — correctly, because a missing row usually means the screen under
 * test did not render it. Resolving that here names what was expected; a non-null assertion would
 * only move the failure to `undefined.foo`, where the message says nothing about the cause.
 */
export function present<T>(value: T | null | undefined, what: string): T {
  if (value == null) throw new Error(`Expected ${what}, but nothing matched`);
  return value;
}

/** The job the running-job screens read; stated here so a test and its fixture cannot drift. */
export const RUNNING_JOB_ID = 'job-1090';

/**
 * A job in flight, for the screens that stream it, cancel it or explain why they cannot.
 *
 * The dataset's history is entirely terminal — the demo platform is idle — so the states those
 * screens exist for are seeded into the store here instead of being claimed by a fixture job that
 * no operation of the demo narrative produced. Four steps: two done, one running, one pending.
 */
export function seedRunningJob(): void {
  const startedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const step = (
    seq: number,
    name: string,
    state: 'succeeded' | 'running' | 'pending',
    message: string,
  ) => ({
    seq,
    name,
    state,
    startedAt: state === 'pending' ? null : startedAt,
    finishedAt: state === 'succeeded' ? startedAt : null,
    message: state === 'pending' ? null : message,
  });

  getState().jobs.push({
    id: RUNNING_JOB_ID,
    kind: 'restart',
    instanceId: 'inst-erp',
    entryKey: 'D06-01',
    label: 'Apply environment values to D06-01 ERPNext',
    state: 'running',
    progress: 62,
    createdAt: startedAt,
    startedAt,
    finishedAt: null,
    requestedBy: 'Platform Administrator',
    summary: 'Recreate required: two environment values changed.',
    errorCode: null,
    errorMessage: null,
    steps: [
      step(1, 'Validate values', 'succeeded', 'Override ceilings respected; secrets resolved.'),
      step(2, 'Render diff', 'succeeded', 'Two variables changed; recreate required.'),
      step(3, 'Recreate services', 'running', 'Recreating the web and worker services.'),
      step(4, 'Verify readiness', 'pending', 'Waiting for HTTP readiness.'),
    ],
  });

  getState().jobLogs[RUNNING_JOB_ID] = [
    '==> Validate values',
    'Override ceilings respected; secrets resolved.',
    '==> Render diff',
    'Two variables changed; recreate required.',
    '==> Recreate services',
    'container web recreated with the pinned digest',
  ].map((line, seq) => ({ seq, ts: startedAt, stream: 'stdout' as const, line }));
}
