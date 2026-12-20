import type {
  AccessRequest,
  BreakGlassSession,
  DsarRequest,
  LicenseRecord,
  MaintenanceWindow,
  PatchRecord,
  PolicyException,
  PostureSummary,
} from '@seamnex/domain';
import { licenseTerms, nativeFloorStatus } from '@seamnex/domain';
import { at, daysAgo, hoursAgo } from './context';
import { CATALOG_BY_KEY } from './catalog';
import { INSTANCES } from './instances';

/**
 * One deployment is deliberately left unreviewed so the demo always shows the state the register
 * exists to surface; every other row is cleared, because all eight licences permit internal use.
 */
const REVIEW_PENDING_ENTRY = 'D09-01';

export const LICENSES: LicenseRecord[] = INSTANCES.map((instance) => {
  const reviewed = instance.entryKey !== REVIEW_PENDING_ENTRY;
  const terms = licenseTerms(instance.licenseId);
  const restricted =
    instance.licenseRestricted ||
    (terms?.resaleRestricted ?? false) ||
    (terms?.hostedServiceRestricted ?? false);
  return {
    instanceId: instance.id,
    entryKey: instance.entryKey,
    product: instance.product,
    licenseId: instance.licenseId,
    // Same source as the API: the licence table states the obligations before a review exists.
    obligations: [
      ...(terms?.obligations ?? ['Verify the upstream LICENSE file before procurement']),
    ],
    resaleRestricted: restricted,
    hostedServiceRestricted: restricted,
    // The id traces the sign-off back to the audit trail; the register renders the name.
    reviewedBy: reviewed ? 'usr-r2-platform-auditor' : null,
    reviewedByName: reviewed ? 'Platform Auditor' : null,
    reviewedAt: reviewed ? daysAgo(20) : null,
    // ADR-BE-25: a cleared row always carries the artefact the auditor checked it against. The
    // catalogue reference is text, not a URL, so the mock does not invent a link that 404s.
    upstreamRef: reviewed ? `Catalogue ${instance.entryKey} · ${instance.licenseId}` : null,
    reviewNote: reviewed ? 'Verified against the upstream LICENSE file before procurement.' : null,
    status: reviewed ? 'cleared' : 'review_required',
    hostedService: false,
  };
});

/**
 * FR-2.12 — where an operator reads the release an observed version came from.
 *
 * Derived from the catalogue's `repoUrl` rather than written as a literal, so the register and the
 * entry's own "Release notes" point at the same page. An entry with no repository gets `null`, which
 * the screen renders as no link, instead of a URL that leads nowhere.
 */
export function releasesPageOf(entryKey: string): string | null {
  const repoUrl = CATALOG_BY_KEY[entryKey]?.repoUrl;
  return repoUrl === undefined ? null : `${repoUrl.replace(/\/+$/, '')}/releases`;
}

/**
 * The register's rows, stated per deployment rather than derived from an index: which deployment is
 * behind, by how much and under which advisory is the content of the screen, so a formula that
 * happened to land on `index % 4` was describing the loop, not the fleet.
 */
type PatchSeed = {
  instanceId: string;
  latestVersion: string;
  severity: PatchRecord['severity'];
  oldestUnappliedSecurityDays: number | null;
  advisory: string | null;
  source: PatchRecord['source'];
};

const PATCH_SEEDS: PatchSeed[] = [
  {
    instanceId: 'inst-krayin',
    latestVersion: '2.2.8',
    severity: 'critical',
    oldestUnappliedSecurityDays: 12,
    advisory: 'CVE-2026-31884',
    source: 'observed',
  },
  {
    instanceId: 'inst-atomic',
    latestVersion: '2.0.0',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'observed',
  },
  {
    instanceId: 'inst-marketing',
    latestVersion: '7.2.4',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'observed',
  },
  {
    instanceId: 'inst-erp',
    latestVersion: '16.63.0',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'observed',
  },
  {
    instanceId: 'inst-dolibarr',
    latestVersion: '24.0.4',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'observed',
  },
  {
    instanceId: 'inst-people',
    latestVersion: '5.9.1',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'observed',
  },
  {
    instanceId: 'inst-projects',
    latestVersion: '18.0.2',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'observed',
  },
  {
    // The one deployment whose row still comes from the catalogue document: the screen has to be
    // able to say "never observed" instead of printing two numbers and implying they were checked.
    instanceId: 'inst-insights',
    latestVersion: '26.9.0',
    severity: 'info',
    oldestUnappliedSecurityDays: null,
    advisory: null,
    source: 'catalog',
  },
];

