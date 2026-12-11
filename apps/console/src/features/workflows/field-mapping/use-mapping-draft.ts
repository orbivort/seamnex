import { useMemo, useState } from 'react';
import { mappedValueExpression, transformOutput } from '@seamnex/domain';
import type { FieldDescriptor, FieldMapping, WorkflowNode } from '@seamnex/domain';
import { conversionFor, foldFieldName, transformLabel } from './suggest-mapping';
import type { SampleFieldType } from './parse-sample';

export type RowIssue = { readonly from: string | null; readonly to: string | null };

/** Extra knowledge the validation uses only to explain a row better; never to invent an error. */
export type ReviewContext = {
  /** The fields the target operation accepts, with their types, when the product published them. */
  readonly accepted?: readonly FieldDescriptor[];
  /** The type each source path carried in the sample or field list. */
  readonly sourceTypes?: ReadonlyMap<string, SampleFieldType>;
};

/**
 * A draft row: the mapping the API stores, plus the identity the ledger renders.
 *
 * The identity cannot be derived from `from`/`to` — those change on every keystroke, so a row keyed
 * by them was remounted per character and the caret was lost mid-word. It also cannot be the array
 * index: removing row 2 would leave the element of row 3 under the wrong key. The wire type stays
 * `FieldMapping`; this id never leaves the drawer.
 */
export type DraftRow = FieldMapping & {
  readonly id: string;
  /**
   * The row was filled in by the suggestion engine rather than typed. It is a rendering concern
   * like `id` — the wire mapping never carries it — and it is what lets the ledger say "check this
   * target" without keeping a second copy of the draft in component state.
   */
  readonly suggested?: boolean;
};

let rowSeq = 0;
const nextRowId = (): string => {
  rowSeq += 1;
  return `row-${rowSeq}`;
};

const toDraftRow = (mapping: FieldMapping): DraftRow => ({ ...mapping, id: nextRowId() });
const toDraftRows = (mappings: readonly FieldMapping[]): DraftRow[] => mappings.map(toDraftRow);

/**
 * The rows as the API stores them: the id is a rendering concern, not part of the definition.
 *
 * FR-5.5 — everything `FieldMappingSchema` declares is carried, not just the two sides. This used to
 * rebuild each row as `{from, to, transform}`, so saving a mapping silently discarded `required`,
 * `onMissing` and `defaultValue`: an imported definition lost its missing-value policy the first
 * time anyone opened the drawer and pressed save.
 */
export function toFieldMappings(rows: readonly DraftRow[]): FieldMapping[] {
  return rows.map(toWireMapping);
}

function toWireMapping(mapping: FieldMapping): FieldMapping {
  return {
    from: mapping.from,
    to: mapping.to,
    transform: mapping.transform,
    // Sent explicitly so the stored value stops depending on which client wrote the row; `onMissing`
    // is omitted when absent because the contract's enum does not accept `null`.
    required: mapping.required ?? false,
    ...(mapping.onMissing === undefined || mapping.onMissing === null
      ? {}
      : { onMissing: mapping.onMissing }),
    defaultValue: mapping.defaultValue ?? null,
  };
}

/**
 * What a save would store, as text.
 *
 * Both the "dirty" comparison and the confirmation message go through it, so an id — or the key
 * order of the object the API returned — can never make an unchanged draft look edited. It reads the
 * same normalised shape the save sends, so a row fetched without a `required` key compares equal to
 * the same row after a round trip.
 */
export function serializeRows(rows: readonly DraftRow[] | readonly FieldMapping[]): string {
  return JSON.stringify(rows.map(toWireMapping));
}

/**
 * The draft and its validation, kept out of the component so the rules can be tested without a
 * render.
 *
 * The draft is keyed by the value it was taken from. A save refetches the workflow, and a plain
 * `useState(node.mappings)` kept showing the empty draft the editor opened with — "No field mapping
 * yet" on a node that had two, which reads as if the save had failed.
 */
