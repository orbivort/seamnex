import { Inject, Injectable } from '@nestjs/common';
import { resolveKey } from '@seamnex/domain';
import { ProductApiClient } from './product-api.client';
import { OrangeHrmApiClient } from './adapters/orangehrm-api';
import { MauticApiClient } from './adapters/mautic-api';
import { MetabaseApiClient } from './adapters/metabase-api';
import { KrayinApiClient } from './adapters/krayin-api';
import { AtomicCrmApiClient } from './adapters/atomic-crm-api';
import { DolibarrApiClient } from './adapters/dolibarr-api';
import { RedashApiClient } from './adapters/redash-api';
import type { ProductProvisioningAdapter } from './provisioning-adapter';

/**
 * ADR-BE-22 §Credentials — which admin API answers for a catalogue entry.
 *
 * Keyed by the composed catalogue key, for the same reason the login registry is: `resolveKey`
 * maps the operator's `D7` onto `D07-01`, and an entry must resolve to one adapter whichever
 * spelling reached this module.
 *
 * A missing adapter is not an error. It means the platform cannot create an account in that
 * product, so mappings are created by hand — the state ADR-BE-22 already describes for a product
 * whose admin credential nobody supplied.
 */
@Injectable()
export class ProductApiAdapters {
  private readonly byEntry: ReadonlyMap<string, ProductProvisioningAdapter>;

  constructor(
    @Inject(ProductApiClient) openproject: ProductApiClient,
    @Inject(OrangeHrmApiClient) orangehrm: OrangeHrmApiClient,
    @Inject(MauticApiClient) mautic: MauticApiClient,
    @Inject(MetabaseApiClient) metabase: MetabaseApiClient,
    @Inject(KrayinApiClient) krayin: KrayinApiClient,
    @Inject(AtomicCrmApiClient) atomicCrm: AtomicCrmApiClient,
    @Inject(DolibarrApiClient) dolibarr: DolibarrApiClient,
    @Inject(RedashApiClient) redash: RedashApiClient,
  ) {
    this.byEntry = new Map<string, ProductProvisioningAdapter>([
      ['D09-01', openproject],
      ['D07-01', orangehrm],
      ['D02-01', mautic],
      ['D11-01', metabase],
      ['D01-02', krayin],
      ['D01-03', atomicCrm],
      ['D06-02', dolibarr],
      ['D11-02', redash],
    ]);
  }

  for(entryKey: string): ProductProvisioningAdapter | null {
    return this.byEntry.get(resolveKey(entryKey.trim().toUpperCase())) ?? null;
  }
}