export const PATCHES: PatchRecord[] = PATCH_SEEDS.map((seed, index) => {
  const instance = INSTANCES.find((item) => item.id === seed.instanceId);
  const observed = seed.source === 'observed';
  const behind = seed.latestVersion !== (instance?.currentVersion ?? seed.latestVersion);
  return {
    instanceId: seed.instanceId,
    entryKey: instance?.entryKey ?? 'D01-02',
    product: instance?.product ?? 'Unknown product',
    currentVersion: instance?.currentVersion ?? seed.latestVersion,
    latestVersion: seed.latestVersion,
    lastUpgradeAt: daysAgo(20 + index * 4),
    oldestUnappliedSecurityDays: seed.oldestUnappliedSecurityDays,
    severity: seed.severity,
    checkedAt: hoursAgo(3),
    advisory: seed.advisory,
    /*
     * The product's own releases page (`<repoUrl>/releases`), not a synthetic
     * `github.com/releases/tag/…`: that path has no owner or repository, so it resolves to nothing.
     * The tag page is deliberately not guessed either — several of these products tag without a `v`
     * prefix, and a link that works for OpenProject and 404s for Krayin CRM is worse than the list page.
     */
    releaseUrl: observed && behind ? releasesPageOf(instance?.entryKey ?? '') : null,
    source: seed.source,
    lastObservedAt: observed ? hoursAgo(3) : null,
  };
});

function domainOwnerFor(instanceId: string): { name: string; email: string } {
  const instance = INSTANCES.find((item) => item.id === instanceId);
  return {
    name: instance?.domainOwner.name ?? 'Platform Administrator',
    email: instance?.domainOwner.email ?? 'platform.admin@seamnex.local',
  };
}

export const BREAK_GLASS: BreakGlassSession[] = [
  {
    id: 'bg-2291',
    requester: { id: 'usr-r1-platform-admin', name: 'Platform Administrator' },
    instanceId: 'inst-krayin',
    product: 'D01-02 Krayin CRM',
    domainOwner: domainOwnerFor('inst-krayin').name,
    domainOwnerEmail: domainOwnerFor('inst-krayin').email,
    accessMode: 'read_only',
    justification: 'Investigate the failed 2.2.8 readiness check before the vendor call.',
    approver: domainOwnerFor('inst-krayin').name,
    selfApproved: false,
    state: 'active',
    // Approved 45 minutes before the seed instant and expiring 15 minutes after it: the 60-minute
    // ceiling is respected without a sweep having to fix the fixture.
    requestedAt: at(-48),
    grantedAt: at(-45),
    expiresAt: at(15),
    revokedAt: null,
    createdAccounts: 0,
    retentionReason: null,
  },
  {
    id: 'bg-2292',
    requester: { id: 'usr-r1-platform-admin', name: 'Platform Administrator' },
    instanceId: 'inst-people',
    product: 'D07-01 OrangeHRM',
    domainOwner: domainOwnerFor('inst-people').name,
    domainOwnerEmail: domainOwnerFor('inst-people').email,
    accessMode: 'read_write',
    justification: 'Repair the leave-entitlement import that failed after the data migration.',
    approver: null,
    selfApproved: false,
    state: 'requested',
    requestedAt: at(-12),
    grantedAt: null,
    expiresAt: null,
    revokedAt: null,
    createdAccounts: 0,
    retentionReason: null,
  },
  {
    id: 'bg-2288',
    requester: { id: 'usr-r4-project-admin', name: 'Project Administrator' },
    instanceId: 'inst-projects',
    product: 'D09-01 OpenProject',
    domainOwner: domainOwnerFor('inst-projects').name,
    domainOwnerEmail: domainOwnerFor('inst-projects').email,
    accessMode: 'read_only',
    justification: 'Confirm baseline data before the quarterly steering meeting.',
    approver: 'Platform Auditor',
    selfApproved: false,
    state: 'expired',
    requestedAt: at(-1_500),
    grantedAt: at(-1_480),
    expiresAt: at(-1_420),
    revokedAt: null,
    createdAccounts: 0,
    retentionReason: null,
  },
  {
    /*
     * The elevation the workflow screen's pre-flight expects: R1 may author a definition that
     * writes through OpenProject only while this is live. Seeded active so the prototype's default
     * role can still create the demo workflow; an R1 with no such row is offered no write target.
     */
    id: 'bg-2290',
    requester: { id: 'usr-r1-platform-admin', name: 'Platform Administrator' },
    instanceId: 'inst-projects',
    product: 'D09-01 OpenProject',
    domainOwner: domainOwnerFor('inst-projects').name,
    domainOwnerEmail: domainOwnerFor('inst-projects').email,
    accessMode: 'read_write',
    justification: 'Repair the project template the deal workflow writes into.',
    approver: domainOwnerFor('inst-projects').name,
    selfApproved: false,
    state: 'active',
    requestedAt: at(-8),
    grantedAt: at(-5),
    expiresAt: at(55),
    revokedAt: null,
    createdAccounts: 0,
    retentionReason: null,
  },
];

