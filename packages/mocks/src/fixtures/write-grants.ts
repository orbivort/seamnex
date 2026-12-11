import type { WriteGrantState } from '@seamnex/domain';
import { at, daysAgo } from './context';

/**
 * ADR-BE-45 — the seed grants the mock console shows.
 *
 * One granted operation on the OpenProject deployment, so the worked example (an EspoCRM opportunity
 * creating an OpenProject project) has a bounded target out of the box: `D09-01` is `account`, and
 * without this row the picker would correctly offer it for nothing.
 *
 * `fieldsDigest` is a placeholder here. The mock has no catalogue descriptor to hash, so the handler
 * reports `digestCurrent: true` for a seed grant and for anything taken through the mock route; the
 * API is the only place the digest is computed, and pretending otherwise would be a second
 * canonical form.
 */
export const WRITE_GRANTS: WriteGrantState[] = [
  {
    instanceId: 'inst-projects',
    entryKey: 'D09-01',
    operation: 'projects.write',
    grantedBy: 'Project Administrator',
    justification:
      'Create a delivery project when an opportunity is qualified in EspoCRM. The body is bounded to name, identifier and description (ADR-BE-45).',
    fieldsDigest: '4f9c2d7e5a1b8c3d0e6f2a4b9c8d7e5f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d',
    maxPerHour: 60,
    grantedAt: daysAgo(2),
    reviewAt: at(60 * 24 * 60),
    revokedAt: null,
    digestCurrent: true,
    declared: true,
  },
];
