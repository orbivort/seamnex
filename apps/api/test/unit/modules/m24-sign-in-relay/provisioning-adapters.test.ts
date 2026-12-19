import { describe, expect, it } from 'vitest';
import { ProductApiAdapters } from '../../../../src/modules/m24-sign-in-relay/provisioning-adapters';
import type { ProductApiClient } from '../../../../src/modules/m24-sign-in-relay/product-api.client';
import type { OrangeHrmApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/orangehrm-api';
import type { MauticApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/mautic-api';
import type { MetabaseApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/metabase-api';
import type { KrayinApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/krayin-api';
import type { AtomicCrmApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/atomic-crm-api';
import type { DolibarrApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/dolibarr-api';
import type { RedashApiClient } from '../../../../src/modules/m24-sign-in-relay/adapters/redash-api';

/**
 * Which admin API answers for a catalogue entry.
 *
 * Keyed by the composed key for the same reason the login registry is: an environment file may still
 * say `D7` while the catalogue stores `D07-01`, and a mapping must resolve to one adapter whichever
 * spelling reached the module. An unknown product is `null`, not an error — its mappings are made by
 * hand, which is the state the ADR already describes.
 */

const openproject = { name: 'openproject' } as unknown as ProductApiClient;
const orangehrm = { name: 'orangehrm' } as unknown as OrangeHrmApiClient;
const mautic = { name: 'mautic' } as unknown as MauticApiClient;
const metabase = { name: 'metabase' } as unknown as MetabaseApiClient;
const krayin = { name: 'krayin' } as unknown as KrayinApiClient;
const atomicCrm = { name: 'atomic-crm' } as unknown as AtomicCrmApiClient;
const dolibarr = { name: 'dolibarr' } as unknown as DolibarrApiClient;
const redash = { name: 'redash' } as unknown as RedashApiClient;

function adapters(): ProductApiAdapters {
  return new ProductApiAdapters(
    openproject,
    orangehrm,
    mautic,
    metabase,
    krayin,
    atomicCrm,
    dolibarr,
    redash,
  );
}

describe('ProductApiAdapters', () => {
  it('maps both spellings of each vendor key onto its client', () => {
    expect(adapters().for('D9')).toBe(openproject);
    expect(adapters().for('D09-01')).toBe(openproject);
    expect(adapters().for('D7')).toBe(orangehrm);
    expect(adapters().for('D07-01')).toBe(orangehrm);
    expect(adapters().for('D2')).toBe(mautic);
    expect(adapters().for('D02-01')).toBe(mautic);
    expect(adapters().for('D11')).toBe(metabase);
    expect(adapters().for('D11-01')).toBe(metabase);
    expect(adapters().for('D01-02')).toBe(krayin);
    expect(adapters().for('D01-03')).toBe(atomicCrm);
    expect(adapters().for('D06-02')).toBe(dolibarr);
    expect(adapters().for('D11-02')).toBe(redash);
  });

  it('normalises case and surrounding whitespace before resolving', () => {
    expect(adapters().for('  d07-01 ')).toBe(orangehrm);
    expect(adapters().for('d9')).toBe(openproject);
    expect(adapters().for('  d02-01 ')).toBe(mautic);
    expect(adapters().for('  d06-02 ')).toBe(dolibarr);
    expect(adapters().for('  d11-02 ')).toBe(redash);
  });

  it('answers null for a product the platform does not provision', () => {
    expect(adapters().for('D06-01')).toBeNull();
    expect(adapters().for('D01-01')).toBeNull();
  });
});
