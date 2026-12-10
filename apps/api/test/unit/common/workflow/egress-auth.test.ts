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
 *
 * Every installed entry is registered, so a deployment is at least a **source** for workflows; the
 * session-authenticated ones stay sources only.
 */
describe('egress auth registry', () => {
  it('names the strategy for a registered product and nothing for an unregistered one', () => {
    expect(egressAuthKind('D01-01')).toBe('basic');
    expect(egressAuthKind('D02-01')).toBe('basic');
    expect(egressAuthKind('D06-01')).toBe('basic');
    expect(egressAuthKind('D07-01')).toBe('session');
    expect(egressAuthKind('D09-01')).toBe('bearer');
    expect(egressAuthKind('D11-01')).toBe('session');
    expect(egressAuthKind('D99-99')).toBeNull();
  });

  it('reports a product with no credential without pretending it has one', () => {
    expect(egressAuthMissing('D01-01')).toBe(false);
    expect(egressAuthMissing('D02-01')).toBe(false);
    expect(egressAuthMissing('D06-01')).toBe(false);
    expect(egressAuthMissing('D07-01')).toBe(false);
    expect(egressAuthMissing('D09-01')).toBe(false);
    expect(egressAuthMissing('D11-01')).toBe(false);
    expect(egressAuthMissing('D99-99')).toBe(true);
  });

  it('names the secret or variable each strategy reads, so no entry is a bare kind', () => {
    const shapes = Object.entries(EGRESS_AUTH).map(([entryKey, entry]) => {
      switch (entry.kind) {
        case 'basic':
          return [entryKey, 'username' in entry ? 'basic:fixed' : 'basic:variable'];
        case 'session':
          return [entryKey, `session:${entry.login}`];
        case 'bearer':
          return [entryKey, `bearer:${entry.tokenSecret}`];
      }
    });

    expect(Object.fromEntries(shapes)).toEqual({
      'D01-01': 'basic:fixed',
      'D02-01': 'basic:variable',
      'D06-01': 'basic:fixed',
      'D07-01': 'session:orangehrm',
      'D09-01': 'bearer:product_api_token',
      'D11-01': 'session:metabase',
    });
  });

  it('declares no fourth kind, so guard 5 stays one predicate over the map', () => {
    const kinds = new Set(Object.values(EGRESS_AUTH).map((entry) => entry.kind));

    expect(kinds).toEqual(new Set(['basic', 'session', 'bearer']));
  });
});
