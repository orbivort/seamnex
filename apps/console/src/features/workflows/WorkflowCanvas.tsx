import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  GitBranch,
  Info,
  Play,
  ShieldCheck,
  Workflow as WorkflowIcon,
} from 'lucide-react';
import { useRegistry } from '@seamnex/api-client';
import type { Workflow, WorkflowNode } from '@seamnex/domain';
import { can, OPERATION_MODE_LABELS, TRIGGER_LABELS } from '@seamnex/domain';
import {
  Badge,
  Button,
  Callout,
  DefinitionList,
  InlineNote,
  Panel,
  PanelHeader,
  SearchField,
  SkeletonLines,
  Tag,
} from '@seamnex/ui';
import { cn } from '@seamnex/utils';
import { useSession } from '../../session';
import { MappingWorkbench } from './field-mapping/mapping-workbench';
import { SourceOperation } from './source-operation';

const NODE_WIDTH = 184;
const NODE_HEIGHT = 82;
/** Roughly one card per arrow press: a pixel-scroll would be reachable and still unusable. */
const PAN_STEP_PX = 80;

/**
 * `OPERATION_MODE_LABELS` is the noun a field value needs ("Read"/"Write"). A card and a palette row
 * state what a step *does*, so they need the verb — "read" beside a sentence reading "then reads
 * from EspoCRM" was two grammars for one fact.
 */
const MODE_VERBS: Record<WorkflowNode['mode'], string> = { read: 'Reads', write: 'Writes' };

/** The palette's shape, normalised once so the filter and the cards read the same fields. */
type PaletteOperation = {
  id: string;
  label: string;
  mode: WorkflowNode['mode'];
  description: string;
  /** A deployment can publish an operation without the endpoint a run needs to call it. */
  callable: boolean;
};
type PaletteEntry = {
  instanceId: string;
  entryKey: string;
  product: string;
  operations: PaletteOperation[];
};

/** Where a node sits in the run order, for the sentence a screen reader hears instead of the graph. */
type NodePosition = { index: number; total: number; after: string | null };

function kindLabel(node: WorkflowNode): string {
  if (node.kind === 'trigger') return 'Trigger';
  if (node.kind === 'condition') return 'Condition';
  if (node.kind === 'approval') return 'Approval';
  if (node.kind === 'mapping') return 'Mapping';
  return 'Action';
}

