import { useCallback, useMemo, useState } from 'react';
import {
  toProblem,
  useCreateWriteGrant,
  useRegistry,
  useRevokeWriteGrant,
  useWriteGrants,
} from '@seamnex/api-client';
import type { InstanceDetail, RegistryEntry, WriteGrantState } from '@seamnex/domain';
import {
  Badge,
  Button,
  Callout,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  Input,
  InlineNote,
  Panel,
  PanelHeader,
  Select,
  SkeletonLines,
  Textarea,
  defineColumns,
} from '@seamnex/ui';
import { formatDateTime, formatRelative } from '@seamnex/utils';
import { AsyncPanel } from '@seamnex/shell';

/**
 * ADR-BE-45 — the domain owner's write grants for one deployment.
 *
 * The table is the join of two facts: the operations the catalogue declares as bounded writes, and
 * the grants that exist for them. Showing only the grants would hide an operation nobody granted
 * (the common state after a catalogue change); showing only the catalogue would hide a grant whose
 * descriptor no longer matches. Both are rows here, with the digest verdict the API computed.
 */
type GrantRow = {
  readonly operation: string;
  readonly label: string;
  readonly declared: boolean;
  readonly grant: WriteGrantState | undefined;
};

function writeOperations(entry: RegistryEntry | undefined, grants: WriteGrantState[]): GrantRow[] {
  const rows = new Map<string, GrantRow>();
  for (const operation of entry?.operations ?? []) {
    // A write operation without a descriptor cannot be granted: the route refuses it, and the
    // catalogue has not declared the body the platform would bound. Only a granted operation that
    // has *lost* its descriptor is worth showing (it can still be revoked).
    if (operation.mode !== 'write' || operation.write === undefined) continue;
    rows.set(operation.id, {
      operation: operation.id,
      label: operation.label,
      declared: true,
      grant: undefined,
    });
  }
  for (const grant of grants) {
    const existing = rows.get(grant.operation);
    rows.set(grant.operation, {
      operation: grant.operation,
      label: existing?.label ?? grant.operation,
      declared: grant.declared,
      grant,
    });
  }
  return [...rows.values()].sort((left, right) => left.operation.localeCompare(right.operation));
}

