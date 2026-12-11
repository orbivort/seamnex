import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { ArrowRight, CircleAlert, Plus, Workflow as WorkflowIcon } from 'lucide-react';
import {
  toProblem,
  useBreakGlassSessions,
  useCreateWorkflow,
  useImportWorkflow,
  useMe,
  useRegistry,
  useWorkflows,
} from '@seamnex/api-client';
import type { Workflow, WorkflowExport } from '@seamnex/domain';
import {
  can,
  TRIGGER_LABELS,
  WORKFLOW_STATE_LABELS,
  workflowTargetCoverage,
} from '@seamnex/domain';
import {
  Badge,
  Button,
  Callout,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  Grid,
  InlineNote,
  Input,
  Page,
  PageHeader,
  Panel,
  PanelHeader,
  Select,
  SkeletonLines,
  StatusPill,
  Textarea,
  defineColumns,
} from '@seamnex/ui';
import { formatRelative } from '@seamnex/utils';
import { AsyncPanel, QueryError } from '@seamnex/shell';
import { useSession } from '../../session';

/**
 * The validation verdict, as one badge.
 *
 * Three states, not two: a draft that has never been validated is neither "valid" nor "N errors" —
 * the API reports `checkedAt: null` for exactly that case, and claiming "valid" used to enable
 * Activate on a definition nothing had checked.
 */
function ValidationBadge({ validation }: { validation: Workflow['validation'] }) {
  if (validation.valid) {
    return (
      <Badge tone="positive" size="sm">
        valid
      </Badge>
    );
  }
  if (validation.checkedAt === null) {
    return (
      <Badge tone="neutral" size="sm">
        not validated
      </Badge>
    );
  }
  const errors = validation.issues.filter((issue) => issue.severity === 'error').length;
  return (
    <Badge tone="danger" size="sm">
      {errors} error{errors === 1 ? '' : 's'}
    </Badge>
  );
}

/**
 * Module scope: no cell here reads component state, so the array and its closures are built once.
 *
 * `name` is the row's identity and carries the link; the trailing "Open" cell is a second, explicit
 * affordance to the same destination in a different cell, so the two anchors are siblings and never
 * nested — and it is the cell that goes first on a narrow screen, where the row link already is the
 * affordance and the validation verdict is not.
 */
const WORKFLOW_COLUMNS = defineColumns<Workflow>([
  {
    id: 'name',
    header: 'Workflow',
    primary: true,
    cell: (row) => (
      <div className="min-w-0">
        <span className="block font-medium text-text">{row.name}</span>
        {/* `null` is "no description"; a synthesised fallback used to make it look authored. */}
        <p className="mt-0.5 line-clamp-1 max-w-md text-micro text-faint">
          {row.description ?? 'No description'}
        </p>
      </div>
    ),
  },
  {
    id: 'state',
    header: 'State',
    cell: (row) => {
      const label = WORKFLOW_STATE_LABELS[row.state];
      return <StatusPill tone={label.tone} label={label.label} size="sm" />;
    },
  },
  {
    id: 'trigger',
    header: 'Trigger',
    hideBelow: 'md',
    cell: (row) => (
      <div className="min-w-0">
        <Badge tone="accent" size="sm">
          {TRIGGER_LABELS[row.trigger.type] ?? row.trigger.type}
        </Badge>
        <p className="mt-0.5 truncate text-micro text-faint">{row.trigger.label}</p>
      </div>
    ),
  },
  {
    id: 'targets',
    header: 'Write targets',
    hideBelow: 'lg',
    cell: (row) => (
      <div className="flex flex-wrap gap-1">
        {row.writeTargets.map((target) => (
          <Badge key={target.entryKey} tone="caution" size="sm">
            {target.entryKey} {target.product}
          </Badge>
        ))}
      </div>
    ),
  },
  {
    id: 'owner',
    header: 'Owner',
    hideBelow: 'xl',
    cell: (row) => <span className="text-meta text-muted">{row.owner.name}</span>,
  },
  {
    id: 'last',
    header: 'Last run',
    hideBelow: 'md',
    cell: (row) =>
      row.lastRunAt ? (
        <div>
          <span className="text-meta text-muted">{formatRelative(row.lastRunAt)}</span>
          <span className="mt-0.5 block">
            <Badge
              tone={
                row.lastRunState === 'succeeded'
                  ? 'positive'
                  : row.lastRunState === 'failed'
                    ? 'danger'
                    : 'neutral'
              }
              size="sm"
            >
              {row.lastRunState}
            </Badge>
          </span>
        </div>
      ) : (
        <span className="text-micro text-faint">never run</span>
      ),
  },
  {
    id: 'validation',
    /**
     * No `hideBelow`. This column was hidden below `xl`, so a phone showed the state (`DRAFT`) and
     * no way to learn whether anything had ever validated it — the one column that decides whether
     * the definition can be activated. It keeps its place at every width; the table scrolls, which
     * is what the `edge-fade-x` wrapper exists for.
     */
    header: 'Validation',
    cell: (row) => <ValidationBadge validation={row.validation} />,
  },
  {
    id: 'open',
    /**
     * The header is empty on screen — the column holds one repeated word — but a `<th>` with no
     * content gives the column no name in the table's reading order. Hidden text names it.
     */
    header: <span className="sr-only">Actions</span>,
    hideBelow: 'md',
    align: 'right',
    cell: (row) => (
      <Link
        to={`/workflows/${row.id}`}
        className="inline-flex items-center gap-1 text-meta font-semibold text-link"
      >
        Open <ArrowRight className="size-3" aria-hidden />
      </Link>
    ),
  },
]);

