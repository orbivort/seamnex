import type { Job, JobKind, JobStep, JobStepState } from '@seamnex/domain';
import { at } from './context';

type StepSeed = { name: string; message: string };

type JobSeed = {
  id: string;
  kind: JobKind;
  instanceId: string | null;
  entryKey: string | null;
  label: string;
  state: Job['state'];
  minutesAgo: number;
  durationMinutes: number;
  requestedBy: string;
  summary: string;
  error?: { code: string; message: string };
  steps: StepSeed[];
};

const DEPLOY_STEPS: StepSeed[] = [
  { name: 'Pre-flight validation', message: 'Catalog entry, parameters and capacity resolved.' },
  { name: 'Resolve source', message: 'Deployment source resolved and policy-checked.' },
  { name: 'Render definition', message: 'Compose project, override and env file rendered.' },
  { name: 'Create network and volumes', message: 'Isolated network and volume set created.' },
  { name: 'Start services', message: 'All required services started with pinned digests.' },
  {
    name: 'Register integration',
    message: 'IdP client, route, backup, logging and trigger registered.',
  },
  { name: 'Verify readiness', message: 'HTTP readiness and SSO test login passed.' },
];

const LIFECYCLE_STEPS: StepSeed[] = [
  {
    name: 'Pre-flight validation',
    message: 'Requested transition is allowed from the current state.',
  },
  { name: 'Snapshot render set', message: 'Current render set recorded for rollback.' },
  { name: 'Apply change', message: 'Docker resources updated through the socket proxy.' },
  { name: 'Verify readiness', message: 'Readiness probe and health check passed.' },
];

const BACKUP_STEPS: StepSeed[] = [
  { name: 'Quiesce database', message: 'Transactional snapshot started.' },
  { name: 'Dump database', message: 'Engine-native dump completed.' },
  { name: 'Capture volumes', message: 'Volume archive created and compressed.' },
  {
    name: 'Encrypt and upload',
    message: 'Artifact encrypted with age and uploaded to the off-host target.',
  },
  { name: 'Register verification', message: 'Manifest recorded; restore verification queued.' },
];

const JOB_SEEDS: JobSeed[] = [
  {
    id: 'job-1041',
    kind: 'deploy',
    instanceId: 'inst-krayin',
    entryKey: 'D01-02',
    label: 'Deploy D01-02 Krayin CRM',
    state: 'succeeded',
    minutesAgo: 147 * 1_440,
    durationMinutes: 19,
    requestedBy: 'Platform Administrator',
    summary: 'Vendored Compose render set deployed; readiness and bootstrap passed.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1042',
    kind: 'deploy',
    instanceId: 'inst-atomic',
    entryKey: 'D01-03',
    label: 'Deploy D01-03 Atomic CRM',
    state: 'succeeded',
    minutesAgo: 120 * 1_440,
    durationMinutes: 31,
    requestedBy: 'Platform Administrator',
    summary: 'Local build and trimmed Supabase render set started; migrations applied.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1043',
    kind: 'deploy',
    instanceId: 'inst-marketing',
    entryKey: 'D02-01',
    label: 'Deploy D02-01 Mautic',
    state: 'succeeded',
    minutesAgo: 96 * 1_440,
    durationMinutes: 22,
    requestedBy: 'Platform Administrator',
    summary: 'Official image with MariaDB and cron worker; first-boot installer passed.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1044',
    kind: 'deploy',
    instanceId: 'inst-erp',
    entryKey: 'D06-01',
    label: 'Deploy D06-01 ERPNext',
    state: 'succeeded',
    minutesAgo: 138 * 1_440,
    durationMinutes: 34,
    requestedBy: 'Platform Administrator',
    summary: 'Site created and app installed; OIDC social login key written.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1045',
    kind: 'deploy',
    instanceId: 'inst-dolibarr',
    entryKey: 'D06-02',
    label: 'Deploy D06-02 Dolibarr',
    state: 'succeeded',
    minutesAgo: 74 * 1_440,
    durationMinutes: 17,
    requestedBy: 'Platform Administrator',
    summary: 'Official image with MariaDB sidecar; first-boot installer created schema.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1046',
    kind: 'deploy',
    instanceId: 'inst-people',
    entryKey: 'D07-01',
    label: 'Deploy D07-01 OrangeHRM',
    state: 'succeeded',
    minutesAgo: 102 * 1_440,
    durationMinutes: 28,
    requestedBy: 'Platform Administrator',
    summary: 'Vendored definition deployed; silent installer completed.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1047',
    kind: 'deploy',
    instanceId: 'inst-projects',
    entryKey: 'D09-01',
    label: 'Deploy D09-01 OpenProject',
    state: 'succeeded',
    minutesAgo: 64 * 1_440,
    durationMinutes: 24,
    requestedBy: 'Platform Administrator',
    summary: 'All-in-one image deployed behind the proxy gate.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1048',
    kind: 'deploy',
    instanceId: 'inst-insights',
    entryKey: 'D11-02',
    label: 'Deploy D11-02 Redash',
    state: 'succeeded',
    minutesAgo: 88 * 1_440,
    durationMinutes: 15,
    requestedBy: 'Platform Administrator',
    summary: 'Official image with PostgreSQL and Redis; schema migrations applied.',
    steps: DEPLOY_STEPS,
  },
  {
    id: 'job-1049',
    kind: 'upgrade',
    instanceId: 'inst-krayin',
    entryKey: 'D01-02',
    label: 'Upgrade D01-02 Krayin CRM to 2.2.8',
    state: 'failed',
    minutesAgo: 120,
    durationMinutes: 17,
    requestedBy: 'Platform Administrator',
    summary: 'Readiness failed after 300 s; error HEALTHCHECK_FAILED.',
    error: {
      code: 'HEALTHCHECK_FAILED',
      message: 'HTTP readiness did not pass within 300 s after upgrade.',
    },
    steps: [
      { name: 'Pre-upgrade backup', message: 'Backup set bkp-krayin-latest created and verified.' },
      { name: 'Pull new digest', message: 'New image digest resolved and pulled.' },
      { name: 'Stop services', message: 'Services stopped in dependency order.' },
      { name: 'Start 2.2.8', message: 'New version started; readiness probe pending.' },
      { name: 'Verify readiness', message: 'Readiness failed after 300 s.' },
    ],
  },
  {
    id: 'job-1050',
    kind: 'rollback',
    instanceId: 'inst-krayin',
    entryKey: 'D01-02',
    label: 'Roll back D01-02 Krayin CRM to 2.2.0',
    state: 'succeeded',
    minutesAgo: 110,
    durationMinutes: 9,
    requestedBy: 'Platform Administrator',
    summary: 'Rolled back to the previous render set; Krayin ready.',
    steps: LIFECYCLE_STEPS,
  },
  {
    id: 'job-1051',
    kind: 'backup',
    instanceId: 'inst-erp',
    entryKey: 'D06-01',
    label: 'Backup D06-01 ERPNext',
    state: 'succeeded',
    minutesAgo: 240,
    durationMinutes: 26,
    requestedBy: 'scheduler',
    summary: 'Database-consistent dump plus volume capture; 12.6 GB.',
    steps: BACKUP_STEPS,
  },
  {
    id: 'job-1052',
    kind: 'backup',
    instanceId: 'inst-marketing',
    entryKey: 'D02-01',
    label: 'Backup D02-01 Mautic',
    state: 'succeeded',
    minutesAgo: 300,
    durationMinutes: 9,
    requestedBy: 'scheduler',
    summary: 'Database-consistent dump plus volume capture; 1.8 GB.',
    steps: BACKUP_STEPS,
  },
  {
    id: 'job-1053',
    kind: 'backup',
    instanceId: 'inst-projects',
    entryKey: 'D09-01',
    label: 'Backup D09-01 OpenProject',
    state: 'succeeded',
    minutesAgo: 180,
    durationMinutes: 18,
    requestedBy: 'scheduler',
    summary: 'Database-consistent dump plus volume capture; 4.4 GB.',
    steps: BACKUP_STEPS,
  },
  {
    id: 'job-1054',
    kind: 'restart',
    instanceId: 'inst-insights',
    entryKey: 'D11-02',
    label: 'Restart D11-02 Redash',
    state: 'succeeded',
    minutesAgo: 30,
    durationMinutes: 3,
    requestedBy: 'Platform Administrator',
    summary: 'Restart during maintenance window; readiness passed.',
    steps: LIFECYCLE_STEPS,
  },
  {
    id: 'job-1055',
    kind: 'upgrade',
    instanceId: 'inst-insights',
    entryKey: 'D11-02',
    label: 'Upgrade D11-02 Redash to 26.9.0',
    state: 'succeeded',
    minutesAgo: 9 * 1_440,
    durationMinutes: 11,
    requestedBy: 'Platform Administrator',
    summary: 'Verified pre-upgrade backup, then upgrade.',
    steps: LIFECYCLE_STEPS,
  },
];

