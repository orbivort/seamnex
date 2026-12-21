import type { LauncherTile } from '@seamnex/domain';
import { authLabelFor } from '@seamnex/domain';

/**
 * One completely populated tile, so a test states only the field it is about.
 *
 * Kept in `test` (excluded from coverage) rather than exported from a screen: the components
 * under test take a tile as a prop, and a fixture that drifted with a page's own defaults would
 * hide exactly the branch the test exists to exercise.
 */
export const BASE_TILE: LauncherTile = {
  instanceId: 'inst-krayin',
  entryKey: 'D01-02',
  domain: 'CRM & Sales Pipeline',
  product: 'Krayin CRM',
  description:
    'Open-source CRM for a single-site SMB: leads, persons, quotes, activities and workflow automation.',
  slug: 'krayin',
  url: 'https://krayin.seamnex.local/',
  version: '2.2.0',
  availableVersion: '2.2.8',
  plainStatus: 'available',
  guaranteeClass: 'fa_gate',
  ssoState: 'sign_in_required',
  ssoHealth: {
    checked: false,
    ok: false,
    checkedAt: null,
    detail: '',
    reason: 'never_checked',
  },
  authLabel: authLabelFor('fa_gate', 'sign_in_required', 'ready'),
  productRole: 'User',
  launchable: true,
  degradedReason: null,
  maintenanceTitle: null,
  lastVerifiedAt: '2026-11-02T08:00:00.000Z',
  badge: null,
  // The fixture is a gated entry, carried by the opt-in sign-in relay (ADR-BE-22).
  relayState: 'ready',
};

export function tile(overrides: Partial<LauncherTile> = {}): LauncherTile {
  return { ...BASE_TILE, ...overrides };
}