function NodeCard({
  node,
  operationLabel,
  position,
  selected,
  issues,
  onSelect,
  onKeyDown,
}: {
  node: WorkflowNode;
  /** The registry's own words for the operation, when it publishes one. */
  operationLabel: string | null;
  position: NodePosition | null;
  selected: boolean;
  issues: number;
  onSelect: () => void;
  /** Panning lives here because a card is the only thing inside the plane that takes focus. */
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  /**
   * The card used to end on `D09-01 · work_packages.read`: the least meaningful line on it, in the
   * most technical face. The identifiers still matter to whoever debugs the compiled workflow, so
   * they move to the tooltip and the inspector's Operation row instead of disappearing.
   */
  const technical = `${node.entryKey ?? 'platform'} · ${node.operation ?? 'no operation'}`;
  /*
   * A draft's node label is seeded from the operation, so repeating the operation's label under it
   * says the same thing twice. Only the product is always worth the line — it answers "which system
   * does this touch", which is what a reader scrolls the canvas to find out.
   */
  const detail =
    node.entryKey === null
      ? 'Built-in step'
      : operationLabel === node.label || operationLabel === null
        ? node.product
        : `${node.product} · ${operationLabel}`;

  /**
   * The position is a *description*, not part of the name. Inside the button it became name
   * material: the step after this one announced itself as `after “Deal value ≥ €25,000”`, so two
   * cards matched a query for one label — and a screen reader read the previous step's title twice.
   */
  const positionId = useId();

  return (
    <>
      <button
        type="button"
        onClick={onSelect}
        onKeyDown={onKeyDown}
        title={technical}
        aria-describedby={position === null ? undefined : positionId}
        style={{ left: node.x, top: node.y, width: NODE_WIDTH, minHeight: NODE_HEIGHT }}
        className={cn(
          'absolute z-node flex flex-col rounded-sm border bg-panel p-2.5 text-left shadow-panel transition-[border-color,box-shadow]',
          selected
            ? 'border-primary shadow-focus-halo'
            : 'border-line-strong hover:border-primary-hover',
        )}
        aria-pressed={selected}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-faint label-caps">{kindLabel(node)}</span>
          <div className="flex items-center gap-1">
            {issues > 0 ? (
              <span className="inline-flex items-center gap-0.5 text-micro font-semibold text-danger">
                <AlertTriangle className="size-3" aria-hidden /> {issues}
              </span>
            ) : null}
            <Badge tone={node.mode === 'write' ? 'caution' : 'neutral'} size="sm">
              {MODE_VERBS[node.mode]}
            </Badge>
          </div>
        </div>
        <p className="mt-1 line-clamp-2 text-meta leading-snug font-semibold text-text">
          {node.label}
        </p>
        <p className="mt-auto truncate pt-1 text-micro text-muted">{detail}</p>
      </button>
      {/*
       * The arrows are an image to everyone else and nothing to a screen reader: the buttons arrive
       * as a flat list in DOM order, with no statement of which one follows which. One sentence per
       * card restores the one fact the drawing carries.
       */}
      {position === null ? null : (
        <span id={positionId} className="sr-only">
          {`Step ${position.index} of ${position.total}, ${
            position.after === null ? 'the first step' : `after “${position.after}”`
          }.`}
        </span>
      )}
    </>
  );
}

export function WorkflowCanvas({
  workflow,
  selectedId,
  onSelect,
}: {
  workflow: Workflow;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const registry = useRegistry();
  const { session } = useSession();
  /** Read once: the inspector, the footer and the workbench must agree on it. */
  const mayAuthor = can(session.role, 'workflow.author');
  const selected = workflow.nodes.find((node) => node.id === selectedId) ?? null;
  /**
   * The workbench is opened from the selected node, not toggled from the canvas: one node at a time,
   * and closing it returns the author to the same selection.
   */
  const [mappingNodeId, setMappingNodeId] = useState<string | null>(null);
  const mappingNode = workflow.nodes.find((node) => node.id === mappingNodeId) ?? null;

  const issueCount = useMemo(() => {
    const map = new Map<string, number>();
    workflow.validation.issues.forEach((issue) => {
      if (issue.nodeId) map.set(issue.nodeId, (map.get(issue.nodeId) ?? 0) + 1);
    });
    return map;
  }, [workflow.validation.issues]);

  const activeScopes = workflow.credentialScopes.filter((scope) => scope.revokedAt === null).length;

  /**
   * Edge lookup by id. Two `find` calls per edge made drawing the canvas O(edges × nodes) — and
   * the canvas re-renders on every node selection. The bounds are computed in the same pass.
   */
  const nodesById = useMemo(
    () => new Map(workflow.nodes.map((node) => [node.id, node])),
    [workflow.nodes],
  );
  const bounds = useMemo(() => {
    let maxX = 0;
    let maxY = 0;
    for (const node of workflow.nodes) {
      if (node.x > maxX) maxX = node.x;
      if (node.y > maxY) maxY = node.y;
    }
    return { width: maxX + NODE_WIDTH + 40, height: maxY + NODE_HEIGHT + 40 };
  }, [workflow.nodes]);
  const { width, height } = bounds;

  const [paletteQuery, setPaletteQuery] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);

  /**
   * One normalised projection of the registry: the palette filters it and the cards read their
   * operation label from it, so the two cannot disagree about what an operation is called.
   */
  const paletteEntries = useMemo<PaletteEntry[]>(
    () =>
      (registry.data ?? []).map((entry) => ({
        instanceId: entry.instanceId,
        entryKey: entry.entryKey,
        product: entry.product,
        operations: entry.operations.map((operation) => ({
          id: operation.id,
          label: operation.label,
          mode: operation.mode,
          description: operation.description,
          callable: operation.path !== undefined && operation.method !== undefined,
        })),
      })),
    [registry.data],
  );

  const operationLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of paletteEntries) {
      for (const operation of entry.operations) {
        map.set(`${entry.entryKey}::${operation.id}`, operation.label);
      }
    }
    return map;
  }, [paletteEntries]);

  /**
   * The palette rendered the first eight products and the first three operations of each: neither
   * the inventory nor a way to find anything in it. A filter over all of it is smaller to read and
   * answers the question the list is actually asked — "can this platform reach X".
   */
  const visibleEntries = useMemo(() => {
    const query = paletteQuery.trim().toLowerCase();
    if (query.length === 0) return paletteEntries;
    return paletteEntries
      .map((entry) => {
        const productMatches = `${entry.product} ${entry.entryKey}`.toLowerCase().includes(query);
        return {
          ...entry,
          operations: productMatches
            ? entry.operations
            : entry.operations.filter((operation) =>
                `${operation.label} ${operation.description} ${operation.id}`
                  .toLowerCase()
                  .includes(query),
              ),
        };
      })
      .filter((entry) => entry.operations.length > 0);
  }, [paletteEntries, paletteQuery]);

  const flow = useMemo(() => describeFlow(workflow), [workflow]);

  /**
   * The plane used to scroll with a trackpad and nothing else. It cannot take focus itself — a
   * scroll container with `tabIndex` is a focus stop that does nothing when activated, and the a11y
   * rules refuse it — so the handler sits on the cards, which are focusable already, and pans the
   * parent they live in. A card uses none of the arrow keys, so nothing is taken from the browser.
   */
  const panByKey = (event: KeyboardEvent<HTMLElement>) => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    /* Nothing to pan: leave the key to the page rather than swallowing it. */
    if (
      scroller.scrollWidth <= scroller.clientWidth &&
      scroller.scrollHeight <= scroller.clientHeight
    )
      return;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-PAN_STEP_PX, 0],
      ArrowRight: [PAN_STEP_PX, 0],
      ArrowUp: [0, -PAN_STEP_PX],
      ArrowDown: [0, PAN_STEP_PX],
    };
    const move = moves[event.key];
    if (move === undefined) return;
    event.preventDefault();
    scroller.scrollBy({ left: move[0], top: move[1] });
  };

  return (
    <div className="grid gap-3 xl:grid-cols-[210px_1fr_280px]">
      <Panel className="order-2 xl:order-1">
        <PanelHeader eyebrow="Discovery" title="Available operations" className="px-3" />
        <div className="flex flex-col gap-2 p-3">
          <SearchField
            value={paletteQuery}
            onValueChange={setPaletteQuery}
            label="Search operations"
            placeholder="Search operations"
            className="min-w-0 sm:max-w-none"
          />
          <div className="scroll-slim flex max-h-[360px] flex-col gap-3 overflow-y-auto overscroll-contain">
            {registry.isPending ? <SkeletonLines lines={5} /> : null}
            {!registry.isPending && visibleEntries.length === 0 ? (
              <p className="text-meta leading-relaxed text-faint">
                {paletteEntries.length === 0
                  ? 'The registry has discovered no operations yet.'
                  : `No operation matches “${paletteQuery.trim()}”.`}
              </p>
            ) : null}
            {visibleEntries.map((entry) => (
              <div key={entry.instanceId}>
                <p className="flex flex-wrap items-baseline gap-1.5">
                  <span className="text-meta font-semibold text-text">{entry.product}</span>
                  {/* The key is what a governance screen names; the product is what a reader looks for. */}
                  <span className="font-mono text-micro text-faint">{entry.entryKey}</span>
                </p>
                <ul className="mt-1 flex flex-col gap-1">
                  {entry.operations.map((operation) => (
                    <li key={operation.id} className="rounded-xs px-1.5 py-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-micro font-medium text-text">
                          {operation.label}
                        </span>
                        <span
                          className={cn(
                            'shrink-0 text-micro',
                            operation.mode === 'write' ? 'text-warning-strong' : 'text-faint',
                          )}
                        >
                          {MODE_VERBS[operation.mode]}
                        </span>
                      </div>
                      {/*
                        The description was reachable only through a `title`, which a touch screen
                        never shows — and it is the sentence that says what the operation is for,
                        so it belongs beside the name.
                      */}
                      <p className="mt-0.5 line-clamp-2 text-micro leading-snug text-faint">
                        {operation.description}
                      </p>
                      {/*
                        The registry can publish an operation without the endpoint a request is
                        built from. It looks like every other row here, so the author binds it,
                        validates, and only then learns it can never run. Say it in the list.
                      */}
                      {operation.callable ? null : (
                        <p className="mt-0.5 text-micro leading-snug text-warning-strong">
                          No endpoint published — a step bound to it cannot run.
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            <InlineNote>
              The products and operations the platform has discovered. This list is a reference:
              adding a step from it is not available yet — select a step on the canvas to change the
              operation it runs.
            </InlineNote>
          </div>
        </div>
      </Panel>

      <Panel className="order-1 min-w-0 overflow-hidden xl:order-2">
        <PanelHeader
          eyebrow={`${workflow.nodes.length} node${workflow.nodes.length === 1 ? '' : 's'} · ${workflow.edges.length} connection${workflow.edges.length === 1 ? '' : 's'}`}
          title="Workflow canvas"
          /*
           * The line used to read `Trigger: Manual — Manual`, because a draft's trigger label
           * restates its type. Naming the type once is the whole fact.
           */
          description={
            workflow.trigger.label ===
            (TRIGGER_LABELS[workflow.trigger.type] ?? workflow.trigger.type)
              ? `Trigger: ${workflow.trigger.label}`
              : `Trigger: ${TRIGGER_LABELS[workflow.trigger.type] ?? workflow.trigger.type} — ${workflow.trigger.label}`
          }
        />
        {/*
         * The drawing is a diagram: reading it means simulating it. This is the same definition as
         * a sentence, in run order, so a reader who does not think in boxes and arrows can check it
         * against what they meant to build.
         */}
        <div className="flex items-start gap-2 border-b border-line bg-panel-soft px-4 py-2">
          <Info className="mt-0.5 size-3.5 shrink-0 text-faint" aria-hidden />
          <p className="text-meta leading-relaxed text-text">{flow.sentence}</p>
        </div>
        <div ref={scrollRef} className="scroll-slim overflow-x-auto overscroll-x-contain">
          <div className="grid-lines [--grid-cell:8px] relative" style={{ width, height }}>
            <svg className="absolute inset-0 size-full" width={width} height={height} aria-hidden>
              <defs>
                <marker
                  id="wf-arrow"
                  markerWidth="6"
                  markerHeight="6"
                  refX="5"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0,0 L6,3 L0,6 Z" fill="var(--color-line-strong)" />
                </marker>
              </defs>
              {workflow.edges.map((edge) => {
                const source = nodesById.get(edge.source);
                const target = nodesById.get(edge.target);
                if (!source || !target) return null;
                const x1 = source.x + NODE_WIDTH;
                const y1 = source.y + NODE_HEIGHT / 2;
                const x2 = target.x;
                const y2 = target.y + NODE_HEIGHT / 2;
                const mid = (x1 + x2) / 2;
                return (
                  <path
                    key={edge.id}
                    d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke="var(--color-line-strong)"
                    strokeWidth={1.25}
                    markerEnd="url(#wf-arrow)"
                  />
                );
              })}
            </svg>

            {workflow.nodes.map((node) => (
              <NodeCard
                key={node.id}
                node={node}
                operationLabel={
                  node.entryKey === null || node.operation === null
                    ? null
                    : (operationLabels.get(`${node.entryKey}::${node.operation}`) ?? null)
                }
                position={flow.positions.get(node.id) ?? null}
                selected={node.id === selectedId}
                issues={issueCount.get(node.id) ?? 0}
                onSelect={() => onSelect(node.id)}
                onKeyDown={panByKey}
              />
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-line px-3 py-2 text-micro text-faint">
          <span className="inline-flex items-center gap-1">
            <WorkflowIcon className="size-3" aria-hidden /> node
          </span>
          <span className="inline-flex items-center gap-1">
            <GitBranch className="size-3" aria-hidden /> connection
          </span>
          <span className="inline-flex items-center gap-1">
            <AlertTriangle className="size-3 text-danger" aria-hidden /> validation issue
          </span>
          <span className="ml-auto inline-flex items-center gap-1">
            <ShieldCheck className="size-3" aria-hidden /> credentials brokered
          </span>
        </div>
      </Panel>

      <Panel className="order-3">
        <PanelHeader
          eyebrow="Inspector"
          title={selected ? selected.label : 'Workflow settings'}
          className="px-3"
        />
        <div className="scroll-slim max-h-[420px] overflow-y-auto overscroll-contain p-3">
          {selected ? (
            <div className="flex flex-col gap-3">
              <DefinitionList
                columns={1}
                items={[
                  { label: 'Kind', value: kindLabel(selected) },
                  {
                    label: 'Product',
                    /* `entryKey ?? 'Platform'` beside `product` printed "Platform · Platform". */
                    value:
                      selected.entryKey === null
                        ? `Built-in · ${selected.product}`
                        : `${selected.entryKey} · ${selected.product}`,
                  },
                  { label: 'Operation', value: selected.operation ?? '—', mono: true },
                  { label: 'Access', value: OPERATION_MODE_LABELS[selected.mode] },
                ]}
              />
              <p className="text-meta leading-relaxed text-muted">{selected.summary}</p>
              {selected.kind === 'trigger' ? (
                /*
                 * A draft's source step is the trigger node, and it carries a product read
                 * operation. Explaining it was the whole inspector: the operation was printed as
                 * text and the only control that binds one lived in a *write* node's drawer, so the
                 * source could not be rebound from the product at all. The picker below is that
                 * control, on the step it changes.
                 */
                <>
                  {selected.entryKey === null ? (
                    <InlineNote>
                      The trigger carries the incoming payload; map fields on the nodes it feeds.
                    </InlineNote>
                  ) : (
                    <>
                      <InlineNote>
                        The source step fetches the record; its fields are mapped on the step it
                        feeds.
                      </InlineNote>
                      <SourceOperation
                        workflowId={workflow.id}
                        node={selected}
                        canAuthor={mayAuthor}
                      />
                    </>
                  )}
                </>
              ) : (
                <MappingSummary
                  node={selected}
                  canAuthor={mayAuthor}
                  onMap={() => setMappingNodeId(selected.id)}
                />
              )}
              <NodeIssues workflow={workflow} nodeId={selected.id} />
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <DefinitionList
                columns={1}
                items={[
                  { label: 'Owner', value: workflow.owner.name },
                  { label: 'Version', value: String(workflow.version) },
                  {
                    label: 'Write targets',
                    value: workflow.writeTargets
                      .map((target) => `${target.entryKey} ${target.product}`)
                      .join(', '),
                  },
                  {
                    label: 'Credential scopes',
                    /*
                     * "0 active" read as a fault. Nothing is wrong: activation mints the scope, so a
                     * definition that has not been activated has none by design.
                     */
                    value:
                      activeScopes === 0
                        ? 'None yet — issued on activation'
                        : `${activeScopes} active`,
                  },
                  /*
                   * Last, not third. The hash is how a definition is pinned and compared; it is not
                   * a fact a reader opens this panel to find.
                   */
                  { label: 'Definition hash', value: workflow.irHash, mono: true },
                ]}
              />
              <div>
                <p className="mb-1 font-mono text-faint label-caps">Scopes</p>
                {workflow.credentialScopes.length === 0 ? (
                  <InlineNote>
                    No credential has been issued for this definition. Activating it mints one per
                    write target, bounded to the operations its nodes use.
                  </InlineNote>
                ) : null}
                <ul className="flex flex-col gap-1">
                  {workflow.credentialScopes.map((scope) => (
                    <li
                      key={scope.id}
                      className="rounded-xs border border-line bg-panel-soft p-1.5"
                    >
                      <p className="text-micro text-text">{scope.product}</p>
                      <p className="font-mono text-micro text-faint">
                        {scope.operations.join(', ')} · {scope.mode} · expires{' '}
                        {scope.expiresAt.slice(0, 10)}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
              <Callout tone="info" title="Brokered credentials">
                Authors select operations, never passwords. The broker injects a scoped credential
                on egress.
              </Callout>
            </div>
          )}
        </div>
        <div className="border-t border-line px-3 py-2">
          {/*
            The sentence describes what *this* role may do. It claimed "mappings editable" to a
            reviewer who has no Map fields button — the one line in the canvas that told them the
            opposite of what the page would do.
          */}
          <span className="inline-flex items-center gap-1 font-mono text-micro text-faint">
            <Play className="size-3" aria-hidden /> layout read-only ·{' '}
            {mayAuthor ? 'mappings editable' : 'mappings read-only'}
          </span>
        </div>
      </Panel>

      {mappingNode === null ? null : (
        <MappingWorkbench
          workflow={workflow}
          node={mappingNode}
          open
          onOpenChange={(next) => {
            if (!next) setMappingNodeId(null);
          }}
        />
      )}
    </div>
  );
}

/**
 * What the inspector shows instead of the editor it used to hold.
 *
 * A 280 px column cannot display a ledger, and the two inputs that fit there were the reason the
 * feature read as hard. The count and the first rows are enough to know whether the node is mapped;
 * the workbench is where the editing happens.
 */
function MappingSummary({
  node,
  canAuthor,
  onMap,
}: {
  node: WorkflowNode;
  canAuthor: boolean;
  onMap: () => void;
}) {
  const visible = node.mappings.slice(0, 3);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono text-faint label-caps">Field mapping</p>
        <span className="text-micro text-faint">{node.mappings.length} mapped</span>
      </div>
      {node.mappings.length === 0 ? (
        <p className="text-meta leading-snug text-faint">
          No field mapping yet. A write node with no mapping sends no body, so the product refuses
          the run.
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {visible.map((mapping, index) => (
            <li
              key={`${mapping.from}-${mapping.to}-${index}`}
              className="truncate rounded-xs border border-line bg-panel-soft px-1.5 py-1 font-mono text-micro text-text"
            >
              {mapping.from} → {mapping.to}
            </li>
          ))}
        </ul>
      )}
      {node.mappings.length > visible.length ? (
        <p className="text-micro text-faint">+{node.mappings.length - visible.length} more</p>
      ) : null}
      {canAuthor ? (
        <Button size="sm" variant="primary" onClick={onMap}>
          Map fields
        </Button>
      ) : (
        <>
          {/*
           * A reviewer is accountable for the definition, so the mapping is readable to them: the
           * ledger, its structural problems and the compiled body, without any editor.
           */}
          <Button size="sm" variant="ghost" onClick={onMap}>
            View mapping
          </Button>
          <InlineNote>Read-only: editing needs the workflow author.</InlineNote>
        </>
      )}
    </div>
  );
}

/**
 * Errors first, for both lists that print issues.
 *
 * The inspector is a 420 px scroller: with the server's own order, the warning `EMPTY_MAPPINGS`
 * sat above the two errors that block activation, so a reader who stopped at the first card read a
 * blocked workflow as advice. The order the API happens to produce is not the order they act in.
 */
export function sortIssuesBySeverity<T extends { severity: 'error' | 'warning' }>(
  issues: readonly T[],
): T[] {
  return [...issues].sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1,
  );
}

function NodeIssues({ workflow, nodeId }: { workflow: Workflow; nodeId: string }) {
  const issues = sortIssuesBySeverity(
    workflow.validation.issues.filter((issue) => issue.nodeId === nodeId),
  );
  if (issues.length === 0)
    return (
      <Badge tone="positive" size="sm">
        no issues on this node
      </Badge>
    );
  return (
    <ul className="flex flex-col gap-1.5">
      {issues.map((issue) => (
        <li key={issue.id} className="rounded-xs border border-danger-border bg-danger-wash p-2">
          <div className="flex items-center gap-1">
            <Badge tone={issue.severity === 'error' ? 'danger' : 'caution'} size="sm">
              {issue.severity}
            </Badge>
            <Tag mono>{issue.code}</Tag>
          </div>
          <p className="mt-1 text-micro leading-snug text-text">{issue.message}</p>
          <p className="mt-0.5 text-micro text-link">{issue.remediation}</p>
        </li>
      ))}
    </ul>
  );
}

/**
 * What each trigger type means in the words a reader of the sentence already has. `TRIGGER_LABELS`
 * names the mechanism ("Webhook"); this says when the workflow starts.
 */
const TRIGGER_LEADS: Record<string, string> = {
  manual: 'Runs on demand',
  schedule: 'Runs on a schedule',
  webhook: 'Starts when a webhook arrives',
  poll: 'Checks for changes on a timer',
};

/**
 * One clause per node, phrased as what the step *does to data* rather than as its type. "writes to
 * OpenProject" survives a reader who does not know what an action node is; "Action" does not.
 */
function clauseFor(node: WorkflowNode): string {
  if (node.kind === 'condition') return `checks “${node.label}”`;
  if (node.kind === 'approval') return `waits for “${node.label}”`;
  if (node.kind === 'mapping') return 'maps the incoming fields';
  if (node.entryKey === null) return 'runs a built-in step';
  return node.mode === 'write' ? `writes to ${node.product}` : `reads from ${node.product}`;
}

/**
 * Run order, from the nodes nothing points at. Depth-first because every definition the create flow
 * drafts is a chain, and a chain read depth-first is the order the sentence needs.
 *
 * A cycle has no reachable root, so its nodes fall out of `nodes` and are counted as orphans — the
 * same fact the validator reports as `UNREACHABLE_NODE`, stated in the sentence rather than leaving
 * the reader to notice an omission.
 */
function orderNodes(workflow: Workflow): { nodes: WorkflowNode[]; orphans: number } {
  const inbound = new Set(workflow.edges.map((edge) => edge.target));
  const bySource = new Map<string, string[]>();
  for (const edge of workflow.edges) {
    const targets = bySource.get(edge.source);
    if (targets === undefined) bySource.set(edge.source, [edge.target]);
    else targets.push(edge.target);
  }
  const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
  const roots = workflow.nodes
    .filter((node) => !inbound.has(node.id))
    .sort((a, b) => (a.kind === 'trigger' ? -1 : b.kind === 'trigger' ? 1 : a.x - b.x));

  const seen = new Set<string>();
  const ordered: WorkflowNode[] = [];
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    const node = byId.get(id);
    if (node === undefined) return;
    seen.add(id);
    ordered.push(node);
    for (const next of bySource.get(id) ?? []) visit(next);
  };
  for (const root of roots) visit(root.id);

  return { nodes: ordered, orphans: workflow.nodes.length - ordered.length };
}

function describeFlow(workflow: Workflow): {
  sentence: string;
  positions: Map<string, NodePosition>;
} {
  const { nodes, orphans } = orderNodes(workflow);
  const positions = new Map<string, NodePosition>();
  nodes.forEach((node, index) => {
    positions.set(node.id, {
      index: index + 1,
      total: nodes.length,
      after: index === 0 ? null : (nodes[index - 1]?.label ?? null),
    });
  });

  const clauses: string[] = [];
  for (const node of nodes) {
    const clause = clauseFor(node);
    /* Two steps on one product would otherwise read "reads from X and reads from X". */
    if (clauses[clauses.length - 1] !== clause) clauses.push(clause);
  }

  const lead = TRIGGER_LEADS[workflow.trigger.type] ?? 'Runs';
  const body =
    clauses.length === 0
      ? ''
      : clauses.length === 1
        ? `, then ${clauses[0]}`
        : `, then ${clauses.slice(0, -1).join(', ')} and ${clauses[clauses.length - 1]}`;
  const orphanNote =
    orphans === 0
      ? ''
      : ` ${orphans} more step${orphans === 1 ? ' is' : 's are'} not connected to this path, so ${
          orphans === 1 ? 'it does' : 'they do'
        } not run.`;

  return { sentence: `${lead}${body}.${orphanNote}`, positions };
}
