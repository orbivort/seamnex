import { describe, expect, it } from 'vitest';
import {
  isCredentialGranularity,
  isOperationWritable,
  isWorkflowEligible,
  isWriteEligible,
  selectEgressInstance,
  workflowIneligibilityReason,
  writeIneligibilityReason,
  writeMode,
} from '../../src/credential-granularity';
import { API_OPERATIONS, IntegrationMetadataRequestSchema, operationKey } from '../../src/contract';

/**
 * C-11 / FR-5.3 / ADR-BE-45. `isWriteEligible` keeps its narrow meaning — the product's own
 * credential is scoped — and stops being the write verdict. The verdict is the pair (granularity,
 * live grant), so an `account` product is W3 without a grant and W2 with one.
 */
describe('isWriteEligible', () => {
  it('is true only for operation-scoped credentials', () => {
    expect(isWriteEligible('scoped')).toBe(true);
    expect(isWriteEligible('account')).toBe(false);
    expect(isWriteEligible('none')).toBe(false);
  });
});

describe('writeMode', () => {
  it('classifies scoped as W1, granted account as W2, everything else as W3', () => {
    expect(writeMode('scoped', false)).toBe('scoped');
    // A scoped product needs no grant; a stray one must not change the verdict.
    expect(writeMode('scoped', true)).toBe('scoped');
    expect(writeMode('account', true)).toBe('bounded');
    expect(writeMode('account', false)).toBe('none');
    // No brokered credential means no bounded write either, granted or not.
    expect(writeMode('none', true)).toBe('none');
    expect(writeMode('none', false)).toBe('none');
  });

  it('treats only W1 and W2 as writable for that operation', () => {
    expect(isOperationWritable('scoped', false)).toBe(true);
    expect(isOperationWritable('account', true)).toBe(true);
    expect(isOperationWritable('account', false)).toBe(false);
    expect(isOperationWritable('none', true)).toBe(false);
  });
});

describe('isWorkflowEligible', () => {
  it('is true whenever a credential can be brokered at all', () => {
    expect(isWorkflowEligible('scoped')).toBe(true);
    expect(isWorkflowEligible('account')).toBe(true);
    // `none` means the product exposes no API credential: even a read scope would be a fiction.
    expect(isWorkflowEligible('none')).toBe(false);
  });
});

describe('ineligibility reasons', () => {
  it('says nothing when the operation is permitted', () => {
    expect(writeIneligibilityReason('scoped')).toBeNull();
    // W2: a granted account operation has no refusal to explain.
    expect(writeIneligibilityReason('account', true)).toBeNull();
    expect(workflowIneligibilityReason('scoped')).toBeNull();
    expect(workflowIneligibilityReason('account')).toBeNull();
  });

  it('distinguishes an account-wide credential from no credential at all', () => {
    expect(writeIneligibilityReason('account')).toMatch(/granted per operation/);
    expect(writeIneligibilityReason('none')).toMatch(/no API credential/);
    expect(writeIneligibilityReason('account')).not.toBe(writeIneligibilityReason('none'));
    expect(workflowIneligibilityReason('none')).toMatch(/no API credential/);
  });
});

describe('isCredentialGranularity', () => {
  it('narrows only the three declared members', () => {
    expect(isCredentialGranularity('scoped')).toBe(true);
    expect(isCredentialGranularity('account')).toBe(true);
    expect(isCredentialGranularity('none')).toBe(true);
    expect(isCredentialGranularity('banana')).toBe(false);
    expect(isCredentialGranularity(null)).toBe(false);
  });
});

/**
 * FR-2.14 is a fact the platform branches on, so the request schema has to reject an unknown value
 * rather than persist it into the catalog document — which used to be readable only as an
 * "incomplete projection" error after the fact.
 */
describe('IntegrationMetadataRequestSchema', () => {
  const patch = API_OPERATIONS.find(
    (operation) => operationKey(operation) === 'PATCH /catalog/:key/integration-metadata',
  );

  it('is the schema the route table validates against', () => {
    expect(patch).toBeDefined();
    expect(patch?.request).toBe(IntegrationMetadataRequestSchema);
  });

  it('accepts the three declared members and a session maximum', () => {
    for (const value of ['scoped', 'account', 'none'] as const) {
      expect(
        IntegrationMetadataRequestSchema.safeParse({ credentialGranularity: value }).success,
      ).toBe(true);
    }
    expect(IntegrationMetadataRequestSchema.safeParse({ sessionMaxMinutes: 480 }).success).toBe(
      true,
    );
  });

  it('rejects an undeclared value and a partial patch of the wrong shape', () => {
    expect(
      IntegrationMetadataRequestSchema.safeParse({ credentialGranularity: 'banana' }).success,
    ).toBe(false);
    expect(IntegrationMetadataRequestSchema.safeParse({ sessionMaxMinutes: -1 }).success).toBe(
      false,
    );
    expect(IntegrationMetadataRequestSchema.safeParse({ sessionMaxMinutes: 1.5 }).success).toBe(
      false,
    );
  });
});

/**
 * Which deployment of a product a node addresses.
 *
 * Both gates ask this — compilation ("where will the run write?") and FR-5.9 authorization ("which
 * instance is the caller authorised against?") — so the ranking is pinned here rather than in either
 * caller. A tie that went the other way in one of them would authorise one tenant and write into
 * another.
 */
describe('selectEgressInstance', () => {
  it('prefers the scoped deployment over an account-wide one', () => {
    const chosen = selectEgressInstance([
      { instanceId: 'a', granularity: 'account' },
      { instanceId: 'b', granularity: 'scoped' },
    ]);

    expect(chosen?.instanceId).toBe('b');
  });

  it('breaks a tie by the order it was given, which the query fixes at `i.id`', () => {
    const chosen = selectEgressInstance([
      { instanceId: 'first', granularity: 'scoped' },
      { instanceId: 'second', granularity: 'scoped' },
    ]);

    expect(chosen?.instanceId).toBe('first');
  });

  it('accepts an account-wide deployment for either mode; the grant decides the write', () => {
    // Selection is credential-based and deliberately does not read grants: the compiler and the
    // FR-5.9 authorization gate must land on the same deployment, so a grant on a sibling
    // deployment cannot move the choice. Whether *this operation* may be written is judged after.
    const write = selectEgressInstance([{ instanceId: 'a', granularity: 'account' }]);
    const read = selectEgressInstance([{ instanceId: 'a', granularity: 'account' }]);

    expect(write?.instanceId).toBe('a');
    expect(read?.instanceId).toBe('a');
  });

  it('refuses a product with no credential at all', () => {
    expect(selectEgressInstance([{ instanceId: 'a', granularity: 'none' }])).toBeUndefined();
    expect(selectEgressInstance([{ instanceId: 'a', granularity: null }])).toBeUndefined();
  });

  it('answers nothing when no deployment exists', () => {
    expect(selectEgressInstance([])).toBeUndefined();
  });
});
