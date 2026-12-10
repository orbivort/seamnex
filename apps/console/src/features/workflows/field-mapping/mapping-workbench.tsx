import { useEffect, useMemo, useRef, useState } from 'react';
import {
  usePatchWorkflowNode,
  usePutWorkflowMappings,
  useRegistryOperations,
  useWorkflowNodeFields,
  useWorkflowNodeSample,
} from '@seamnex/api-client';
import {
  can,
  type FieldDescriptor,
  type FieldMapping,
  type Workflow,
  type WorkflowNode,
} from '@seamnex/domain';
import { Button, Callout, ConfirmDialog, Drawer, InlineNote } from '@seamnex/ui';
import { QueryError } from '@seamnex/shell';
import { useSession } from '../../../session';
import type { ComboOption } from './field-combobox';
import { MappingGuide } from './mapping-guide';
import { MappingTable } from './mapping-table';
import { parseSample, sampleTypeOf, targetGuessFor, type SampleField } from './parse-sample';
import { ReadOnlyMapping } from './read-only-mapping';
import { SamplePanel } from './sample-panel';
import { conversionFor, suggestMappings, transformLabel } from './suggest-mapping';
import { TargetCoverage } from './target-coverage';
import {
  bodyPreview,
  requiredCoverage,
  reviewRows,
  serializeRows,
  toFieldMappings,
  useMappingDraft,
} from './use-mapping-draft';

/**
 * FR-5.5 — the mapping workbench.
 *
 * Replaces the two free-text inputs that used to live in the 280 px inspector. Everything an author
 * needs to decide is on one surface: which operation this node runs, the fields a sample actually
 * contains, the fields the product accepts, the body that will be sent, and one save for the node.
 */
