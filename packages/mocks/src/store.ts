import type {
  AccessRequest,
  AuditEvent,
  Backup,
  BreakGlassSession,
  CapacitySnapshot,
  CatalogEntry,
  CatalogRepositoryView,
  ContainerStatus,
  DriftRecord,
  DsarRequest,
  EntitlementResponse,
  EnvProfile,
  EnvValue,
  IdpGroup,
  IdpUser,
  ImageScanReport,
  ImageScanSummary,
  Instance,
  InstanceDetail,
  InstanceStatus,
  Job,
  JobLogLine,
  LauncherResponse,
  LicenseRecord,
  LogoutResponse,
  MaintenanceWindow,
  Me,
  PatchRecord,
  PlatformRestoreRun,
  PlatformSettings,
  PlatformRole,
  PolicyException,
  PostureSummary,
  PrivacyRequest,
  RecoveryGate,
  RegistryEntry,
  RestoreDrill,
  RestoreRun,
  Scenario,
  StatusBanner,
  SyncRun,
  TrustedRegistryState,
  Workflow,
  WorkflowRun,
  WriteGrantState,
} from '@seamnex/domain';
import { clearScheduledTimers } from './timers';
import { AUDIT_EVENTS, AUDIT_ZERO_HASH, auditHashFor, auditProof } from './fixtures/audit';
import { BACKUPS, RESTORE_DRILLS, RESTORE_RUNS } from './fixtures/backups';
import { CATALOG_BY_KEY, CATALOG_ENTRIES, SCAFFOLD_DRAFTS } from './fixtures/catalog';
import { CATALOG_REPOSITORY } from './fixtures/catalog-repository';
import { ENV_PROFILES } from './fixtures/env-schema';
import { CAPACITY, buildCapacity } from './fixtures/capacity';
import { at } from './fixtures/context';
import {
  ACCESS_REQUESTS,
  BREAK_GLASS,
  DSAR_REQUESTS,
  LICENSES,
  MAINTENANCE_WINDOWS,
  PATCHES,
  POLICY_EXCEPTIONS,
  POSTURE,
} from './fixtures/governance';
import { ALERT_CHANNELS, GROUPS, PLATFORM_SETTINGS, SYNC_RUNS, USERS } from './fixtures/identity';
import {
  CONTAINERS,
  DRIFT,
  ENV_VALUES,
  INSTANCE_DETAILS,
  INSTANCES,
  INSTANCE_BY_ID,
  INSTANCE_STATUSES,
} from './fixtures/instances';
import { JOBS } from './fixtures/jobs';
import { logsForJob } from './fixtures/job-logs';
import {
  ENTITLEMENTS_BY_ROLE,
  LAUNCHER_BY_ROLE,
  LOGOUT_BY_ROLE,
  ME_BY_ROLE,
  STATUS_BANNERS,
  entitlementsFor,
  launcherFor,
  logoutFor,
} from './fixtures/portal';
import { PRIVACY_REQUESTS } from './fixtures/privacy';
import { PLATFORM_RESTORE_RUNS, RECOVERY_GATE } from './fixtures/recovery';
import { REGISTRY } from './fixtures/registry';
import { WRITE_GRANTS } from './fixtures/write-grants';
import { IMAGE_SCANS, TRUSTED_REGISTRIES } from './fixtures/security';
import { WORKFLOWS } from './fixtures/workflows';
import { WORKFLOW_RUNS } from './fixtures/workflow-runs';

