import { Check, CircleAlert } from 'lucide-react';
import { cn } from '@seamnex/utils';

type GuideState = 'complete' | 'current' | 'upcoming' | 'error';

/**
 * FR-5.5 — the five decisions a mapping needs, in the order the workbench asks for them.
 *
 * The drawer used to open onto an empty ledger and a schema panel with no statement of what to do
 * first. An author who had already failed once could not tell whether the next move was the
 * operation, the sample, the matcher or the row they were looking at. The steps below are ordinary
 * instructions, not navigation: the drawer has no hidden wizard state, so nothing here is clickable
 * and nothing can be skipped by pressing a step.
 */
export function MappingGuide({
  hasOperation,
  sourceCount,
  rows,
  issues,
  saved,
}: {
  hasOperation: boolean;
  /** Fields the rail can offer: the sample's paths plus the source operation's published names. */
  sourceCount: number;
  rows: number;
  issues: number;
  saved: boolean;
}) {
  const repeatable: {
    id: string;
    label: string;
    detail: string;
    done: boolean;
    failed?: boolean;
  }[] = [
    {
      id: 'operation',
      label: 'Choose the write operation',
      detail:
        'Only the fields this operation declares can be written. A different operation accepts a different body.',
      done: hasOperation,
    },
    {
      id: 'sample',
      label: 'Supply the source item',
      detail:
        'Paste one item or use the last run. Every path a mapping can read appears on the left.',
      done: sourceCount > 0,
    },
    {
      id: 'match',
      label: 'Match the fields',
      detail:
        'Pick fields yourself, or apply the suggestions matched by name. A suggestion is a draft, not a save.',
      done: rows > 0,
    },
    {
      id: 'fix',
      label: 'Fix the flagged rows',
      detail:
        'Red text blocks the save and names the correction. Amber text is advice and can be saved over.',
      done: rows > 0 && issues === 0,
      failed: issues > 0,
    },
    {
      id: 'save',
      label: 'Save the mapping',
      detail:
        'Saving files a new workflow version. An active workflow has to be activated again afterwards.',
      done: saved,
    },
  ];

  const currentIndex = repeatable.findIndex((step) => !step.done);
  const complete = repeatable.filter((step) => step.done).length;

  return (
    <section
      aria-label="How to complete this mapping"
      className="rounded-sm border border-line bg-panel-soft px-3 py-2.5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-mono text-micro font-medium text-muted label-caps">Mapping steps</p>
        <span className="text-micro text-faint">
          {complete} of {repeatable.length} done
        </span>
      </div>
      <ol className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3">
        {repeatable.map((step, index) => {
          const failed = step.failed === true && !step.done;
          const state: GuideState = step.done
            ? 'complete'
            : failed
              ? 'error'
              : index === currentIndex
                ? 'current'
                : 'upcoming';
          return (
            <li
              key={step.id}
              aria-current={state === 'current' || state === 'error' ? 'step' : undefined}
              className="flex min-w-0 flex-1 items-start gap-2"
            >
              <span
                aria-hidden
                className={cn(
                  'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border font-mono text-micro font-semibold',
                  state === 'complete' &&
                    'border-primary-border bg-primary text-primary-foreground',
                  state === 'current' &&
                    'border-primary bg-primary-soft text-primary-soft-foreground',
                  state === 'upcoming' && 'border-line-strong bg-panel text-faint',
                  state === 'error' && 'border-danger bg-danger-soft text-danger-strong',
                )}
              >
                {state === 'complete' ? <Check className="size-3" /> : null}
                {state === 'error' ? <CircleAlert className="size-3" /> : null}
                {state === 'current' || state === 'upcoming' ? index + 1 : null}
              </span>
              <span className="min-w-0">
                <span
                  className={cn(
                    'block text-micro font-semibold',
                    state === 'upcoming'
                      ? 'text-faint'
                      : state === 'error'
                        ? 'text-danger-strong'
                        : 'text-text',
                  )}
                >
                  {step.label}
                </span>
                <span className="mt-0.5 block text-micro leading-snug text-muted">
                  {step.detail}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
