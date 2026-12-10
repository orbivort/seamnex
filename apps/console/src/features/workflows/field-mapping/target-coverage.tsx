import type { FieldDescriptor, NodeFields } from '@seamnex/domain';
import { Badge, Button, InlineNote } from '@seamnex/ui';

/**
 * What the right pane says about the target, once the ledger is filled.
 *
 * Three facts, in the order an author needs them: is this list trustworthy, are the product's
 * required fields covered, and what exactly will be sent. The preview is the answer to "did I map
 * the right thing?" that the old editor never gave — it showed names, never the resulting body.
 */
export function TargetCoverage({
  fields,
  declared,
  fieldsError,
  loading,
  refreshing,
  onRefresh,
  required,
  covered,
  missing,
  preview,
  mapped,
}: {
  fields: NodeFields | undefined;
  /**
   * ADR-BE-45: the fields this deployment's write grant declares.
   *
   * A bounded write is refused by the broker for any name outside this list, so when the product
   * publishes no schema of its own — `projects.write` has no form endpoint — this is the only list
   * whose names are guaranteed to be accepted. It was in the registry all along while the panel
   * said "manual entry", which told the author to guess names that would be refused.
   */
  declared: readonly FieldDescriptor[];
  fieldsError: string | null;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  required: number;
  covered: number;
  missing: readonly string[];
  preview: string;
  mapped: number;
}) {
  /*
   * `null` means "still reading". Without the explicit `loading` the unbound node — whose query is
   * disabled and will never answer — rendered "reading schema…" for as long as the drawer stayed
   * open, which is the one thing this panel must not do: claim work that is not happening.
   */
  const status =
    fields?.status ?? (fieldsError !== null ? 'unavailable' : loading ? null : 'unavailable');
  const detail =
    fields?.detail ??
    fieldsError ??
    (loading ? null : 'Bind an operation to this node before its fields can be read.');
  /**
   * The operation's own field list, not just the count of required ones.
   *
   * The panel was titled "Target fields" and showed a coverage sentence and a badge, so the only
   * way to learn a name the product accepts was to open the combobox and read the dropdown. The
   * schema was already in hand — it is the same list the combobox offers — and it is listed here
   * so a required field can be found without guessing.
   */
  const fromProduct = status === 'available';
  const fromGrant = !fromProduct && declared.length > 0;
  const accepted = fromProduct ? (fields?.fields ?? []) : declared;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-mono text-faint label-caps">Target fields</p>
        <div className="flex items-center gap-1.5">
          {fromProduct ? (
            <Badge tone="positive" size="sm">
              schema read
            </Badge>
          ) : fromGrant ? (
            <Badge tone="positive" size="sm">
              declared by write grant
            </Badge>
          ) : status === null ? (
            <Badge tone="neutral" size="sm">
              reading schema…
            </Badge>
          ) : (
            <Badge tone="caution" size="sm">
              manual entry
            </Badge>
          )}
          <Button size="sm" variant="ghost" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </Button>
        </div>
      </div>

      {fromProduct || fromGrant ? (
        <>
          {fromGrant ? (
            <p className="text-micro text-muted">
              The product publishes no field list for this operation, so these names come from its
              declared write grant — the exact body the broker sends and the only names it accepts.
            </p>
          ) : null}
          <p className="text-micro text-muted">
            {required === 0
              ? `${mapped} field${mapped === 1 ? '' : 's'} mapped. This operation marks no field as required.`
              : `${covered} of ${required} required fields mapped${missing.length === 0 ? '' : ` — still missing: ${missing.join(', ')}`}.`}
          </p>
          {accepted.length === 0 ? null : (
            <details className="rounded-xs border border-line bg-panel-soft">
              <summary className="cursor-pointer px-2 py-1.5 font-mono text-micro text-muted label-caps">
                {accepted.length} accepted field{accepted.length === 1 ? '' : 's'}
              </summary>
              <ul className="scroll-slim max-h-40 overflow-auto px-2 pb-2">
                {accepted.map((field) => (
                  <li key={field.name} className="flex items-center gap-2 py-0.5 text-micro">
                    <code className="min-w-0 flex-1 truncate font-mono text-text">
                      {field.name}
                    </code>
                    <span className="shrink-0 font-mono text-faint">{field.type}</span>
                    {field.required ? (
                      <Badge tone="caution" size="sm">
                        required
                      </Badge>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : status === null ? null : (
        <InlineNote>
          {detail ??
            'The product did not publish a field list, so target names are not checked. Manual entry still works.'}
        </InlineNote>
      )}

      <details className="rounded-xs border border-line bg-panel-soft" open={mapped > 0}>
        <summary className="cursor-pointer px-2 py-1.5 font-mono text-micro text-muted label-caps">
          Request body preview
        </summary>
        <pre className="scroll-slim max-h-40 overflow-auto px-2 pb-2 font-mono text-micro leading-relaxed text-text">
          {mapped === 0 ? '{}' : preview}
        </pre>
      </details>
    </div>
  );
}