export const POLICY_EXCEPTIONS: PolicyException[] = [
  {
    id: 'pe-104',
    rule: 'host_path_mount',
    // The scope is the catalog entry key (NFR-4.15): the waiver is resolved by comparing it with the
    // product being deployed, so a human label here would waive nothing.
    scope: 'D07-01',
    justification:
      'The leave-import drop directory must stay on the host until the payroll export is retired.',
    requester: 'HR Administrator',
    approver: 'Platform Administrator',
    state: 'approved',
    requestedAt: daysAgo(40),
    expiresAt: at(39 * 24 * 60),
    patchDiff:
      '= host_path_mount kept as declared (orangehrm): service web binds /srv/hr/leave-import for the nightly CSV drop.\n~ services.web.ports: ["8080:80"] → ["80"]',
  },
  {
    id: 'pe-105',
    rule: 'unpinned_image',
    scope: 'D01-02',
    justification:
      'The Krayin CRM image ships only a floating tag while its vendor finishes the digest-pinned release.',
    requester: 'CRM Administrator',
    approver: null,
    state: 'requested',
    requestedAt: at(-260),
    expiresAt: at(14 * 24 * 60),
    patchDiff:
      '= unpinned_image kept as declared (krayin): the Krayin image builds from webkul/krayin:latest.',
  },
];

export const MAINTENANCE_WINDOWS: MaintenanceWindow[] = [
  {
    id: 'mw-441',
    scope: 'instance',
    instanceId: 'inst-insights',
    scopeLabel: 'D11-02 Redash — inst-insights',
    title: 'Reporting database vacuum and index rebuild',
    startsAt: at(-30),
    endsAt: at(90),
    createdBy: 'Platform Administrator',
    state: 'active',
    suppressAlerts: true,
  },
  {
    id: 'mw-442',
    scope: 'instance',
    instanceId: 'inst-erp',
    scopeLabel: 'D06-01 ERPNext — inst-erp',
    title: 'Quarterly database maintenance',
    startsAt: at(3 * 24 * 60),
    endsAt: at(3 * 24 * 60 + 120),
    createdBy: 'Platform Administrator',
    state: 'scheduled',
    suppressAlerts: true,
  },
];

export const DSAR_REQUESTS: DsarRequest[] = [
  {
    id: 'dsar-19',
    subjectRef: 'sub_demo_01',
    kind: 'export',
    state: 'running',
    openedBy: 'Platform Auditor',
    openedAt: at(-220),
    closedAt: null,
    evidence: [
      'IDP export complete',
      'audit rows: 34',
      'job-log rows: 12',
      'product scopes queued for D01-03, D06-01, D07-01',
    ],
  },
];

export const ACCESS_REQUESTS: AccessRequest[] = [
  {
    id: 'ar-3204',
    requester: { id: 'usr-r5-staff-user', name: 'Staff User' },
    kind: 'entitlement',
    target: 'D11-02 Redash — read',
    justification: 'Read access to the revenue dashboard for the quarterly business review.',
    state: 'approved',
    createdAt: at(-90),
    decidedBy: 'Core Operations Owner',
    decidedAt: at(-45),
    domain: 'Data, Reporting & BI',
  },
  {
    id: 'ar-3203',
    requester: { id: 'usr-r4-marketing-operator', name: 'Marketing Operator' },
    kind: 'membership',
    target: 'Group products/crm-admins',
    // Segregation of duties: the marketing operator must not hold CRM administrator rights.
    justification: 'Campaign attribution needs write access to campaign member records.',
    state: 'rejected',
    createdAt: daysAgo(2),
    decidedBy: 'Revenue Operations Owner',
    decidedAt: daysAgo(1),
    domain: 'CRM & Sales Pipeline',
  },
  {
    id: 'ar-3198',
    requester: { id: 'usr-r6-guest-auditor', name: 'External Guest Auditor' },
    kind: 'instance_param',
    target: 'D09-01 OpenProject — CLIENT_MAX_BODY_SIZE',
    justification: 'Design attachments above 64 MB are rejected; request 256 MB.',
    state: 'open',
    createdAt: daysAgo(6),
    decidedBy: null,
    decidedAt: null,
    domain: 'Project & Work Management',
  },
];