function stepState(jobState: Job['state'], index: number, total: number): JobStepState {
  if (jobState === 'succeeded') return 'succeeded';
  if (jobState === 'failed') {
    if (index < total - 1) return 'succeeded';
    return 'failed';
  }
  if (jobState === 'running') {
    if (index < total - 2) return 'succeeded';
    if (index === total - 2) return 'running';
    return 'pending';
  }
  if (jobState === 'cancelled') return index === 0 ? 'skipped' : 'skipped';
  return 'pending';
}

function buildSteps(seed: JobSeed, startedMs: number): JobStep[] {
  const span = Math.max(seed.durationMinutes, seed.steps.length) * 60_000;
  const slice = span / seed.steps.length;
  return seed.steps.map((step, index) => {
    const state = stepState(seed.state, index, seed.steps.length);
    const stepStart = startedMs + index * slice;
    const done = state === 'succeeded' || state === 'failed';
    return {
      seq: index + 1,
      name: step.name,
      state,
      startedAt:
        state === 'pending' ? null : new Date(stepStart).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      finishedAt: done
        ? new Date(stepStart + slice * 0.8).toISOString().replace(/\.\d{3}Z$/, 'Z')
        : null,
      message: state === 'pending' ? null : step.message,
    };
  });
}

export const JOBS: Job[] = JOB_SEEDS.map((seed) => {
  const startedMs = Date.parse(at(-seed.minutesAgo));
  const steps = buildSteps(seed, startedMs);
  const finished =
    seed.state === 'succeeded' || seed.state === 'failed' || seed.state === 'cancelled'
      ? at(-seed.minutesAgo + seed.durationMinutes)
      : null;
  return {
    id: seed.id,
    kind: seed.kind,
    instanceId: seed.instanceId,
    entryKey: seed.entryKey,
    label: seed.label,
    state: seed.state,
    progress:
      seed.state === 'succeeded' || seed.state === 'failed'
        ? 100
        : seed.state === 'running'
          ? 62
          : seed.state === 'queued'
            ? 0
            : 30,
    createdAt: at(-seed.minutesAgo),
    startedAt: seed.state === 'queued' ? null : at(-seed.minutesAgo),
    finishedAt: finished,
    requestedBy: seed.requestedBy,
    summary: seed.summary,
    errorCode: seed.error?.code ?? null,
    errorMessage: seed.error?.message ?? null,
    steps,
  };
});
