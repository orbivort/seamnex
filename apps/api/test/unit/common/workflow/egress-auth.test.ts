import { describe, expect, it } from 'vitest';
import {
  EGRESS_AUTH,
  egressAuthKind,
  egressAuthMissing,
} from '../../../../src/common/workflow/egress-auth';

/**
 * ADR-BE-45 guard 5 — a write is refused where the only credential the platform can present is an
 * interactive session, because the broker would be acting as a person.
 *
 * Two callers rely on this map: the broker, which applies the strategy, and authoring, which refuses
 * the write before a scope is minted. A product with no entry is refused as well: an unauthenticated
 * POST would surface as a `401` in the run panel instead of a statement about registration.
 */
describe('egress auth registry', () => {
  it('names the strategy for a registered product and nothing for an unregistered one', () => {
    expect(egressAuthKind('D09-01')).toBe('bearer');
    expect(egressAuthKind('D07-01')).toBe('session');
    expect(egressAuthKind('D99-99')).toBeNull();
  });

  it('reports a product with no credential without pretending it has one', () => {
    expect(egressAuthMissing('D01-01')).toBe(false);
    expect(egressAuthMissing('D99-99')).toBe(true);
  });

  it('keeps every declared strategy distinguishable by kind', () => {
    const kinds = Object.values(EGRESS_AUTH).map((entry) => entry.kind);

    expect(new Set(kinds)).toEqual(new Set(['basic', 'session', 'bearer']));
  });
});
