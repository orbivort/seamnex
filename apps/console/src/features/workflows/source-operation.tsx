import { useState } from 'react';
import { usePatchWorkflowNode, useRegistryOperations } from '@seamnex/api-client';
import type { WorkflowNode } from '@seamnex/domain';
import { InlineNote, Select } from '@seamnex/ui';
import { QueryError } from '@seamnex/shell';

type SourceOperationOption = {
  readonly id: string;
  readonly label: string;
  readonly mode: 'read' | 'write';
  readonly description: string;
  /** Whether the deployment publishes the endpoint a run needs to call it. */
  readonly callable: boolean;
};

/**
 * FR-5.2 — the operation the source step runs.
 *
 * The read step is drafted as the workflow's `trigger` node, and the trigger was explained rather
 * than edited: its inspector printed the operation's id as text, so the one control that binds an
 * operation (`PATCH /workflows/:id/nodes/:nodeId`) was reachable only from a *write* node's mapping
 * drawer. A source bound to the wrong read operation — or to none, which the draft leaves `null`
 * when the registry publishes no read operation — could not be repaired from the product at all.
 *
 * The picker is the same list the drawer offers, filtered to the node's own mode: the registry's
 * read operations for this product. Choosing one rewrites the label and summary with it, exactly as
 * `MappingWorkbench` does for a write operation, so the card and the drawer cannot disagree about
 * what the step runs.
 */
export function SourceOperation({
  workflowId,
  node,
  canAuthor,
}: {
  workflowId: string;
  node: WorkflowNode;
  canAuthor: boolean;
}) {
  const registry = useRegistryOperations(node.entryKey ?? '');
  const patch = usePatchWorkflowNode(workflowId);
  const [saved, setSaved] = useState<string | null>(null);

  const operations: readonly SourceOperationOption[] = (registry.data?.operations ?? [])
    .filter((entry) => entry.mode === node.mode)
    .map((entry) => ({
      id: entry.id,
      label: entry.label,
      mode: entry.mode,
      description: entry.description,
      /* `path` and `method` are what the compiler turns into a request; one without them is dead. */
      callable: entry.path !== undefined && entry.method !== undefined,
    }));
  const chosen = operations.find((entry) => entry.id === node.operation) ?? null;
  const caption = node.mode === 'write' ? 'Write operation' : 'Read operation';

  const choose = (id: string) => {
    const selected = operations.find((entry) => entry.id === id);
    if (selected === undefined || selected.id === node.operation) return;
    setSaved(null);
    patch.mutate(
      {
        nodeId: node.id,
        patch: { operation: selected.id, label: selected.label, summary: selected.description },
      },
      {
        onSuccess: () =>
          setSaved(
            `Source operation set to ${selected.label}. The definition needs validating again.`,
          ),
      },
    );
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-mono text-faint label-caps">{caption}</p>
        {patch.isPending ? <span className="text-micro text-faint">Saving…</span> : null}
      </div>
      {canAuthor ? (
        <Select
          aria-label={caption}
          value={node.operation ?? ''}
          disabled={patch.isPending || operations.length === 0}
          onChange={(event) => choose(event.target.value)}
        >
          {operations.length === 0 ? (
            /*
             * The control still names what this step runs: blanking it while the registry answers
             * made a bound node look unbound, and "empty" is the reason given below rather than a
             * value the author has to interpret.
             */
            <option value={node.operation ?? ''}>
              {node.operation ??
                (registry.isPending ? 'Loading operations…' : 'No operations published')}
            </option>
          ) : node.operation === null ? (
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
        <p className="font-mono text-micro text-text">{node.operation ?? 'No operation bound'}</p>
      )}

      {operations.length === 0 && registry.isPending ? (
        <p className="text-micro leading-snug text-faint">
          Reading the operations this product publishes. The picker opens when they arrive.
        </p>
      ) : null}
      {operations.length === 0 && !registry.isPending ? (
        <p className="text-micro leading-snug text-warning-strong">
          {node.product} publishes no operation this step can run. Pick another step, or ask an
          administrator to verify the registry entry for {node.entryKey ?? 'this product'}.
        </p>
      ) : null}
      {chosen === null ? null : (
        <p className="text-micro leading-snug text-faint">{chosen.description}</p>
      )}
      {chosen?.callable === false ? (
        <p className="text-micro leading-snug text-warning-strong">
          No endpoint is published for this operation, so a run cannot call it. Validation refuses
          the workflow until the registry entry carries a path and a method.
        </p>
      ) : null}
      {patch.isError ? <QueryError error={patch.error} compact /> : null}
      {saved === null ? null : (
        <p role="status" className="text-micro font-medium text-success-strong">
          {saved}
        </p>
      )}
      {canAuthor ? (
        <InlineNote>
          Changing the source operation files a new version and clears the validation. Check the
          paths already mapped on the steps it feeds before activating.
        </InlineNote>
      ) : null}
    </div>
  );
}