export function MappingWorkbench({
  workflow,
  node,
  open,
  onOpenChange,
}: {
  workflow: Workflow;
  node: WorkflowNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { session } = useSession();
  const canAuthor = can(session.role, 'workflow.author');
  const draft = useMappingDraft(node);
  const put = usePutWorkflowMappings(workflow.id);
  const patchNode = usePatchWorkflowNode(workflow.id);
  const operations = useRegistryOperations(node.entryKey ?? '');
  /*
   * The step whose output this mapping reads. n8n stores each node's **output** and a mapping's
   * `from` is evaluated against the previous node's item, so the sample and its paths belong to the
   * inbound edge's source rather than to this node. The rail names it, because "which operation
   * shapes the data I am mapping" is the question the old editor could not answer at all.
   */
  const inbound = workflow.edges.find((edge) => edge.target === node.id);
  const sourceNode =
    inbound === undefined
      ? null
      : (workflow.nodes.find((entry) => entry.id === inbound.source) ?? null);
  /*
   * The source step's read operation publishes the fields it returns, so a workflow that has never
   * run still has paths to pick. Without this the rail listed a pasted or captured sample only, and
   * "map the source fields" began with the author naming them from memory — the one thing the
   * workbench exists to remove.
   */
  const sourceSchema = useWorkflowNodeFields(
    workflow.id,
    sourceNode?.id ?? '',
    sourceNode?.mode === 'read' ? sourceNode.operation : null,
    false,
    canAuthor && sourceNode !== null,
  );
  const [source, setSource] = useState<'paste' | 'run'>('paste');
  /*
   * The refresh intent belongs to the node it was asked for, not to the drawer. A plain boolean
   * stayed set after one click, so every later node opened in the same drawer forced a live product
   * read as well.
   */
  const [refreshNodeId, setRefreshNodeId] = useState<string | null>(null);
  const refresh = refreshNodeId === node.id;
  // Both aids are `workflow.author` routes: a viewer must not request them and then render a 403.
  const fields = useWorkflowNodeFields(workflow.id, node.id, node.operation, refresh, canAuthor);
  /*
   * The sample is production data and reading it is audited, so it is fetched when the author opens
   * the "Last run" rail — not when the drawer mounts on someone who pastes a fixture instead.
   */
  const sample = useWorkflowNodeSample(workflow.id, node.id, canAuthor && source === 'run');
  const [sampleText, setSampleText] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  const parsed = useMemo(
    () => (sampleText.trim().length === 0 ? null : parseSample(sampleText)),
    [sampleText],
  );
  const runFields = useMemo<readonly SampleField[]>(
    () => (sample.data?.item == null ? [] : toFields(sample.data.item)),
    [sample.data],
  );
  const pasteFields = parsed?.ok === true ? parsed.fields : [];
  const activeFields = source === 'run' ? runFields : pasteFields;
  const parseError = source === 'paste' && parsed !== null && !parsed.ok ? parsed.error : null;

  /*
   * ADR-BE-45: a bounded write declares the exact body it accepts, and the broker refuses any other
   * name. The product's own schema is the preferred answer, but for `projects.write` the probe is
   * `unsupported` — so the declared list is the only truthful one, and without it the target
   * combobox was empty while the registry already held every field name.
   */
  const declaredTargets = useMemo<readonly FieldDescriptor[]>(() => {
    const operation = operations.data?.operations.find((entry) => entry.id === node.operation);
    return (operation?.write?.fields ?? []).map((field) => ({
      name: field.name,
      label: null,
      type: field.type,
      required: field.required,
    }));
  }, [operations.data, node.operation]);

  const targetFields = fields.data?.status === 'available' ? fields.data.fields : declaredTargets;
  const targetOrigin: 'product' | 'descriptor' | null =
    fields.data?.status === 'available'
      ? 'product'
      : declaredTargets.length > 0
        ? 'descriptor'
        : null;
  const known = useMemo(
    () => (targetOrigin === null ? null : new Set(targetFields.map((field) => field.name))),
    [targetFields, targetOrigin],
  );

  const targetOptions = useMemo<ComboOption[]>(() => {
    const options = targetFields.map((field) => ({
      value: field.name,
      meta: field.required ? 'required' : field.type,
    }));
    if (known !== null) return options;
    // No schema: offer what this workflow already writes, so a second node does not re-type it.
    const used = new Set(workflow.nodes.flatMap((entry) => entry.mappings.map((row) => row.to)));
    return [...used].filter((name) => name.length > 0).map((name) => ({ value: name }));
  }, [targetFields, known, workflow.nodes]);

  /*
   * The source read operation's published fields, offered beside the sample. They carry no value —
   * nothing has been read yet — so the rail prints the name and the type and leaves the preview out.
   */
  const publishedSourceFields = useMemo<readonly SampleField[]>(() => {
    if (sourceSchema.data?.status !== 'available') return [];
    return sourceSchema.data.fields.map((field) => ({
      path: field.name,
      value: '',
      type: sampleTypeOf(field.type),
    }));
  }, [sourceSchema.data]);

  const sourceOptions = useMemo<ComboOption[]>(() => {
    const options = activeFields.map((field) => ({ value: field.path, meta: field.type }));
    const seen = new Set(options.map((option) => option.value));
    for (const field of publishedSourceFields) {
      if (seen.has(field.path)) continue;
      options.push({ value: field.path, meta: field.type });
    }
    return options;
  }, [activeFields, publishedSourceFields]);
  /*
   * What the rail offers, in one list: the sample's paths and, for a path the sample does not know,
   * the source operation's published name. "Match all by name" reads this rather than the sample so
   * a workflow that has never run can still be mapped wholesale.
   */
  const sourceFields = useMemo<readonly SampleField[]>(() => {
    const sampled = new Set(activeFields.map((field) => field.path));
    return [...activeFields, ...publishedSourceFields.filter((field) => !sampled.has(field.path))];
  }, [activeFields, publishedSourceFields]);
  const sampleValues = useMemo(
    () => new Map(activeFields.map((field) => [field.path, field.value])),
    [activeFields],
  );
  const mapped = useMemo(() => new Set(draft.rows.map((row) => row.from)), [draft.rows]);
  /*
   * A target can be claimed once. The draft's own rows claim theirs first, so a suggestion can
   * never propose a second value for a field the operation accepts once.
   */
  const usedTargets = useMemo(
    () => new Set(draft.rows.map((row) => row.to.trim()).filter((name) => name.length > 0)),
    [draft.rows],
  );
  const sourceTypes = useMemo(
    () => new Map(sourceFields.map((field) => [field.path, field.type] as const)),
    [sourceFields],
  );
  const { issues, hints } = useMemo(
    () =>
      reviewRows(draft.rows, known, {
        accepted: targetFields,
        sourceTypes,
      }),
    [draft.rows, known, targetFields, sourceTypes],
  );
  const invalid = issues.some((issue) => issue !== null);
  const issueCount = issues.filter((issue) => issue !== null).length;
  const hintCount = hints.filter((hint) => hint !== null).length;
  const coverage = requiredCoverage(draft.rows, targetFields);

  /*
   * Everything the ledger could still add, matched against the accepted names. The source list is
   * the union of the sample and the read operation's published fields, so a workflow that has
   * never run is still offered pairs instead of an empty editor.
   */
  const suggestions = useMemo(
    () =>
      suggestMappings(
        sourceFields.filter((field) => !mapped.has(field.path)),
        targetFields,
        usedTargets,
      ).filter((suggestion) => suggestion.to.length > 0),
    [sourceFields, mapped, targetFields, usedTargets],
  );
  /*
   * Rows the engine proposed, still in the draft. After a save the refetched definition has no
   * marker, so the notice disappears on its own rather than claiming a reviewed mapping is new.
   */
  const suggestedCount =
    saved === null ? draft.rows.filter((row) => row.suggested === true).length : 0;

  const bestTarget = (path: string): string => {
    const guess = targetGuessFor(path);
    if (guess.length === 0) return '';
    if (known === null) return guess;
    const exact = targetFields.find((field) => field.name === guess);
    if (exact !== undefined) return exact.name;
    const folded = targetFields.find((field) => field.name.toLowerCase() === guess.toLowerCase());
    return folded?.name ?? '';
  };

  /**
   * The conversion a row could apply, when its source and target types differ.
   *
   * It is derived rather than stored so it disappears the moment the author picks a matching
   * target; a stale button offering "Add Number conversion" under a text field would be another
   * guess dressed as advice.
   */
  const conversionForRow = (row: FieldMapping): { name: string; label: string } | null => {
    if (row.transform !== null) return null;
    const target = targetFields.find((field) => field.name === row.to.trim());
    const kind = sourceTypes.get(row.from.trim());
    if (target === undefined || kind === undefined) return null;
    const name = conversionFor(kind, target.type);
    return name === null ? null : { name, label: transformLabel(name) };
  };

  /**
   * Any edit invalidates the "saved" confirmation. Leaving it up over a dirty draft claimed the rows
   * on screen were the ones stored, which is precisely what the author needs to know is no longer
   * true.
   */
  const clearSaved = () => setSaved(null);
  const touch = () => {
    setTouched(true);
    clearSaved();
  };

  const toggle = (field: SampleField, checked: boolean) => {
    touch();
    if (!checked) {
      const index = draft.rows.findIndex((row) => row.from === field.path);
      if (index >= 0) draft.remove(index);
      return;
    }
    if (draft.rows.some((row) => row.from === field.path)) return;
    const [suggestion] = suggestMappings([field], targetFields, usedTargets);
    draft.add(
      field.path,
      suggestion?.to ?? bestTarget(field.path),
      suggestion?.transform ?? null,
      true,
    );
  };

  /*
   * FR-5.5 — the first pass is filled in, not typed.
   *
   * An empty ledger is the one state where a suggestion cannot overwrite a decision the author
   * already made, so the pairs are added once, on the first sample or field list that has any.
   * The moment the author touches a row the draft is theirs, and nothing is ever added again. The
   * notice above the ledger says the rows are suggestions so they are reviewed rather than saved
   * blind.
   */
  const [touched, setTouched] = useState(false);
  const autoFilledFor = useRef<string | null>(null);
  const { addMany } = draft;
  useEffect(() => {
    if (autoFilledFor.current === node.id) return;
    /*
     * Only when the accepted names are known: before the schema lands the only candidates are the
     * leaf names, and filling the ledger with names the product has not confirmed is exactly the
     * guess-and-be-refused loop this workbench replaces.
     */
    if (known === null) return;
    if (touched || draft.rows.length > 0 || suggestions.length === 0) return;
    autoFilledFor.current = node.id;
    addMany(
      suggestions.map((suggestion) => ({
        from: suggestion.from,
        to: suggestion.to,
        transform: suggestion.transform,
        suggested: true,
      })),
    );
  }, [node.id, known, touched, draft.rows.length, suggestions, addMany]);

  const requestClose = () => {
    if (draft.dirty && canAuthor) {
      setConfirmDiscard(true);
      return;
    }
    onOpenChange(false);
  };

  const nodeOperations = (operations.data?.operations ?? [])
    .filter((entry) => entry.mode === node.mode)
    .map((entry) => ({
      id: entry.id,
      label: entry.label,
      mode: entry.mode,
      description: entry.description,
      /* `path` and `method` are what the compiler turns into a request; one without them is dead. */
      callable: entry.path !== undefined && entry.method !== undefined,
    }));
  const save = () => {
    // Trimmed values only: `toFieldMappings` drops the row id the ledger renders with, which is not
    // part of the definition and has no business on the wire.
    const rows: FieldMapping[] = toFieldMappings(draft.rows).map((row) => ({
      ...row,
      from: row.from.trim(),
      to: row.to.trim(),
    }));
    setSaved(null);
    put.mutate(
      { nodeId: node.id, mappings: rows },
      {
        onSuccess: () => {
          draft.markSaved(serializeRows(rows));
          setSaved(`${rows.length} mapping${rows.length === 1 ? '' : 's'} saved.`);
        },
      },
    );
  };

  return (
    <>
      <Drawer
        open={open}
        onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}
        width="xl"
        title={node.label}
        description={`${node.entryKey ?? 'Platform'} · ${node.operation ?? 'no operation'} · ${node.mode}`}
        footer={
          canAuthor ? (
            <>
              <span className="mr-auto self-center text-micro text-faint">
                {draft.rows.length} mapped
                {invalid ? ` · ${issueCount} to fix` : ''}
                {draft.dirty ? ' · unsaved changes' : ''}
              </span>
              <Button variant="ghost" onClick={requestClose}>
                {draft.dirty ? 'Discard' : 'Close'}
              </Button>
              <Button
                variant="primary"
                disabled={!draft.dirty || invalid || put.isPending}
                onClick={save}
              >
                {put.isPending ? 'Saving…' : 'Save mapping'}
              </Button>
            </>
          ) : (
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )
        }
      >
        {canAuthor ? (
          <div className="flex flex-col gap-4">
            <MappingGuide
              hasOperation={node.operation !== null}
              sourceCount={sourceFields.length}
              rows={draft.rows.length}
              issues={issueCount}
              saved={saved !== null}
            />
            <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
              <SamplePanel
                entryKey={node.entryKey}
                product={node.product}
                mode={node.mode}
                operation={node.operation}
                operations={nodeOperations}
                operationBusy={patchNode.isPending}
                operationsPending={operations.isPending}
                sourceStep={
                  sourceNode === null
                    ? null
                    : {
                        label: sourceNode.label,
                        entryKey: sourceNode.entryKey,
                        operation: sourceNode.operation,
                      }
                }
                onOperation={(id) => {
                  const chosen = nodeOperations.find((entry) => entry.id === id);
                  if (chosen === undefined || id === node.operation) return;
                  touch();
                  patchNode.mutate({
                    nodeId: node.id,
                    patch: {
                      operation: chosen.id,
                      label: chosen.label,
                      summary: chosen.description,
                    },
                  });
                }}
                source={source}
                onSource={setSource}
                sampleText={sampleText}
                onSampleText={setSampleText}
                parseError={parseError}
                parsed={activeFields}
                published={publishedSourceFields}
                publishedPending={sourceSchema.isLoading}
                truncated={
                  source === 'run'
                    ? sample.data?.truncated === true
                    : parsed?.ok === true && parsed.truncated
                }
                run={{
                  loading: sample.isLoading,
                  capturedAt: sample.data?.capturedAt ?? null,
                  runId: sample.data?.runId ?? null,
                  truncated: sample.data?.truncated === true,
                  error:
                    sample.error === null
                      ? null
                      : sample.error instanceof Error
                        ? sample.error.message
                        : 'the request failed',
                }}
                mapped={mapped}
                onToggle={toggle}
                onPickMany={(picked) => {
                  touch();
                  const claim = new Set(usedTargets);
                  const pairs = picked
                    .filter((field) => !mapped.has(field.path))
                    .map((field) => {
                      const [suggestion] = suggestMappings([field], targetFields, claim);
                      if (suggestion === undefined) {
                        return {
                          from: field.path,
                          to: bestTarget(field.path),
                          transform: null,
                          suggested: true,
                        };
                      }
                      claim.add(suggestion.to);
                      return {
                        from: field.path,
                        to: suggestion.to,
                        transform: suggestion.transform,
                        suggested: true,
                      };
                    });
                  draft.addMany(pairs);
                }}
                canAuthor={canAuthor}
              />

              <section aria-label="Mappings" className="flex min-w-0 flex-1 flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono text-faint label-caps">Mappings</p>
                  {canAuthor ? (
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={suggestions.length === 0}
                        onClick={() => {
                          touch();
                          draft.addMany(
                            suggestions.map((suggestion) => ({
                              from: suggestion.from,
                              to: suggestion.to,
                              transform: suggestion.transform,
                              suggested: true,
                            })),
                          );
                        }}
                      >
                        Match all by name
                      </Button>
                      <Button
                        size="sm"
                        variant="quiet"
                        onClick={() => {
                          touch();
                          draft.add('', '');
                        }}
                      >
                        Add row
                      </Button>
                    </div>
                  ) : null}
                </div>

                {suggestions.length === 0 ? null : (
                  <div className="rounded-sm border border-primary-border bg-primary-soft px-2.5 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-micro font-semibold text-text">
                        {suggestions.length} suggested mapping
                        {suggestions.length === 1 ? '' : 's'}
                      </p>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          touch();
                          draft.addMany(
                            suggestions.map((suggestion) => ({
                              from: suggestion.from,
                              to: suggestion.to,
                              transform: suggestion.transform,
                              suggested: true,
                            })),
                          );
                        }}
                      >
                        Apply all {suggestions.length}
                      </Button>
                    </div>
                    <p className="mt-0.5 text-micro leading-snug text-muted">
                      Matched by name from{' '}
                      {activeFields.length > 0 ? 'the sample' : 'the source field list'}. A
                      suggestion is a draft — check the target before saving.
                    </p>
                    <ul className="scroll-slim mt-1 max-h-40 overflow-auto">
                      {suggestions.map((suggestion) => (
                        <li
                          key={suggestion.from}
                          className="flex items-center gap-2 py-0.5 text-micro"
                        >
                          <span className="min-w-0 flex-1 truncate font-mono text-text">
                            {suggestion.from} → {suggestion.to}
                          </span>
                          <span className="shrink-0 text-faint">
                            {suggestion.reason}
                            {suggestion.transform === null
                              ? ''
                              : ` · ${transformLabel(suggestion.transform)}`}
                          </span>
                          <button
                            type="button"
                            aria-label={`Add suggestion ${suggestion.from} to ${suggestion.to}`}
                            className="shrink-0 font-semibold text-link hover:underline"
                            onClick={() => {
                              touch();
                              draft.add(suggestion.from, suggestion.to, suggestion.transform, true);
                            }}
                          >
                            Add
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {suggestedCount === 0 ? null : (
                  <InlineNote>
                    {suggestedCount} mapping{suggestedCount === 1 ? ' was' : 's were'} filled in
                    from the field names. Check each target — nothing is saved until you press Save
                    mapping.
                  </InlineNote>
                )}

                <MappingTable
                  rows={draft.rows}
                  issues={issues}
                  hints={hints}
                  sourceOptions={sourceOptions}
                  targetOptions={targetOptions}
                  sampleValues={sampleValues}
                  onChange={(index, patch) => {
                    touch();
                    draft.replace(index, patch);
                  }}
                  onRemove={(index) => {
                    touch();
                    draft.remove(index);
                  }}
                  onAddEmpty={() => {
                    touch();
                    draft.add('', '');
                  }}
                  onPaste={() => setSource('paste')}
                  onUseRun={() => setSource('run')}
                  conversionFor={conversionForRow}
                  onConvert={(index, transform) => {
                    touch();
                    draft.replace(index, { transform });
                  }}
                  canAuthor={canAuthor}
                />

                {invalid ? (
                  <Callout
                    tone="danger"
                    title={`${issueCount} mapping${issueCount === 1 ? '' : 's'} cannot be saved`}
                  >
                    Each flagged row below says what to fix. Save stays disabled until every row has
                    a source path and a target this operation accepts.
                  </Callout>
                ) : hintCount > 0 ? (
                  <InlineNote>
                    {hintCount} row{hintCount === 1 ? '' : 's'} carries advice in amber. Advice does
                    not block saving.
                  </InlineNote>
                ) : null}

                <TargetCoverage
                  fields={fields.data}
                  declared={declaredTargets}
                  fieldsError={
                    fields.error === null
                      ? null
                      : fields.error instanceof Error
                        ? fields.error.message
                        : 'the field schema could not be read'
                  }
                  loading={fields.isLoading}
                  refreshing={fields.isFetching && refresh}
                  onRefresh={() => {
                    // Already live for this node: the second click asks again, and the server's refresh
                    // floor decides whether the product is dialled.
                    if (refresh) void fields.refetch();
                    else setRefreshNodeId(node.id);
                  }}
                  required={coverage.required}
                  covered={coverage.covered}
                  missing={coverage.missing}
                  preview={bodyPreview(draft.rows)}
                  mapped={draft.rows.length}
                />

                {put.isError ? <QueryError error={put.error} compact /> : null}
                {patchNode.isError ? <QueryError error={patchNode.error} compact /> : null}
                {workflow.state === 'active' ? (
                  <InlineNote>
                    Saving a mapping disables this active workflow. Activate it again when the
                    mapping is right, or the schedule stays off.
                  </InlineNote>
                ) : null}
                <p className="sr-only" role="status" aria-live="polite">
                  {saved ?? ''}
                </p>
                {saved === null ? null : (
                  <p className="text-micro font-medium text-success-strong">{saved}</p>
                )}
              </section>
            </div>
          </div>
        ) : (
          <ReadOnlyMapping rows={draft.rows} issues={issues} preview={bodyPreview(draft.rows)} />
        )}
      </Drawer>

      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard unsaved mappings?"
        description="The rows you added or edited have not been saved to this workflow."
        confirmLabel="Discard changes"
        onConfirm={() => {
          setConfirmDiscard(false);
          onOpenChange(false);
        }}
      />
    </>
  );
}

function toFields(item: unknown): readonly SampleField[] {
  const parsed = parseSample(JSON.stringify(item));
  return parsed.ok ? parsed.fields : [];
}
