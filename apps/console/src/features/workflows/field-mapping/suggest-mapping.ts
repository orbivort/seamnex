import { MAPPING_TRANSFORMS, type FieldDescriptor } from '@seamnex/domain';
import { targetGuessFor, type SampleField, type SampleFieldType } from './parse-sample';

/**
 * FR-5.5 — what the workbench can fill in for the author, and why.
 *
 * The ledger used to start empty and stay empty until someone typed both sides. Two failures
 * followed: a path typed from memory (`lead.mail`) that the product does not accept, and a target
 * guessed from the leaf name that differs from the product's own spelling (`email` against
 * `emailAddress`). Matching here is deliberately narrow — an exact name, the same name without
 * punctuation, or a name that is a prefix of the field (`email` → `emailAddress`). A guess that is
 * merely plausible is offered for review with its reason, never written as if it were certain.
 */

export type SuggestionMatch = 'exact' | 'case' | 'punctuation' | 'prefix' | 'name-only';

export type MappingSuggestion = {
  readonly from: string;
  readonly to: string;
  /**
   * A conversion the pairing needs, taken from the closed catalogue in `@seamnex/domain`. `null`
   * means a plain copy. It is set only when the sample's type and the target's type differ, so an
   * ordinary string-to-string row never gains a conversion it did not need.
   */
  readonly transform: string | null;
  /** Why this pair was suggested, in the words the panel shows beside it. */
  readonly reason: string;
  readonly match: SuggestionMatch;
};

/** Case and punctuation folded, so `emailAddress`, `email_address` and `EmailAddress` compare. */
export function foldFieldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The human label of a catalogue conversion; the raw name when the row names something else. */
export function transformLabel(name: string): string {
  return MAPPING_TRANSFORMS.find((transform) => transform.name === name)?.label ?? name;
}

/**
 * The conversion that carries a sampled type to the type the product declares, or `null`.
 *
 * Only pairs a closed catalogue entry can bridge are offered: text to a number, a number to text, a
 * string to a date. Anything else (a list to a string) has no truthful conversion, and inventing one
 * would put a value the author did not choose into the request body.
 */
export function conversionFor(
  source: SampleFieldType,
  target: FieldDescriptor['type'],
): string | null {
  if (source === 'unknown' || source === 'null' || source === 'array' || source === 'object') {
    return null;
  }
  switch (target) {
    case 'string':
      return source === 'number' || source === 'boolean' ? 'text' : null;
    case 'number':
      return source === 'string' || source === 'boolean' ? 'number' : null;
    case 'boolean':
      return source === 'string' || source === 'number' ? 'boolean' : null;
    case 'date':
      return source === 'string' ? 'date_iso' : null;
    default:
      return null;
  }
}

/**
 * One suggestion per source field, never reusing a target.
 *
 * `excludeTargets` carries the fields the draft already writes, so "suggest the rest" cannot propose
 * a second value for a field the product accepts once. Targets are claimed in source order: the
 * first field wins, which is the same order the ledger renders, so the panel reads top to bottom.
 */
export function suggestMappings(
  sources: readonly SampleField[],
  targets: readonly FieldDescriptor[],
  excludeTargets: ReadonlySet<string> = new Set(),
): readonly MappingSuggestion[] {
  const claimed = new Set([...excludeTargets].map(foldFieldName));
  const suggestions: MappingSuggestion[] = [];

  for (const source of sources) {
    const leaf = targetGuessFor(source.path);
    if (leaf.length === 0) continue;

    /*
     * With no schema there is nothing to match against, so the leaf name is the only advice the
     * console can give — the same behaviour the manual-entry path always had.
     */
    if (targets.length === 0) {
      const key = foldFieldName(leaf);
      if (key.length === 0 || claimed.has(key)) continue;
      claimed.add(key);
      suggestions.push({
        from: source.path,
        to: leaf,
        transform: null,
        reason: 'name from the path',
        match: 'name-only',
      });
      continue;
    }

    const match = matchTarget(leaf, targets, claimed);
    if (match === null) continue;
    claimed.add(foldFieldName(match.field.name));
    suggestions.push({
      from: source.path,
      to: match.field.name,
      transform: conversionFor(source.type, match.field.type),
      reason: match.reason,
      match: match.match,
    });
  }

  return suggestions;
}

function matchTarget(
  leaf: string,
  targets: readonly FieldDescriptor[],
  claimed: ReadonlySet<string>,
): { field: FieldDescriptor; match: SuggestionMatch; reason: string } | null {
  const foldedLeaf = foldFieldName(leaf);
  const available = targets.filter(
    (field) => field.name.trim().length > 0 && !claimed.has(foldFieldName(field.name)),
  );

  const exact = available.find((field) => field.name === leaf);
  if (exact !== undefined) return { field: exact, match: 'exact', reason: 'same name' };

  const sameName = available.find((field) => foldFieldName(field.name) === foldedLeaf);
  if (sameName !== undefined) {
    const onlyCase = sameName.name.toLowerCase() === leaf.toLowerCase();
    return {
      field: sameName,
      match: onlyCase ? 'case' : 'punctuation',
      reason: onlyCase ? 'same name, different case' : 'same name without punctuation',
    };
  }

  /*
   * A prefix is only a suggestion when the source leaf is a real word: `email` is part of
   * `emailAddress`, but `id` is part of `identifier` and would bind the wrong field.
   */
  if (foldedLeaf.length < 4) return null;
  const prefixed = available
    .filter((field) => foldFieldName(field.name).startsWith(foldedLeaf))
    .sort((left, right) => left.name.length - right.name.length)[0];
  if (prefixed === undefined) return null;
  return { field: prefixed, match: 'prefix', reason: `name starts with “${leaf}”` };
}
