import { useState } from 'react';
import { Checkbox, InlineNote, Input, Select, SkeletonLines, Textarea } from '@seamnex/ui';
import { cn } from '@seamnex/utils';
import type { SampleField } from './parse-sample';

type RegistryOperation = {
  readonly id: string;
  readonly label: string;
  readonly mode: 'read' | 'write';
  readonly description: string;
  /** Whether the deployment publishes the endpoint the compiler needs to call it. */
  readonly callable: boolean;
};

type RunSample = {
  readonly loading: boolean;
  readonly capturedAt: string | null;
  readonly runId: string | null;
  readonly truncated: boolean;
  readonly error: string | null;
};

/**
 * The left rail: what the node reads from, and the fields the author can pick.
 *
 * The list is the whole point of this rail. Before it existed, the source half of a mapping was a
 * free-text JSON path typed into a 78 px column from memory — the one thing an author cannot look
 * up anywhere in the product.
 */
export function SamplePanel({
  entryKey,
  product,
  mode,
  operation,
  operations,
  sourceStep,
  onOperation,
  operationBusy,
  operationsPending,
  source,
  onSource,
  sampleText,
  onSampleText,
  parseError,
  parsed,
  published,
  publishedPending = false,
  truncated,
  run,
  mapped,
  onToggle,
  onPickMany,
  canAuthor,
}: {
  entryKey: string | null;
  product: string;
  mode: 'read' | 'write';
  operation: string | null;
  operations: readonly RegistryOperation[];
  /** The node whose output this mapping reads; `null` when the node has no inbound edge. */
  sourceStep: { label: string; entryKey: string | null; operation: string | null } | null;
  onOperation: (id: string) => void;
  operationBusy: boolean;
  /** The registry has not answered yet: the picker is shut, and this is the reason it gives. */
  operationsPending: boolean;
  source: 'paste' | 'run';
  onSource: (source: 'paste' | 'run') => void;
  sampleText: string;
  onSampleText: (text: string) => void;
  parseError: string | null;
  parsed: readonly SampleField[];
  /**
   * The fields the source step's read operation publishes, with no value attached. They are offered
   * by name so a workflow that has never run still has paths to pick — which is every workflow at
   * the moment it is drafted.
   */
  published: readonly SampleField[];
  /**
   * The source step's field list is still being read. The rail must not call that "published
   * nothing" — the two states look identical in the props and mean opposite things to the author.
   */
  publishedPending?: boolean;
  truncated: boolean;
  run: RunSample;
  mapped: ReadonlySet<string>;
  onToggle: (field: SampleField, checked: boolean) => void;
  onPickMany: (fields: readonly SampleField[]) => void;
  canAuthor: boolean;
}) {
  const [filter, setFilter] = useState('');
  /*
   * The read operation's declared names are a filter, never a deletion. A sample is what the step
   * actually returned, so a path the operation's field list omits can still be the right one — but
   * when the two lists disagree the rail says so, and the author can narrow it to the declared
   * names in one press instead of scanning a sample of two hundred paths.
   */
  const [declaredOnly, setDeclaredOnly] = useState(false);
  const needle = filter.trim().toLowerCase();
  /*
   * The sample decides the type and the preview; a published field only adds a name. Deduplicating
   * on the path keeps one row per field, and the sample's row wins wherever both know it.
   */
  const samplePaths = new Set(parsed.map((field) => field.path));
  const unpublished = published.filter((field) => !samplePaths.has(field.path));
  const publishedPaths = new Set(unpublished.map((field) => field.path));
  const declared = new Set(published.map((field) => field.path));
  const fields = [...parsed, ...unpublished];
  const outside = fields.filter((field) => !declared.has(field.path));
  const scoped = declaredOnly ? fields.filter((field) => declared.has(field.path)) : fields;
  const visible = scoped.filter(
    (field) =>
      needle.length === 0 ||
      field.path.toLowerCase().includes(needle) ||
      field.value.toLowerCase().includes(needle),
  );
  const pickable = visible.filter((field) => !mapped.has(field.path));
  const pickableSampled = pickable.filter((field) => !publishedPaths.has(field.path));

  return (
    <section
      aria-label="Source fields"
      className="flex min-w-0 flex-col gap-3 border-line pb-3 xl:w-[320px] xl:shrink-0 xl:border-r xl:pr-3 xl:pb-0"
    >
      <div className="flex flex-col gap-1.5">
        {/*
          The select edits *this* node's operation, not the upstream one. Calling it "Source
          operation" while listing write operations is how the control came to mean something the
          label denied; the step that actually produces the sample is named underneath instead.
        */}
        <p className="font-mono text-faint label-caps">
          {mode === 'write' ? 'Write operation' : 'Read operation'}
        </p>
        {canAuthor ? (
          <Select
            aria-label={mode === 'write' ? 'Write operation' : 'Read operation'}
            value={operation ?? ''}
            disabled={operationBusy || operations.length === 0}
            onChange={(event) => onOperation(event.target.value)}
          >
            {operations.length === 0 ? (
              /*
               * With no list to choose from, the control still names what this step runs — blanking
               * it while the registry answers made a bound node look unbound. The *reason* the list
               * is empty is the paragraph below, not the value.
               */
              <option value={operation ?? ''}>
                {operation ??
                  (operationsPending ? 'Loading operations…' : 'No operations published')}
              </option>
            ) : operation === null ? (
              <option value="">Choose an operation…</option>
            ) : null}
            {operations.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label} · {entry.mode}
                {entry.callable ? '' : ' · no endpoint'}
              </option>
            ))}
          </Select>
        ) : (
          <p className="font-mono text-micro text-text">{operation ?? 'No operation bound'}</p>
        )}
        {operations.length === 0 && operationsPending ? (
          <p className="text-micro leading-snug text-faint">
            Reading the operations this product publishes. The picker opens when they arrive.
          </p>
        ) : null}
        {operations.length === 0 && !operationsPending ? (
          <p className="text-micro leading-snug text-warning-strong">
            {product} publishes no operation this step can run. Pick another step, or ask an
            administrator to verify the registry entry for {entryKey ?? 'this product'}.
          </p>
        ) : null}
        {/*
          A deployment can publish an operation without the endpoint the compiler builds a request
          from. It is selectable and it validates as bound, but the run cannot call it — so the
          picker says so here instead of letting the author discover it two saves later.
        */}
        {operations.find((entry) => entry.id === operation)?.callable === false ? (
          <p className="text-micro leading-snug text-warning-strong">
            No endpoint is published for this operation, so a run cannot call it. Validation refuses
            the workflow until the registry entry carries a path and a method.
          </p>
        ) : null}
        <p className="text-micro leading-snug text-faint">
          {operations.find((entry) => entry.id === operation)?.description ??
            `${entryKey ?? 'Platform'} · ${product} — ${mode === 'write' ? 'sends the request body built here.' : 'reads from the product.'}`}
        </p>
        <p className="text-micro leading-snug text-faint">
          {sourceStep === null
            ? "No upstream step: the sample is this node's own output."
            : `Sample comes from ${sourceStep.label} (${sourceStep.entryKey ?? 'platform'} · ${sourceStep.operation ?? 'no operation'}).`}
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <p className="font-mono text-faint label-caps">Sample item</p>
          <div role="group" aria-label="Sample source" className="flex gap-1">
            {(['paste', 'run'] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={source === option}
                onClick={() => onSource(option)}
                className={cn(
                  'rounded-xs border px-1.5 py-0.5 text-micro font-medium transition-colors',
                  source === option
                    ? 'border-primary-border bg-primary-soft text-link'
                    : 'border-line bg-panel text-muted hover:border-control-border-strong',
                )}
              >
                {option === 'paste' ? 'Paste' : 'Last run'}
              </button>
            ))}
          </div>
        </div>

        {source === 'paste' ? (
          <>
            <Textarea
              aria-label="Sample item JSON"
              className="min-h-24 font-mono text-micro"
              spellCheck={false}
              placeholder={'{\n  "lastName": "Chen",\n  "email": "chen@example.com"\n}'}
              value={sampleText}
              onChange={(event) => onSampleText(event.target.value)}
            />
            {parseError === null ? null : (
              <p role="alert" className="text-micro font-medium text-danger">
                {parseError}
              </p>
            )}
            <p className="text-micro leading-snug text-faint">
              Paste one item from the previous step. Values are shown to name a path, not to be
              copied.
            </p>
          </>
        ) : (
          <RunSampleBlock run={run} pickable={pickableSampled} onPickMany={onPickMany} />
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <p className="font-mono text-faint label-caps">Fields</p>
          <span className="text-micro text-faint">
            {/*
              Sample fields a mapping reads — not mapping rows.
              The caption divided rows by fields, so four mappings against a one-field sample read
              "4 of 1 mapped": a ratio that cannot exist, on the one screen where "mapped" was the
              thing that turned out to be wrong.
            */}
            {scoped.length === 0
              ? 'none'
              : `${scoped.filter((field) => mapped.has(field.path)).length} of ${scoped.length} used`}
          </span>
        </div>
        <Input
          aria-label="Filter fields"
          className="h-8 text-meta"
          placeholder="Filter by path or value"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        {published.length === 0 || parsed.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={declaredOnly}
              onClick={() => setDeclaredOnly((current) => !current)}
              className={cn(
                'rounded-xs border px-1.5 py-0.5 text-micro font-medium transition-colors',
                declaredOnly
                  ? 'border-primary-border bg-primary-soft text-link'
                  : 'border-line bg-panel text-muted hover:border-control-border-strong',
              )}
            >
              Declared fields only
            </button>
            <span className="text-micro leading-snug text-faint">
              {outside.length === 0
                ? 'Every sampled path is in the read operation’s list.'
                : declaredOnly
                  ? `${outside.length} sample path${outside.length === 1 ? '' : 's'} hidden.`
                  : `${outside.length} sample path${outside.length === 1 ? '' : 's'} not in the read operation’s list.`}
            </span>
          </div>
        )}
        {fields.length === 0 ? (
          <p className="text-micro leading-snug text-faint">
            {/*
              A product step either publishes a field list or does not; a platform step has no
              product to ask, so the older sentence stays the accurate one there.
            */}
            {sourceStep !== null && sourceStep.entryKey !== null
              ? publishedPending
                ? `Reading the fields ${sourceStep.label} publishes…`
                : `No fields to list: ${sourceStep.label} published no field list, and no sample has been pasted or captured.`
              : 'Fields appear here once a sample is available.'}
          </p>
        ) : (
          <ul className="scroll-slim -mx-1 flex max-h-[340px] flex-col gap-0.5 overflow-y-auto px-1">
            {visible.length === 0 ? (
              <li className="px-1 py-1 text-micro text-faint">No field matches “{filter}”.</li>
            ) : null}
            {visible.map((field) => (
              <li key={field.path} className="rounded-xs px-1 py-0.5 hover:bg-paper-deep">
                <Checkbox
                  checked={mapped.has(field.path)}
                  onChange={(event) => onToggle(field, event.target.checked)}
                  label={
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate font-mono text-micro text-text">{field.path}</span>
                      <span className="flex items-center gap-1 text-micro text-faint">
                        {/*
                          A published field has no value — nothing has been read yet — so the row
                          says so instead of printing an empty preview that reads like a null.
                        */}
                        <span className="truncate">
                          {publishedPaths.has(field.path)
                            ? 'published · not read yet'
                            : field.value}
                        </span>
                        <span className="shrink-0 rounded-xs border border-line px-1">
                          {field.type}
                        </span>
                      </span>
                    </span>
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {pickable.length > 1 ? (
          <button
            type="button"
            className="self-start text-micro font-semibold text-link hover:underline"
            onClick={() => onPickMany(pickable)}
          >
            Add all {pickable.length} unmapped fields
          </button>
        ) : null}
        {publishedPaths.size === 0 ? null : (
          <InlineNote>
            {`Fields marked “not read yet” are published by the source operation${
              sourceStep?.operation ? ` (${sourceStep.operation})` : ''
            }, not read from an item. They are offered by name only; a run resolves them against the record the step returns.`}
          </InlineNote>
        )}
        {truncated ? (
          <InlineNote>
            The sample is long; only its first entries are listed. Paths beyond this list can still
            be typed.
          </InlineNote>
        ) : null}
      </div>
    </section>
  );
}

function RunSampleBlock({
  run,
  pickable,
  onPickMany,
}: {
  run: RunSample;
  pickable: readonly SampleField[];
  onPickMany: (fields: readonly SampleField[]) => void;
}) {
  if (run.loading) return <SkeletonLines lines={3} />;
  if (run.error !== null) {
    return (
      <p className="text-micro leading-snug text-danger">
        The last run could not be read: {run.error}
      </p>
    );
  }
  if (run.capturedAt === null) {
    return (
      <p className="text-micro leading-snug text-faint">
        No sample has been captured for this node yet. Run the workflow once, or paste an item.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1 rounded-xs border border-line bg-panel-soft p-2">
      <p className="text-micro text-text">
        Captured {run.capturedAt.slice(0, 16).replace('T', ' ')} UTC
        {run.runId === null ? '' : ` · run ${run.runId.slice(0, 8)}`}
      </p>
      <p className="text-micro text-faint">
        Redacted before storage{run.truncated ? ' and capped at the size limit' : ''}.
      </p>
      {pickable.length > 0 ? (
        <button
          type="button"
          className="self-start text-micro font-semibold text-link hover:underline"
          onClick={() => onPickMany(pickable)}
        >
          Use all {pickable.length} fields from this run
        </button>
      ) : null}
    </div>
  );
}
