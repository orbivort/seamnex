import type { PrivacyRequest } from '@seamnex/domain';
import { at, daysAgo } from './context';

/**
 * NFR-4.13. Requests are addressed by the pseudonymous `subject_ref`; platform-tier scopes are
 * mandatory because a subject's data is not only inside products. The eight-product demo reaches
 * Atomic CRM, ERPNext and OrangeHRM for product scopes and never names a real person.
 */
export const PRIVACY_REQUESTS: PrivacyRequest[] = [
  {
    id: 'pr-4102',
    subjectRef: 'sub_demo_02',
    kind: 'export',
    state: 'running',
    openedBy: 'Platform Auditor',
    openedAt: at(-220),
    dueAt: at(10 * 24 * 60),
    closedAt: null,
    scopes: [
      {
        scopeType: 'platform',
        scopeId: 'entitlements',
        label: 'Entitlements and role bindings',
        state: 'complete',
        detail: '4 grants exported with scope labels.',
      },
      {
        scopeType: 'platform',
        scopeId: 'audit_event',
        label: 'Audit events (subject_ref)',
        state: 'complete',
        detail: '12 events matched the pseudonymous reference.',
      },
      {
        scopeType: 'platform',
        scopeId: 'job_log',
        label: 'Job logs',
        state: 'complete',
        detail: '12 log lines exported; secrets masked.',
      },
      {
        scopeType: 'platform',
        scopeId: 'idp_user',
        label: 'Identity-provider record',
        state: 'complete',
        detail: 'Profile, groups and MFA enrolment exported.',
      },
      {
        scopeType: 'product',
        scopeId: 'inst-atomic',
        label: 'D01-03 Atomic CRM — contacts and deals',
        state: 'running',
        detail: 'Product export running through the brokered credential.',
      },
      {
        scopeType: 'product',
        scopeId: 'inst-erp',
        label: 'D06-01 ERPNext — customers and invoices',
        state: 'pending',
        detail: 'Queued behind the CRM export.',
      },
      {
        scopeType: 'product',
        scopeId: 'inst-people',
        label: 'D07-01 OrangeHRM — employee and leave records',
        state: 'pending',
        detail: 'Queued behind the ERP export.',
      },
    ],
    evidence: [
      'idp_user export complete',
      'audit_event rows: 12',
      'job_log rows: 12',
      'product scopes queued (D01-03, D06-01, D07-01)',
    ],
  },
  {
    id: 'pr-4103',
    subjectRef: 'sub_demo_03',
    kind: 'delete',
    state: 'open',
    openedBy: 'Platform Auditor',
    openedAt: daysAgo(1),
    dueAt: at(29 * 24 * 60),
    closedAt: null,
    scopes: [
      {
        scopeType: 'platform',
        scopeId: 'idp_user',
        label: 'Identity-provider record',
        state: 'pending',
        detail: 'Account closure awaits the product scopes.',
      },
      {
        scopeType: 'platform',
        scopeId: 'subject_ref',
        label: 'Subject mapping',
        state: 'pending',
        detail:
          'Deleting the mapping is the erasure; the audit chain keeps only the opaque reference.',
      },
      {
        scopeType: 'product',
        scopeId: 'inst-projects',
        label: 'D09-01 OpenProject — work packages and memberships',
        state: 'pending',
        detail: 'Guest surface scoped to the invitation.',
      },
    ],
    evidence: ['Request accepted with a recorded legal basis'],
  },
];