export type MockState = {
  scenario: Scenario;
  catalog: CatalogEntry[];
  /** ADR-BE-42: the checkout the console reports and the sync action rewrites. */
  catalogRepository: CatalogRepositoryView;
  instances: Instance[];
  instanceDetails: Record<string, InstanceDetail>;
  containers: Record<string, ContainerStatus[]>;
  envValues: Record<string, EnvValue[]>;
  /** FR-1.26: the lifecycle profiles the deploy wizard selects from; mutable so the admin screen works. */
  profiles: EnvProfile[];
  drift: Record<string, DriftRecord[]>;
  statuses: Record<string, InstanceStatus>;
  jobs: Job[];
  jobLogs: Record<string, JobLogLine[]>;
  backups: Backup[];
  restoreRuns: RestoreRun[];
  restoreDrills: RestoreDrill[];
  workflows: Workflow[];
  workflowRuns: WorkflowRun[];
  audit: AuditEvent[];
  licenses: LicenseRecord[];
  patches: PatchRecord[];
  breakGlass: BreakGlassSession[];
  policyExceptions: PolicyException[];
  maintenance: MaintenanceWindow[];
  dsar: DsarRequest[];
  accessRequests: AccessRequest[];
  posture: PostureSummary;
  capacity: CapacitySnapshot;
  users: IdpUser[];
  groups: IdpGroup[];
  syncRuns: SyncRun[];
  alerts: typeof ALERT_CHANNELS;
  settings: PlatformSettings;
  banners: StatusBanner[];
  registry: RegistryEntry[];
  /** ADR-BE-45: the live per-operation write grants; mutable so the grant and revoke routes work. */
  writeGrants: WriteGrantState[];
  /** NFR-4.16: the allow-list revision; mutable so the audited update route is demonstrable. */
  trustedRegistries: TrustedRegistryState;
  /** NFR-4.6: retained scans, one per instance and digest. */
  imageScans: ImageScanReport[];
  recovery: {
    backups: Backup[];
    runs: PlatformRestoreRun[];
    drills: RestoreDrill[];
    gate: RecoveryGate;
  };
  privacy: PrivacyRequest[];
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * The scenario a fresh store, the test harness and `openAs` all start from.
 *
 * It is one constant because it used to be three literals — here, in the shared setup and in each
 * app's `openAs` — and a suite that starts under a different scenario than the one its URL asks for
 * is very hard to read from a failing assertion.
 */
export const DEFAULT_SCENARIO: Scenario = 'degraded';

function buildBase(): MockState {
  const state: MockState = {
    scenario: DEFAULT_SCENARIO,
    catalog: clone(CATALOG_ENTRIES),
    catalogRepository: clone(CATALOG_REPOSITORY),
    instances: clone(INSTANCES),
    instanceDetails: clone(INSTANCE_DETAILS),
    containers: clone(CONTAINERS),
    envValues: clone(ENV_VALUES),
    profiles: clone(ENV_PROFILES),
    drift: clone(DRIFT),
    statuses: clone(INSTANCE_STATUSES),
    jobs: clone(JOBS),
    jobLogs: Object.fromEntries(JOBS.map((job) => [job.id, logsForJob(job)])),
    backups: clone(BACKUPS),
    restoreRuns: clone(RESTORE_RUNS),
    restoreDrills: clone(RESTORE_DRILLS),
    workflows: clone(WORKFLOWS),
    workflowRuns: clone(WORKFLOW_RUNS),
    audit: clone(AUDIT_EVENTS),
    licenses: clone(LICENSES),
    patches: clone(PATCHES),
    breakGlass: clone(BREAK_GLASS),
    policyExceptions: clone(POLICY_EXCEPTIONS),
    maintenance: clone(MAINTENANCE_WINDOWS),
    dsar: clone(DSAR_REQUESTS),
    accessRequests: clone(ACCESS_REQUESTS),
    posture: clone(POSTURE),
    capacity: clone(CAPACITY),
    users: clone(USERS),
    groups: clone(GROUPS),
    syncRuns: clone(SYNC_RUNS),
    alerts: clone(ALERT_CHANNELS),
    settings: clone(PLATFORM_SETTINGS),
    banners: clone(STATUS_BANNERS),
    registry: clone(REGISTRY),
    writeGrants: clone(WRITE_GRANTS),
    trustedRegistries: clone(TRUSTED_REGISTRIES),
    imageScans: clone(IMAGE_SCANS),
    recovery: {
      backups: clone(BACKUPS.filter((backup) => backup.kind === 'platform')),
      runs: clone(PLATFORM_RESTORE_RUNS),
      drills: clone(RESTORE_DRILLS),
      gate: clone(RECOVERY_GATE),
    },
    privacy: clone(PRIVACY_REQUESTS),
  };
  /*
   * The document declares one window in progress, so the base state projects it. Leaving that to a
   * scenario switch would make the status describe the switch instead of the data, and the launcher
   * would show Metabase as available while its own register says maintenance is running.
   */
  for (const window of state.maintenance) {
    if (window.state === 'active' && window.instanceId) {
      setMaintenance(state, window.instanceId, window.id);
    }
  }
  return state;
}

function setMaintenance(state: MockState, instanceId: string, windowId: string): void {
  const instance = state.instances.find((item) => item.id === instanceId);
  const window = state.maintenance.find((item) => item.id === windowId);
  if (!instance || !window) return;
  instance.maintenance = {
    active: true,
    windowId: window.id,
    title: window.title,
    startsAt: window.startsAt,
    endsAt: window.endsAt,
  };
  const status = state.statuses[instanceId];
  if (status) status.plainStatus = 'maintenance';
  const detail = state.instanceDetails[instanceId];
  if (detail) detail.maintenance = instance.maintenance;
}

/** Keeps the admission board in step with the live portfolio. */
export function refreshCapacity(state: MockState): void {
  state.capacity = buildCapacity(state.instances, state.settings.oversubscriptionFactor, {
    cpuPercent: state.settings.capacityCpuAlertPercent,
    memoryPercent: state.settings.capacityMemoryAlertPercent,
    diskPercent: state.settings.capacityDiskAlertPercent,
  });
}

export function applyScenario(state: MockState, scenario: Scenario): MockState {
  state.scenario = scenario;

  if (scenario === 'healthy') {
    state.instances.forEach((instance) => {
      instance.ready = true;
      if (instance.state === 'degraded' || instance.state === 'failed') {
        instance.state = 'ready';
        instance.stateReason = null;
        instance.maintenance = null;
      }
      instance.updatedAt = at(-30);
    });
    Object.values(state.statuses).forEach((status) => {
      if (status.state === 'degraded' || status.state === 'failed') {
        status.state = 'ready';
        status.ready = true;
        status.plainStatus = 'available';
        status.reason = null;
      }
    });
    state.banners = state.banners.map((banner) => ({ ...banner, active: false }));
    state.maintenance = state.maintenance.map((window) => ({
      ...window,
      state: window.state === 'active' ? 'completed' : window.state,
    }));
  }

  if (scenario === 'degraded') {
    // OrangeHRM is the deployment the audit trail records as repaired by hand (bg-2292), so it is
    // the one this scenario takes down rather than inventing a failure in a healthy product.
    const people = state.instances.find((instance) => instance.id === 'inst-people');
    if (people) {
      people.ready = false;
      people.state = 'degraded';
      people.stateReason = 'Login route returns 503 after the leave-entitlement import failed.';
    }
    const peopleStatus = state.statuses['inst-people'];
    if (peopleStatus) {
      peopleStatus.ready = false;
      peopleStatus.state = 'degraded';
      peopleStatus.plainStatus = 'degraded';
      peopleStatus.reason = 'Login route returns 503 after the leave-entitlement import failed.';
    }
  }

  if (scenario === 'maintenance') {
    setMaintenance(state, 'inst-insights', 'mw-441');
    state.banners = [
      {
        id: 'banner-maintenance',
        severity: 'info',
        title: 'Metabase is in a maintenance window',
        message:
          'Dashboards are read-only while the reporting database is vacuumed. Alerts are suppressed for this instance.',
        active: true,
        updatedAt: at(-30),
        windowId: 'mw-441',
      },
      ...state.banners.map((banner) => ({ ...banner, active: false })),
    ];
  }

  if (scenario === 'policy-exception') {
    // PE-105 is scoped to D02-01, so the blocked deployment is the Mautic one.
    const marketing = state.instances.find((instance) => instance.id === 'inst-marketing');
    if (marketing) {
      marketing.state = 'failed';
      marketing.ready = false;
      marketing.stateReason =
        'Policy exception PE-105 is pending second-party approval; the plan is blocked.';
    }
    const marketingStatus = state.statuses['inst-marketing'];
    if (marketingStatus) {
      marketingStatus.state = 'failed';
      marketingStatus.plainStatus = 'unavailable';
      marketingStatus.reason =
        'Deployment blocked by a compose policy exception awaiting approval.';
    }
  }

  if (scenario === 'empty') {
    state.instances = [];
    state.instanceDetails = {};
    state.containers = {};
    state.envValues = {};
    state.drift = {};
    state.statuses = {};
    state.jobs = [];
    state.jobLogs = {};
    state.backups = [];
    state.restoreRuns = [];
    state.restoreDrills = [];
    state.workflows = [];
    state.workflowRuns = [];
    state.registry = [];
    state.writeGrants = [];
    state.imageScans = [];
    state.recovery.runs = [];
    state.recovery.drills = [];
    state.privacy = [];
    state.posture = {
      ...state.posture,
      unverifiedRestores: [],
      staleMetadata: [],
      coveragePercent: 0,
      totalInstances: 0,
      sso: {
        native: 0,
        forwardAuth: 0,
        signInRequired: 0,
        totalEntries: 0,
        platformManagedCredentials: 0,
      },
    };
    state.banners = state.banners.map((banner) => ({ ...banner, active: false }));
  }

  refreshCapacity(state);
  return state;
}

let current: MockState = applyScenario(buildBase(), DEFAULT_SCENARIO);

export function getState(): MockState {
  return current;
}

export function resetState(scenario: Scenario = DEFAULT_SCENARIO): MockState {
  // Any in-flight job or restore belongs to the platform being replaced.
  clearScheduledTimers();
  current = applyScenario(buildBase(), scenario);
  return current;
}

export function meFor(role: PlatformRole): Me {
  return ME_BY_ROLE[role];
}

export function launcher(role: PlatformRole): LauncherResponse {
  return launcherFor(role, current.instances, current.statuses);
}

export function entitlements(role: PlatformRole): EntitlementResponse {
  return entitlementsFor(role, current.instances);
}

export function logout(role: PlatformRole): LogoutResponse {
  return logoutFor(role, current.instances);
}

export function findInstance(idOrSlug: string): Instance | undefined {
  return current.instances.find(
    (instance) => instance.id === idOrSlug || instance.slug === idOrSlug,
  );
}

export function findEntry(key: string): CatalogEntry | undefined {
  return current.catalog.find((entry) => entry.key === key) ?? CATALOG_BY_KEY[key];
}

export function entitlementsForSubject(role: PlatformRole) {
  return entitlements(role);
}

export function defaultLauncher(role: PlatformRole) {
  return LAUNCHER_BY_ROLE[role];
}

export function defaultEntitlements(role: PlatformRole) {
  return ENTITLEMENTS_BY_ROLE[role];
}

export function defaultLogout(role: PlatformRole) {
  return LOGOUT_BY_ROLE[role];
}

export function instanceStatus(instanceId: string): InstanceStatus | undefined {
  return current.statuses[instanceId];
}

export function containersFor(instanceId: string): ContainerStatus[] {
  return current.containers[instanceId] ?? [];
}

export function envFor(instanceId: string): EnvValue[] {
  return current.envValues[instanceId] ?? [];
}

export function driftFor(instanceId: string): DriftRecord[] {
  return current.drift[instanceId] ?? [];
}

/** NFR-4.16: the revision an update route replaces, read through one accessor. */
export function trustedRegistryState(): TrustedRegistryState {
  return current.trustedRegistries;
}

/** NFR-4.6: the newest retained report per digest, keyed by digest for the image list. */
export function imageScanSummaries(instanceId: string): Record<string, ImageScanSummary> {
  const summaries: Record<string, ImageScanSummary> = {};
  for (const report of current.imageScans) {
    if (report.instanceId !== instanceId) continue;
    summaries[report.imageDigest] = {
      verdict: report.verdict,
      scanner: report.scanner,
      scannerVersion: report.scannerVersion,
      scannedAt: report.scannedAt,
      severityCounts: report.severityCounts,
      blockingSeverities: report.blockingSeverities,
    };
  }
  return summaries;
}

/** The retained report for one digest; `undefined` means "never scanned", not "clean". */
export function imageScanReport(instanceId: string, digest: string): ImageScanReport | undefined {
  return current.imageScans.find(
    (report) => report.instanceId === instanceId && report.imageDigest === digest,
  );
}

export function detailFor(instanceId: string): InstanceDetail | undefined {
  const detail = current.instanceDetails[instanceId];
  if (!detail) return undefined;
  const live = current.instances.find((instance) => instance.id === instanceId);
  return live ? { ...detail, ...live } : detail;
}

export function jobsFor(instanceId?: string): Job[] {
  const jobs = instanceId
    ? current.jobs.filter((job) => job.instanceId === instanceId)
    : current.jobs;
  return [...jobs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function jobLogs(jobId: string): JobLogLine[] {
  return current.jobLogs[jobId] ?? [];
}

export function auditProofFor(seq: number) {
  return auditProof(seq);
}

/** Pseudonymous subject reference per actor, matching the fixture vocabulary. */
const SUBJECT_REFS: Record<string, string> = {
  'usr-r1-platform-admin': 'sub_7a1c',
  'usr-r2-platform-auditor': 'sub_31ff',
  'usr-r3-revenue-owner': 'sub_4d18',
  'usr-r3-core-owner': 'sub_2b90',
  'usr-r4-crm-admin': 'sub_5c02',
  'usr-r4-marketing-operator': 'sub_8e14',
  'usr-r4-erp-admin': 'sub_9e42',
  'usr-r4-hr-admin': 'sub_44c1',
  'usr-r4-project-admin': 'sub_9120',
  'usr-r5-bi-analyst': 'sub_88a1',
  'usr-r5-staff-user': 'sub_6e77',
  'usr-r6-guest-auditor': 'sub_a1f0',
};

export type AuditActor = { id: string; name: string; type: AuditEvent['actorType'] };

export type AuditInput = {
  action: string;
  targetType: string;
  targetId: string;
  targetLabel: string;
  outcome: AuditEvent['outcome'];
  detail: string;
  actor?: AuditActor;
};

const DEFAULT_ACTOR: AuditActor = {
  id: 'usr-r1-platform-admin',
  name: 'Platform Administrator',
  type: 'user',
};

/**
 * FR-4.3 / AC-15: one choke point for the hash chain. Sequence increases with time, so the
 * newest event is appended and `auditProof()` resolves for it without extra work.
 */
export function appendAudit(input: AuditInput): AuditEvent {
  const state = current;
  const last = state.audit[state.audit.length - 1];
  const seq = (last?.seq ?? 0) + 1;
  const actor = input.actor ?? DEFAULT_ACTOR;
  const event: AuditEvent = {
    seq,
    id: `evt-${String(seq).padStart(5, '0')}`,
    ts: at(0),
    actorType: actor.type,
    actorId: actor.id,
    actorName: actor.name,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    targetLabel: input.targetLabel,
    outcome: input.outcome,
    detail: input.detail,
    subjectRef: SUBJECT_REFS[actor.id] ?? 'sub_sys',
    prevHash: last?.hash ?? AUDIT_ZERO_HASH,
    hash: auditHashFor(seq),
  };
  state.audit = [...state.audit, event];
  return event;
}

export function scaffoldFor(entryKey: string) {
  return SCAFFOLD_DRAFTS[entryKey];
}

/** FR-1.26: the profiles are mutable state, so the admin screen's writes are visible to the wizard. */
export function envProfiles(): EnvProfile[] {
  return current.profiles;
}

export function instanceBySlug(slug: string): Instance | undefined {
  return current.instances.find((instance) => instance.slug === slug);
}

export function instanceMap() {
  return INSTANCE_BY_ID;
}