const workflowRowKey = (row: Workflow) => row.id;

const workflowRowLink = (row: Workflow, className: string, children: ReactNode) => (
  <Link to={`/workflows/${row.id}`} className={className}>
    {children}
  </Link>
);

export function WorkflowsPage() {
  const { session } = useSession();
  /**
   * R2 (auditor) reads every definition and may author none. Offering the two authoring actions
   * would be an affordance that only ever answers `403`; the capability table already says so.
   */
  const mayAuthor = can(session.role, 'workflow.author');
  const workflows = useWorkflows();
  const registry = useRegistry();
  const create = useCreateWorkflow();
  const importer = useImportWorkflow();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [documentText, setDocumentText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [triggerType, setTriggerType] = useState<'schedule' | 'webhook' | 'poll' | 'manual'>(
    'schedule',
  );
  const [sourceId, setSourceId] = useState('');
  const [targetId, setTargetId] = useState('');

  const rows = workflows.data ?? [];
  const failed = rows.filter((workflow) => workflow.state === 'failed');
  /**
   * Every state gets a count, and a count is withheld until the list has actually answered.
   *
   * The header used to summarise `active`, `draft` and `failed` only, so a validated or disabled
   * definition made the badges claim "0 active, 0 draft" beside a table that plainly listed one —
   * and the same three zeros rendered while the query was still in flight, which reads as an empty
   * portfolio rather than an unanswered one. The two workhorse states always show; the exceptional
   * ones (validated, disabled, failed) appear when they exist, so a quiet portfolio is not decorated
   * with a permanent red `0 failed`.
   */
  const countOf = (state: Workflow['state']) =>
    workflows.isSuccess ? String(rows.filter((row) => row.state === state).length) : '—';
  const createProblem = create.error ? toProblem(create.error) : null;
  const fieldError = (field: string) =>
    createProblem?.fieldErrors?.find((item) => item.field === field)?.message;

  /**
   * FR-5.2 / C-11: the pickers offer exactly what the platform can broker, read from the registry.
   *
   * The list is the registry projection rather than the fleet list. Two reasons, and the second is
   * the important one:
   *
   *  - the registry entry already carries the verdict (`writeEligible`, `workflowEligible`),
   *    computed by the same predicate the broker and invariant 4 use, so the two cannot disagree;
   *  - `GET /instances` is the *operator's* fleet view (`instance.view_logs`, fleet-wide), which a
   *    domain owner (R3) and a product administrator (R4) are refused. Building the pickers from it
   *    left both roles with an empty select and no way to compose the cross-product workflow FR-5.9
   *    grants them. `GET /registry/instances` is `registry.view`, which both hold in full.
   */
  const registryEntries = useMemo(() => registry.data ?? [], [registry.data]);

  /*
   * FR-5.9 pre-flight: authority follows the write targets, so the picker may not offer a product
   * the caller cannot write through. `/me` answers with the same grants the API gate reads, and the
   * register is where an R1's elevation lives — both are already loaded for the chrome and for
   * governance, so this costs no extra round trip for the roles that do not need them.
   */
  const me = useMe();
  const mayElevate = can(session.role, 'breakglass.request');
  const elevations = useBreakGlassSessions({ enabled: mayElevate });
  const coverage = useMemo(() => {
    // Until both answers are in, offer everything: the API still refuses, and filtering on a
    // pending query would empty the picker on every load.
    if (me.data === undefined) return null;
    if (mayElevate && !elevations.isSuccess) return null;
    const elevated = new Set(
      (elevations.data ?? [])
        .filter(
          (row) =>
            row.accessMode === 'read_write' &&
            row.state === 'active' &&
            row.requester.id === me.data.id,
        )
        .map((row) => row.instanceId),
    );
    return new Map(
      registryEntries.map((entry) => [
        entry.instanceId,
        workflowTargetCoverage({
          grants: me.data.roles,
          instanceId: entry.instanceId,
          elevated: elevated.has(entry.instanceId),
        }),
      ]),
    );
  }, [registryEntries, me.data, mayElevate, elevations.isSuccess, elevations.data]);

  const sourceOptions = registryEntries.filter((entry) => entry.workflowEligible);
  const targetOptions = useMemo(
    () =>
      registryEntries.filter(
        (entry) => entry.writeEligible && coverage?.get(entry.instanceId) !== 'uncovered',
      ),
    [registryEntries, coverage],
  );
  const withheldTargets = useMemo(
    () =>
      registryEntries.filter(
        (entry) => entry.writeEligible && coverage?.get(entry.instanceId) === 'uncovered',
      ),
    [registryEntries, coverage],
  );
  const notWriteEligible = registryEntries.filter((entry) => !entry.writeEligible);
  const notSourceEligible = registryEntries.filter((entry) => !entry.workflowEligible);

  /*
   * A target picked before the pre-flight answered can drop out of the list. Treat it as unchosen
   * rather than clearing state in an effect: the footer then disables on the same render the option
   * disappears, and the operator reads the rule instead of a stale selection.
   */
  const selectedTargetId = targetOptions.some((entry) => entry.instanceId === targetId)
    ? targetId
    : '';

  return (
    <Page>
      <PageHeader
        eyebrow="Automation workspace"
        title="Workflows"
        description="Connect installed products without writing glue code. Discovery comes from the integration registry; credentials are brokered and operation-scoped."
        actions={
          <>
            {mayAuthor ? (
              <Button variant="ghost" size="sm" onClick={() => setImportOpen(true)}>
                Import
              </Button>
            ) : null}
            {mayAuthor ? (
              <Button
                variant="primary"
                size="sm"
                icon={<Plus />}
                onClick={() => setOpen(true)}
                aria-describedby="new-workflow-note"
              >
                New workflow
              </Button>
            ) : null}
          </>
        }
        meta={
          <>
            <Badge tone="positive" size="sm">
              {countOf('active')} active
            </Badge>
            <Badge tone="neutral" size="sm">
              {countOf('draft')} draft
            </Badge>
            {workflows.isSuccess && rows.some((row) => row.state === 'validated') ? (
              <Badge tone="info" size="sm">
                {countOf('validated')} validated
              </Badge>
            ) : null}
            {workflows.isSuccess && rows.some((row) => row.state === 'disabled') ? (
              <Badge tone="neutral" size="sm">
                {countOf('disabled')} disabled
              </Badge>
            ) : null}
            {workflows.isSuccess && failed.length > 0 ? (
              <Badge tone="danger" size="sm">
                {countOf('failed')} failed
              </Badge>
            ) : null}
          </>
        }
      />

      {failed.length > 0 ? (
        <div className="mb-3 rounded-md border border-danger-border bg-danger-wash px-4 py-3">
          <p className="flex items-center gap-2 text-body font-semibold text-danger-strong">
            <CircleAlert className="size-4" aria-hidden /> Failed-run queue
          </p>
          <ul className="mt-2 space-y-1">
            {failed.map((workflow) => (
              <li
                key={workflow.id}
                className="flex flex-wrap items-center justify-between gap-2 text-meta"
              >
                <span className="text-muted">
                  <Link
                    to={`/workflows/${workflow.id}`}
                    className="font-medium text-text hover:text-link"
                  >
                    {workflow.name}
                  </Link>{' '}
                  · last run {formatRelative(workflow.lastRunAt ?? workflow.updatedAt)}
                </span>
                <Link
                  to={`/workflows/${workflow.id}`}
                  className="font-semibold text-link hover:underline"
                >
                  Inspect and replay
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <Panel>
        <PanelHeader
          eyebrow={`${rows.length} definition${rows.length === 1 ? '' : 's'}`}
          title="Workflow inventory"
          description="Every write to a system of record needs a named owner, an idempotency key, retry limits and failure alerting."
        />
        <AsyncPanel
          query={workflows}
          loading={
            <div className="p-4">
              <SkeletonLines lines={6} />
            </div>
          }
          loadingLabel="Loading the workflow inventory"
          renderError={(error, retry) => (
            <div className="p-4">
              <QueryError error={error} onRetry={retry} />
            </div>
          )}
        >
          {() => (
            <DataTable
              columns={WORKFLOW_COLUMNS}
              rows={rows}
              rowKey={workflowRowKey}
              renderRowLink={workflowRowLink}
              empty={
                <EmptyState
                  icon={<WorkflowIcon className="size-5" />}
                  title="No workflows yet"
                  description="Compose one from the operations discovered in the registry. A write target needs an operation-scoped credential, or a granted operation the platform can bound (C-11, ADR-BE-45)."
                />
              }
            />
          )}
        </AsyncPanel>
      </Panel>

      <p id="new-workflow-note" className="mt-3 text-micro text-faint">
        New workflows bind the source’s first read operation and the target’s first write operation
        from the registry. Activation stays blocked until validation passes and the write node holds
        a live write credential scope.
      </p>

      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="New workflow"
        description="Drafted from discovered operations. Credentials are brokered at activation; nothing is written until then."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={
                create.isPending || name.trim().length < 3 || !sourceId || !selectedTargetId
              }
              onClick={() =>
                create.mutate(
                  {
                    name: name.trim(),
                    // Omitted rather than sent as `''`: an empty string is not a description, and
                    // storing one made the whole workflow list fail its response schema.
                    ...(description.trim().length === 0 ? {} : { description: description.trim() }),
                    triggerType,
                    sourceInstanceId: sourceId,
                    targetInstanceId: selectedTargetId,
                  },
                  {
                    onSuccess: (workflow) => {
                      setOpen(false);
                      setName('');
                      setDescription('');
                      setSourceId('');
                      setTargetId('');
                      navigate(`/workflows/${workflow.id}`);
                    },
                  },
                )
              }
            >
              {create.isPending ? 'Drafting…' : 'Create draft'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {createProblem ? (
            <Callout tone="danger" title={createProblem.title}>
              {createProblem.detail} {createProblem.remediation ?? ''}
            </Callout>
          ) : null}
          <Field
            label="Name"
            required
            htmlFor="wf-name"
            /*
             * The three-character floor is enforced by disabling the footer button, which states
             * nothing: a two-character name left the dialog with no enabled action and no reason.
             * The hint makes the rule visible, and the control's `aria-describedby` carries it.
             */
            hint="At least three characters. It names the workflow in the inventory and the audit trail."
            {...(fieldError('name') ? { error: fieldError('name') } : {})}
          >
            <Input
              id="wf-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Invoice export to finance"
            />
          </Field>
          <Field
            label="Description"
            htmlFor="wf-description"
            hint="Optional. Shown in the workflow inventory."
          >
            <Textarea
              id="wf-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Nightly export of issued invoices into the finance ledger."
            />
          </Field>
          <Field
            label="Trigger"
            required
            htmlFor="wf-trigger"
            hint="Starting mode. The cron and timezone, or the polling interval, are set on the workflow's Trigger tab once it exists."
          >
            <Select
              id="wf-trigger"
              value={triggerType}
              onChange={(event) => setTriggerType(event.target.value as typeof triggerType)}
            >
              <option value="schedule">Schedule — cron in a named timezone</option>
              <option value="webhook">Webhook — inbound, authenticated</option>
              <option value="poll">Poll — minimum interval enforced</option>
              <option value="manual">Manual — run from the console</option>
            </Select>
          </Field>
          <Grid cols={2}>
            <Field
              label="Source"
              required
              htmlFor="wf-source"
              {...(fieldError('sourceInstanceId') ? { error: fieldError('sourceInstanceId') } : {})}
            >
              <Select
                id="wf-source"
                value={sourceId}
                onChange={(event) => setSourceId(event.target.value)}
              >
                <option value="">Choose a product…</option>
                {sourceOptions.map((entry) => (
                  <option key={entry.instanceId} value={entry.instanceId}>
                    {entry.entryKey} · {entry.product}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Write target"
              required
              htmlFor="wf-target"
              hint="Scoped credentials write directly (W1); an account-wide product appears once an operation is granted for it (W2)."
              {...(fieldError('targetInstanceId') ? { error: fieldError('targetInstanceId') } : {})}
            >
              <Select
                id="wf-target"
                value={selectedTargetId}
                onChange={(event) => setTargetId(event.target.value)}
              >
                <option value="">Choose a product…</option>
                {targetOptions.map((entry) => (
                  <option key={entry.instanceId} value={entry.instanceId}>
                    {entry.entryKey} · {entry.product}
                    {entry.writeMode === 'bounded' ? ' (bounded write)' : ''}
                  </option>
                ))}
              </Select>
            </Field>
          </Grid>
          {withheldTargets.length > 0 ? (
            <Callout
              tone="caution"
              title="Write targets outside your authority are withheld"
              action={
                mayElevate ? (
                  <Link
                    to="/governance/break-glass"
                    className="inline-flex items-center gap-1 whitespace-nowrap text-meta font-semibold text-link"
                  >
                    Request elevation <ArrowRight className="size-3" aria-hidden />
                  </Link>
                ) : undefined
              }
            >
              Withheld:{' '}
              {withheldTargets.map((entry) => `${entry.entryKey} ${entry.product}`).join(', ')}.
              {mayElevate
                ? ' R1 holds standing authority over the platform only, so writing through a product needs a read-write elevation, approved by a second party and time-boxed. Request one for the product you need, then create the draft.'
                : ' Ask the platform administrator for authority over that product.'}
            </Callout>
          ) : null}
          {notWriteEligible.length > 0 ? (
            <InlineNote>
              Not offered as a write target:{' '}
              {notWriteEligible
                .map((instance) => `${instance.entryKey} ${instance.product}`)
                .join(', ')}{' '}
              — either they expose no brokered credential at all, or they issue only account-wide
              credentials and no operation has been granted. Grant an operation on the
              instance&apos;s Write grants tab (ADR-BE-45), or keep the node read-only.
            </InlineNote>
          ) : null}
          {notSourceEligible.length > 0 ? (
            <InlineNote>
              Not offered as a source:{' '}
              {notSourceEligible
                .map((instance) => `${instance.entryKey} ${instance.product}`)
                .join(', ')}{' '}
              — the platform cannot broker any credential for them.
            </InlineNote>
          ) : null}
          <Callout tone="info" title="What gets created">
            A trigger node bound to the source’s first read operation and an action node bound to
            the target’s first write operation, both discovered in the registry. Any blocking issue
            is listed under the canvas; nothing runs until the definition validates and is
            activated.
          </Callout>
        </div>
      </Dialog>

      <Dialog
        open={importOpen}
        onOpenChange={(next) => {
          setImportOpen(next);
          if (!next) {
            setDocumentText('');
            setImportError(null);
          }
        }}
        title="Import a workflow"
        description="Paste a document exported from another environment. It lands as a disabled draft and must still be validated before activation."
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={importer.isPending || documentText.trim().length === 0}
              onClick={() => {
                setImportError(null);
                let parsed: unknown;
                try {
                  parsed = JSON.parse(documentText) as unknown;
                } catch {
                  setImportError('That is not valid JSON. Paste the exported document unchanged.');
                  return;
                }
                importer.mutate(parsed as WorkflowExport, {
                  onSuccess: (workflow) => {
                    setImportOpen(false);
                    setDocumentText('');
                    navigate(`/workflows/${workflow.id}`);
                  },
                });
              }}
            >
              {importer.isPending ? 'Importing…' : 'Import draft'}
            </Button>
          </>
        }
      >
        {importer.isError ? <QueryError error={importer.error} compact /> : null}
        <div className="space-y-3">
          <Field
            label="Export document"
            htmlFor="workflow-import"
            /*
             * The read error belongs to the field, not to a banner above it: as a `Field` error the
             * control owns it (`aria-invalid`, `aria-describedby`, `aria-errormessage`) and a screen
             * reader announces it with the textarea it applies to. As a banner it was an unowned
             * sentence that also outlived the document it described.
             */
            error={importError ?? undefined}
            hint="apiVersion seamnex.workflow/v1. Exported from a workflow workspace with the Export action."
          >
            <Textarea
              id="workflow-import"
              rows={12}
              value={documentText}
              spellCheck={false}
              placeholder={
                '{\n "apiVersion": "seamnex.workflow/v1",\n "exportedAt": "…",\n "irHash": "…",\n "workflow": { … }\n}'
              }
              onChange={(event) => {
                setImportError(null);
                setDocumentText(event.target.value);
              }}
            />
          </Field>
          <Callout tone="caution" title="Imported definitions are inert">
            Nothing runs until the draft passes validation and is activated, so an imported document
            cannot silently start writing to a system of record.
          </Callout>
        </div>
      </Dialog>
    </Page>
  );
}