export function useMappingDraft(node: WorkflowNode) {
  const baseline = serializeRows(node.mappings);
  const [draft, setDraft] = useState<{ key: string; rows: DraftRow[] }>(() => ({
    key: baseline,
    rows: toDraftRows(node.mappings),
  }));
  /*
   * What the last save sent. Without it the drawer stayed "dirty" until the refetch landed, so a
   * second click on Close asked to discard mappings that had just been saved.
   */
  const [saved, setSaved] = useState<string | null>(null);
  /*
   * The rows of a refetched node, given ids once per version of its mappings. Rebuilding them on
   * every render would give each row a new id each time and remount the inputs the same way the
   * value-derived key did.
   */
  const refetched = useMemo(() => toDraftRows(node.mappings), [node.mappings]);
  const rows = draft.key === baseline ? draft.rows : refetched;
  const setRows = (next: DraftRow[] | ((current: DraftRow[]) => DraftRow[])) => {
    setDraft({ key: baseline, rows: typeof next === 'function' ? next(rows) : next });
  };

  return {
    rows,
    dirty: serializeRows(rows) !== (saved ?? baseline),
    markSaved: (value: string) => setSaved(value),
    replace: (index: number, patch: Partial<FieldMapping>) => {
      setRows((current) =>
        current.map((row, position) => (position === index ? { ...row, ...patch } : row)),
      );
    },
    remove: (index: number) => {
      setRows((current) => current.filter((_, position) => position !== index));
    },
    add: (from: string, to: string, transform: string | null = null, suggested = false) => {
      setRows((current) => [...current, { id: nextRowId(), from, to, transform, suggested }]);
    },
    addMany: (
      pairs: readonly {
        from: string;
        to: string;
        transform?: string | null;
        suggested?: boolean;
      }[],
    ) => {
      if (pairs.length === 0) return;
      setRows((current) => [
        ...current,
        ...pairs.map((pair) => ({
          id: nextRowId(),
          from: pair.from,
          to: pair.to,
          transform: pair.transform ?? null,
          suggested: pair.suggested ?? false,
        })),
      ]);
    },
    clear: () => setRows([]),
  };
}

/**
 * One issue per side, because an empty target and a duplicate source need different corrections.
 * `knownFields` is `null` whenever the product did not publish a schema — the absence of knowledge
 * is not a reason to report an error.
 *
 * The message is the correction, not a verdict: "another row already writes this field" says what
 * happened but not what to do about it, and the author was left comparing rows by eye. Every issue
 * below therefore names the next action.
 */
export function validateRows(
  rows: readonly FieldMapping[],
  knownFields: ReadonlySet<string> | null,
  context: ReviewContext = {},
): (RowIssue | null)[] {
  return reviewRows(rows, knownFields, context).issues;
}

/**
 * The blocking issues and the advisory hints, in one pass.
 *
 * A hint is deliberately not an error: a type mismatch is the product's shape, not a broken row, and
 * refusing to save until the author applies a conversion would strand a mapping that may well be
 * accepted. The ledger shows hints in the warning tone and the save stays available.
 */
export function reviewRows(
  rows: readonly FieldMapping[],
  knownFields: ReadonlySet<string> | null,
  context: ReviewContext = {},
): { issues: (RowIssue | null)[]; hints: (RowIssue | null)[] } {
  /*
   * Counted on the trimmed values, because `save` sends trimmed values: `' lead.email'` and
   * `'lead.email'` looked like two sources here and arrived at the product as one field written
   * twice — the duplicate the ledger exists to prevent.
   */
  const fromCounts = new Map<string, number>();
  const toCounts = new Map<string, number>();
  for (const row of rows) {
    const from = row.from.trim();
    const to = row.to.trim();
    if (from.length > 0) fromCounts.set(from, (fromCounts.get(from) ?? 0) + 1);
    if (to.length > 0) toCounts.set(to, (toCounts.get(to) ?? 0) + 1);
  }

  const acceptedNames = context.accepted?.map((field) => field.name) ?? [...(knownFields ?? [])];

  const issues = rows.map((row) => {
    const from = row.from.trim();
    const to = row.to.trim();
    const fromIssue =
      from.length === 0
        ? 'Source path is required. Pick a field from the left, or type its path.'
        : (fromCounts.get(from) ?? 0) > 1
          ? 'This path is already mapped by another row. Each source path can be mapped once.'
          : null;
    const toIssue =
      to.length === 0
        ? 'Target field is required. Pick a name this operation accepts.'
        : (toCounts.get(to) ?? 0) > 1
          ? 'Another row already writes this field. The product takes one value per field.'
          : knownFields !== null && !knownFields.has(to)
            ? unknownTargetMessage(to, acceptedNames)
            : null;
    return fromIssue === null && toIssue === null ? null : { from: fromIssue, to: toIssue };
  });

  const hints = rows.map((row, index) => {
    // A row that cannot be saved is already explained; a second sentence would bury the fix.
    if (issues[index] !== null) return null;
    const target = context.accepted?.find((field) => field.name === row.to.trim());
    const sourceType = context.sourceTypes?.get(row.from.trim());
    if (target === undefined || sourceType === undefined) return null;
    const hint = typeMismatch(row, target, sourceType);
    return hint === null ? null : { from: null, to: hint };
  });

  return { issues, hints };
}

function unknownTargetMessage(to: string, accepted: readonly string[]): string {
  const nearest = nearestAccepted(to, accepted);
  if (nearest === null) {
    return 'Not a field this operation accepts. Open “Target fields” to see the accepted names.';
  }
  return `Not a field this operation accepts. The closest accepted name is “${nearest}”.`;
}

const SOURCE_NOUN: Record<SampleFieldType, string> = {
  string: 'text',
  number: 'a number',
  boolean: 'yes/no',
  null: 'null',
  array: 'a list',
  object: 'an object',
  unknown: 'a value',
};