export function WriteGrantsTab({ instance }: { instance: InstanceDetail }) {
  const registry = useRegistry();
  const grants = useWriteGrants(instance.id);
  const create = useCreateWriteGrant(instance.id);
  const revoke = useRevokeWriteGrant(instance.id);

  const [operation, setOperation] = useState('');
  const [justification, setJustification] = useState('');
  const [maxPerHour, setMaxPerHour] = useState('');
  const [reviewAt, setReviewAt] = useState('');
  const [touched, setTouched] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [revoking, setRevoking] = useState<GrantRow | null>(null);

  const entry = registry.data?.find((candidate) => candidate.instanceId === instance.id);
  const rows = useMemo(() => writeOperations(entry, grants.data ?? []), [entry, grants.data]);
  const granularity = entry?.credentialGranularity;

  /**
   * A grant exists only to bound an `account` product. Offering the form on a `scoped` deployment
   * would be a submit the route always refuses ("needs no grant"), so the tab explains W1 instead.
   */
  const grantable = useMemo(
    () => (granularity === 'account' ? rows.filter((row) => row.declared) : []),
    [granularity, rows],
  );

  const justificationError =
    justification.trim().length < 20 ? 'Write at least 20 characters of justification.' : null;
  const operationError = operation.length === 0 ? 'Choose an operation.' : null;
  // Blank means "use the catalogue's declared budget", which is what `submit` sends; only a value
  // the operator typed has to be a whole number inside the ceiling.
  const budget = Number(maxPerHour);
  const budgetError =
    maxPerHour.trim().length === 0 || (Number.isInteger(budget) && budget >= 1 && budget <= 3_600)
      ? null
      : 'Use a whole number between 1 and 3600.';
  /*
   * `<input type="date">` yields `YYYY-MM-DD` or nothing; anything else arriving here (a paste, an
   * automation) would make `toISOString()` throw inside submit, which reads as a dead button.
   */
  const reviewDate = reviewAt.trim().length === 0 ? null : new Date(`${reviewAt}T00:00:00Z`);
  const reviewError =
    reviewDate === null || !Number.isNaN(reviewDate.getTime()) ? null : 'Use a valid date.';

  /*
   * The panel is shown for every deployment the operator may decide credentials for, not only for
   * account-wide ones, so the copy follows the recorded granularity. Asserting "issues account-wide
   * credentials" on a `scoped` product told the operator a false fact and left a permanently
   * disabled button with no explanation.
   *
   * This header is painted before `AsyncPanel` chooses a body, so it has to survive the same two
   * states the body does. Reading no granularity yet is not "this deployment is missing", and a
   * failed read is not "its granularity is X": both used to fall through to the missing-deployment
   * copy, which flashed for one frame after the tab opened.
   */
  const description = registry.isPending
    ? `Reading how ${instance.product} issues credentials…`
    : registry.isError
      ? `The registry could not be read, so ${instance.product}'s credential granularity is unknown and a write grant cannot be offered until it is available.`
      : granularity === 'scoped'
        ? `${instance.product} issues per-operation credentials, so the platform bounds each write itself. There is nothing to grant here.`
        : granularity === 'account'
          ? `${instance.product} issues account-wide credentials, so a write is allowed only for an operation the domain owner has granted here. The grant is bound to the catalogue's declared request shape; a catalogue change invalidates it until it is re-verified.`
          : granularity === 'none'
            ? `${instance.product} exposes no API credential, so the platform cannot broker a write to it. There is nothing to grant here.`
            : `${instance.product} is not in the registry yet, so its credential granularity cannot be read. Rebuild the registry and reload.`;
  const empty =
    granularity === 'scoped'
      ? {
          title: 'No grant is needed',
          description:
            'This product issues a credential already bounded to an operation (W1), so a workflow may write it directly. Grants exist for account-wide products only (ADR-BE-45).',
        }
      : granularity === 'account'
        ? {
            title: 'No bounded write operations',
            description:
              'The catalogue declares no create operation with a write descriptor for this product, so there is nothing to grant. Writes need a declared endpoint, body and natural key (ADR-BE-45).',
          }
        : granularity === 'none'
          ? {
              title: 'No brokered credential',
              description:
                'The product exposes no API credential, so no workflow may write to it (C-11). There is no operation to grant.',
            }
          : {
              title: 'Deployment not in the registry',
              description:
                'The registry has no entry for this deployment, so its write operations cannot be determined. Rebuild the registry, then reload.',
            };

  const problem = create.error ? toProblem(create.error) : null;
  const revokeProblem = revoke.error ? toProblem(revoke.error) : null;
  // Stable identities: the column memo must not be rebuilt because a mutation object was.
  const { reset: resetCreate } = create;
  const { reset: resetRevoke } = revoke;

  const openForm = useCallback(
    (preselect?: string) => {
      setOperation(preselect ?? grantable[0]?.operation ?? '');
      setJustification('');
      setMaxPerHour('');
      setReviewAt('');
      setTouched(false);
      resetCreate();
      setFormOpen(true);
    },
    [grantable, resetCreate],
  );

  const submit = () => {
    setTouched(true);
    if (
      operationError !== null ||
      justificationError !== null ||
      budgetError !== null ||
      reviewError !== null
    )
      return;
    create.mutate(
      {
        operation,
        justification: justification.trim(),
        ...(maxPerHour.trim().length === 0 ? {} : { maxPerHour: budget }),
        ...(reviewDate === null ? {} : { reviewAt: reviewDate.toISOString() }),
      },
      { onSuccess: () => setFormOpen(false) },
    );
  };

  const columns = useMemo(
    () =>
      defineColumns<GrantRow>([
        {
          id: 'operation',
          header: 'Operation',
          primary: true,
          mono: true,
          nowrap: true,
          cell: (row) => row.operation,
        },
        {
          id: 'label',
          header: 'Label',
          hideBelow: 'lg',
          cell: (row) => (
            <span className="text-meta text-muted">
              {row.declared ? row.label : 'no longer declared'}
            </span>
          ),
        },
        {
          id: 'state',
          header: 'State',
          cell: (row) => <GrantStateBadge row={row} />,
        },
        {
          id: 'budget',
          header: 'Budget',
          align: 'right',
          hideBelow: 'md',
          cell: (row) =>
            row.grant === undefined ? (
              <span className="text-micro text-faint">—</span>
            ) : (
              <span className="font-mono text-micro text-muted">{row.grant.maxPerHour}/h</span>
            ),
        },
        {
          id: 'granted',
          header: 'Granted',
          hideBelow: 'xl',
          cell: (row) =>
            row.grant === undefined ? (
              <span className="text-micro text-faint">—</span>
            ) : (
              <span className="text-micro text-muted" title={formatDateTime(row.grant.grantedAt)}>
                {formatRelative(row.grant.grantedAt)} · {row.grant.grantedBy}
              </span>
            ),
        },
        {
          id: 'action',
          header: '',
          align: 'right',
          width: '180px',
          cell: (row) =>
            row.grant === undefined ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={!row.declared}
                onClick={() => openForm(row.operation)}
              >
                Grant write
              </Button>
            ) : (
              <span className="flex justify-end gap-1">
                {row.grant.digestCurrent ? null : (
                  <Button variant="secondary" size="sm" onClick={() => openForm(row.operation)}>
                    Re-verify
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    resetRevoke();
                    setRevoking(row);
                  }}
                >
                  Revoke
                </Button>
              </span>
            ),
        },
      ]),
    [openForm, resetRevoke],
  );

  return (
    <div className="space-y-3">
      <Panel>
        <PanelHeader
          title="Operation write grants"
          description={description}
          actions={
            granularity === 'account' ? (
              <Button
                variant="primary"
                size="sm"
                disabled={grantable.length === 0 || registry.isError}
                onClick={() => openForm()}
              >
                Grant write
              </Button>
            ) : undefined
          }
        />
        <AsyncPanel
          query={grants}
          loading={
            <div className="p-4">
              <SkeletonLines lines={5} />
            </div>
          }
          loadingLabel="Loading write grants"
        >
          {() => {
            /*
             * The declared operation list comes from the registry, not from this query. Showing the
             * empty state while that read is in flight — or after it failed — told the operator "the
             * catalogue declares nothing", a different fact with no repair.
             *
             * `isPending`, not `isLoading`: the latter is only true while a fetch is in flight, so
             * the tick before the observer starts one rendered `granularity === undefined` and told
             * the operator the deployment was missing from the registry.
             */
            if (registry.isPending) {
              return (
                <div className="p-4">
                  <SkeletonLines lines={3} />
                </div>
              );
            }
            if (registry.isError) {
              const liveGrants = grants.data ?? [];
              return (
                <div className="space-y-3 p-3">
                  <Callout
                    tone="caution"
                    title="Catalogue operations could not be read"
                    action={
                      <Button variant="secondary" size="sm" onClick={() => void registry.refetch()}>
                        Retry
                      </Button>
                    }
                  >
                    {liveGrants.length > 0
                      ? 'The live grants below are real, but the declared operation list is unavailable: no new grant can be offered and an ungranted operation is not shown.'
                      : 'Without the declared operation list this screen cannot tell whether the catalogue offers a bounded write, so it shows this error instead of claiming there is nothing to grant.'}
                  </Callout>
                  {liveGrants.length > 0 ? (
                    <DataTable
                      columns={columns}
                      rows={rows}
                      rowKey={(row) => row.operation}
                      dense
                      caption="Live grants, with the catalogue unavailable."
                    />
                  ) : null}
                </div>
              );
            }
            /*
             * A `scoped` product needs no grant and a `none` one cannot be granted, so a table of
             * declared writes would offer a form the route always refuses. An unresolved entry
             * still shows any live grants: they are real, and the table says which are undeclared.
             */
            if (granularity === 'scoped' || granularity === 'none' || rows.length === 0) {
              return <EmptyState title={empty.title} description={empty.description} />;
            }
            return (
              <DataTable
                columns={columns}
                rows={rows}
                rowKey={(row) => row.operation}
                dense
                caption="Declared write operations and their live grants."
              />
            );
          }}
        </AsyncPanel>
        {granularity === 'account' ? (
          <div className="border-t border-line px-4 py-2">
            <InlineNote>
              A grant authorises one operation on this deployment, up to the hourly budget. Revoking
              it also revokes any live write scope that named the operation, so the next run fails
              closed.
            </InlineNote>
          </div>
        ) : null}
      </Panel>

      <Dialog
        open={formOpen}
        onOpenChange={(next) => (next ? undefined : setFormOpen(false))}
        title="Grant write for one operation"
        description="The decision is recorded in the audit trail with the catalogue descriptor's digest, so it can be read back and re-verified later."
        footer={
          <>
            <Button variant="ghost" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submit} disabled={create.isPending}>
              {create.isPending ? 'Recording…' : 'Record grant'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="Operation" htmlFor="write-grant-operation" required>
            <Select
              id="write-grant-operation"
              value={operation}
              onChange={(event) => setOperation(event.target.value)}
            >
              {grantable.map((row) => (
                <option key={row.operation} value={row.operation}>
                  {row.operation} — {row.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field
            label="Justification"
            htmlFor="write-grant-justification"
            required
            hint="Why this operation, and what bounds the risk. Kept on the grant and in the audit trail."
          >
            <Textarea
              id="write-grant-justification"
              rows={3}
              value={justification}
              onChange={(event) => setJustification(event.target.value)}
              invalid={touched && justificationError !== null}
            />
          </Field>
          {touched && justificationError !== null ? (
            <p role="alert" className="text-meta font-medium text-danger">
              {justificationError}
            </p>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Maximum per hour"
              htmlFor="write-grant-budget"
              hint="Defaults to the catalogue's declared budget."
            >
              <Input
                id="write-grant-budget"
                inputMode="numeric"
                placeholder="60"
                value={maxPerHour}
                onChange={(event) => setMaxPerHour(event.target.value)}
                invalid={touched && budgetError !== null}
              />
            </Field>
            <Field
              label="Review by"
              htmlFor="write-grant-review"
              optionalLabel="optional"
              hint="A date the owner intends to look at the grant again."
            >
              <Input
                id="write-grant-review"
                type="date"
                value={reviewAt}
                onChange={(event) => setReviewAt(event.target.value)}
              />
            </Field>
          </div>
          {touched && budgetError !== null ? (
            <p role="alert" className="text-meta font-medium text-danger">
              {budgetError}
            </p>
          ) : null}
          {touched && reviewError !== null ? (
            <p role="alert" className="text-meta font-medium text-danger">
              {reviewError}
            </p>
          ) : null}
          {touched && operationError !== null ? (
            <p role="alert" className="text-meta font-medium text-danger">
              {operationError}
            </p>
          ) : null}

          {problem ? (
            <div
              role="alert"
              className="rounded-sm border border-danger-border bg-danger-soft px-3.5 py-3"
            >
              <p className="text-body font-semibold text-danger-strong">{problem.title}</p>
              <p className="mt-1 text-body leading-snug text-muted">{problem.detail}</p>
            </div>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={revoking !== null}
        onOpenChange={(next) => (next ? undefined : setRevoking(null))}
        title={`Revoke write grant for ${revoking?.operation ?? ''}?`}
        description="A write for this operation is refused from the next call, and any live write scope that named it is revoked with it. A new grant can be taken later."
        footer={
          <>
            <Button variant="ghost" onClick={() => setRevoking(null)}>
              Keep grant
            </Button>
            <Button
              variant="danger"
              disabled={revoke.isPending}
              onClick={() => {
                if (revoking === null) return;
                revoke.mutate(revoking.operation, { onSuccess: () => setRevoking(null) });
              }}
            >
              {revoke.isPending ? 'Revoking…' : 'Revoke grant'}
            </Button>
          </>
        }
      >
        {revokeProblem ? (
          <div
            role="alert"
            className="rounded-sm border border-danger-border bg-danger-soft px-3.5 py-3"
          >
            <p className="text-body font-semibold text-danger-strong">{revokeProblem.title}</p>
            <p className="mt-1 text-body leading-snug text-muted">{revokeProblem.detail}</p>
          </div>
        ) : (
          <p className="text-body text-muted">
            {revoking?.grant?.justification ?? 'No justification recorded.'}
          </p>
        )}
      </Dialog>
    </div>
  );
}

function GrantStateBadge({ row }: { row: GrantRow }) {
  if (!row.declared) {
    return (
      <Badge tone="danger" size="sm">
        not declared
      </Badge>
    );
  }
  if (row.grant === undefined) {
    return (
      <Badge tone="neutral" size="sm">
        not granted
      </Badge>
    );
  }
  if (!row.grant.digestCurrent) {
    return (
      <Badge tone="caution" size="sm">
        re-verify
      </Badge>
    );
  }
  return (
    <Badge tone="positive" size="sm">
      bounded
    </Badge>
  );
}