const staleEntries = Object.values(CATALOG_BY_KEY).filter((entry) => entry.integration.stale);
/** NFR-3.5: a verified restore is only current for a quarter. */
const RESTORE_INTERVAL_DAYS = 90;
const unverified = INSTANCES.filter((instance) => {
  if (instance.backup.lastVerifiedRestoreAt === null) return true;
  const ageDays =
    (Date.parse(at(0)) - Date.parse(instance.backup.lastVerifiedRestoreAt)) / 86_400_000;
  return ageDays > RESTORE_INTERVAL_DAYS;
});
/**
 * S-2 counts the native floor per deployment, not per catalog entry: D5 and D6 share the ERPNext
 * deployment. Counting entries made the same deployment count twice and overstated the floor.
 */
const deployed = INSTANCES.map((instance) => ({
  instance,
  guaranteeClass: CATALOG_BY_KEY[instance.entryKey]?.guaranteeClass,
}));
const nativeDeployments = deployed.filter((row) => row.guaranteeClass === 'native').length;
const forwardAuthDeployments = deployed.filter(
  (row) => row.guaranteeClass === 'fa_header' || row.guaranteeClass === 'fa_delegated',
).length;
// Unclassified cannot be claimed as SSO; it joins the proxy-gate bucket so the counts partition.
const signInRequiredDeployments = deployed.length - nativeDeployments - forwardAuthDeployments;
/**
 * S-2 — the recorded owner decision that lowers the floor for this eight-product catalogue. The
 * default floor is stated for twelve deployments; pretending eight meet it would be a false claim,
 * so the demo records the decision instead of re-baselining silently.
 */
const OWNER_FLOOR_DECISION = {
  floor: 1,
  reason:
    'Eight-product demo catalogue: only ERPNext exposes native OIDC; the other seven run behind the platform gate by design.',
  recordedBy: 'usr-r1-platform-admin',
  recordedAt: daysAgo(7),
};
/** S-2: the same pure function the API serves, so the fixture cannot disagree with the platform. */
const floorStatus = nativeFloorStatus(
  {
    native: nativeDeployments,
    forwardAuth: forwardAuthDeployments,
    signInRequired: signInRequiredDeployments,
  },
  OWNER_FLOOR_DECISION.floor,
);
const missingHealthChecks: PostureSummary['missingHealthChecks'] = [];

export const POSTURE: PostureSummary = {
  generatedAt: at(-6),
  sso: {
    native: nativeDeployments,
    forwardAuth: forwardAuthDeployments,
    signInRequired: signInRequiredDeployments,
    totalEntries: Object.keys(CATALOG_BY_KEY).length,
    // ADR-BE-22: the relay carries all seven gated deployments; native OIDC needs no credential.
    platformManagedCredentials: 7,
    // S-2 — the target travels with the counts, so a lowered floor renders as met rather than as a
    // shortfall the screen has to explain away.
    nativeFloor: {
      floor: floorStatus.floor,
      baseline: floorStatus.baseline,
      met: floorStatus.met,
      shortfall: floorStatus.shortfall,
    },
    ownerDecision: OWNER_FLOOR_DECISION,
  },
  missingHealthChecks,
  unverifiedRestores: unverified.map((instance) => ({
    instanceId: instance.id,
    product: instance.product,
    lastVerifiedAt: instance.backup.lastVerifiedRestoreAt,
  })),
  expiringCertificates: [
    { host: '*.seamnex.local', expiresAt: at(86 * 24 * 60), daysLeft: 86 },
    { host: 'evidence.seamnex.local', expiresAt: at(21 * 24 * 60), daysLeft: 21 },
    { host: 'hooks.seamnex.local', expiresAt: at(9 * 24 * 60), daysLeft: 9 },
  ],
  staleMetadata: staleEntries.map((entry) => ({
    entryKey: entry.key,
    product: entry.product,
    verifiedAt: entry.integration.verifiedAt,
    daysOverdue: Math.max(
      1,
      Math.round((Date.parse(at(0)) - Date.parse(entry.integration.nextReviewAt)) / 86_400_000),
    ),
  })),
  instancesWithoutHealthCheck: missingHealthChecks.length,
  totalInstances: INSTANCES.length,
  coveragePercent:
    INSTANCES.length === 0
      ? 0
      : Math.round(((INSTANCES.length - unverified.length) / INSTANCES.length) * 100),
};