const TARGET_NOUN: Record<FieldDescriptor['type'], string> = {
  string: 'text',
  number: 'a number',
  boolean: 'yes/no',
  date: 'a date',
  object: 'an object',
  array: 'a list',
  unknown: 'a value',
};

/** What each conversion hands to the product, in the same words as the target types. */
const OUTPUT_NOUN: Record<string, string> = {
  text: 'text',
  number: 'a number',
  integer: 'a whole number',
  boolean: 'yes/no',
  date: 'a date',
  datetime: 'a date and time',
};

/** Which target types each conversion's output can satisfy. */
const OUTPUT_FITS: Record<string, readonly FieldDescriptor['type'][]> = {
  text: ['string'],
  number: ['number'],
  integer: ['number'],
  boolean: ['boolean'],
  date: ['date'],
  datetime: ['date'],
};

/** Which target types a sampled value satisfies without a conversion. */
const SOURCE_FITS: Record<SampleFieldType, readonly FieldDescriptor['type'][]> = {
  string: ['string'],
  number: ['number'],
  boolean: ['boolean'],
  null: [],
  array: ['array'],
  object: ['object'],
  unknown: [],
};

function typeMismatch(
  row: FieldMapping,
  target: FieldDescriptor,
  sourceType: SampleFieldType,
): string | null {
  const targetType = target.type;
  if (targetType === 'unknown') return null;
  const output = transformOutput(row.transform);
  if (output !== null) {
    if ((OUTPUT_FITS[output] ?? []).includes(targetType)) return null;
    return `The “${transformLabel(row.transform ?? '')}” conversion produces ${OUTPUT_NOUN[output] ?? output}, but “${target.name}” expects ${TARGET_NOUN[targetType]}. Choose a conversion with the right output.`;
  }
  if (sourceType === 'null' || sourceType === 'unknown') return null;
  if (SOURCE_FITS[sourceType].includes(targetType)) return null;
  const conversion = conversionFor(sourceType, targetType);
  if (conversion === null) {
    return `“${target.name}” expects ${TARGET_NOUN[targetType]}, but this path sends ${SOURCE_NOUN[sourceType]}, and no conversion bridges the two. Map a different source field.`;
  }
  return `“${target.name}” expects ${TARGET_NOUN[targetType]}, but this path sends ${SOURCE_NOUN[sourceType]}. Add the ${transformLabel(conversion)} conversion under the target field.`;
}

/** The accepted name a typo is closest to, or `null` when nothing is close enough to suggest. */
function nearestAccepted(name: string, accepted: readonly string[]): string | null {
  const folded = foldFieldName(name);
  let best: { name: string; distance: number } | null = null;
  for (const candidate of accepted) {
    const distance = editDistance(folded, foldFieldName(candidate));
    if (distance > 2 || distance >= folded.length) continue;
    if (best === null || distance < best.distance) best = { name: candidate, distance };
  }
  return best?.name ?? null;
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0] ?? 0;
    previous[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const above = previous[column] ?? 0;
      previous[column] =
        left[row - 1] === right[column - 1]
          ? diagonal
          : Math.min(diagonal, above, previous[column - 1] ?? 0) + 1;
      diagonal = above;
    }
  }
  return previous[right.length] ?? 0;
}

/** How many of the product's required fields are covered by the draft. */
export function requiredCoverage(
  rows: readonly FieldMapping[],
  fields: readonly FieldDescriptor[],
): { required: number; covered: number; missing: readonly string[] } {
  const written = new Set(rows.map((row) => row.to.trim()));
  const required = fields.filter((field) => field.required);
  const missing = required.filter((field) => !written.has(field.name)).map((field) => field.name);
  return { required: required.length, covered: required.length - missing.length, missing };
}

/**
 * The compiled body, as the platform will send it.
 *
 * FR-5.5 — the preview goes through the same function the compiler uses (`mappedValueExpression`),
 * so a row with a conversion or a missing-value guard reads the way it will run. Deriving the text
 * from `mappingExpression` alone meant the preview showed `{{ $json.amount }}` for a row that sends
 * `Number($json.amount)`, and the guard the author set was invisible until the run.
 *
 * A row with one side still empty is left out: the preview is a claim about what will be sent, and
 * `{{ $json. }}` is neither what the author means nor something the save would accept.
 */
export function bodyPreview(rows: readonly FieldMapping[]): string {
  const body: Record<string, string> = {};
  for (const row of rows) {
    const to = row.to.trim();
    const from = row.from.trim();
    if (to.length === 0 || from.length === 0) continue;
    // The compiler prefixes the value with `=` to make n8n treat it as an expression; the preview
    // shows the expression itself, which is what the author is reading.
    body[to] = mappedValueExpression({ ...row, to, from }).replace(/^=/, '');
  }
  return JSON.stringify(body, null, 2);
}
