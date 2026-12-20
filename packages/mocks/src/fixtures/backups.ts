import type { Backup, RestoreDrill, RestoreRun } from '@seamnex/domain';
import { at, daysAgo, hoursAgo } from './context';
import { INSTANCES } from './instances';
import { includedLabels } from './recovery';

const GB = 1024 ** 3;

/** The engine each deployment actually runs, so a backup's manifest does not name the wrong dump. */
const DATABASE_ENGINE: Record<string, string> = {
  'inst-krayin': 'MySQL',
  'inst-atomic': 'PostgreSQL',
  'inst-marketing': 'MariaDB',
  'inst-erp': 'MariaDB',
  'inst-dolibarr': 'MariaDB',
  'inst-people': 'MariaDB',
  'inst-projects': 'PostgreSQL',
  'inst-insights': 'PostgreSQL',
};

function includesFor(instanceId: string, product: string): string[] {
  return [
    `database dump — ${DATABASE_ENGINE[instanceId] ?? 'PostgreSQL'} transactional snapshot`,
    `volumes — ${product} application data`,
    'render set and environment manifest',
  ];
}

/** Latest artefact per deployment: size, start hour and verified age as the dataset states them. */
type BackupSeed = {
  instanceId: string;
  sizeGb: number;
  startedHoursAgo: number;
  verifiedDaysAgo: number | null;
};

const BACKUP_SEEDS: BackupSeed[] = [
  { instanceId: 'inst-krayin', sizeGb: 1.4, startedHoursAgo: 5, verifiedDaysAgo: 21 },
  { instanceId: 'inst-atomic', sizeGb: 3.2, startedHoursAgo: 4, verifiedDaysAgo: 12 },
  { instanceId: 'inst-marketing', sizeGb: 1.8, startedHoursAgo: 5, verifiedDaysAgo: 19 },
  { instanceId: 'inst-erp', sizeGb: 12.6, startedHoursAgo: 4, verifiedDaysAgo: 14 },
  { instanceId: 'inst-dolibarr', sizeGb: 1.1, startedHoursAgo: 6, verifiedDaysAgo: 8 },
  { instanceId: 'inst-people', sizeGb: 1.2, startedHoursAgo: 6, verifiedDaysAgo: 97 },
  // Failed drill and failed restore run; no verified artefact exists for the deployment.
  { instanceId: 'inst-projects', sizeGb: 4.4, startedHoursAgo: 3, verifiedDaysAgo: null },
  { instanceId: 'inst-insights', sizeGb: 2.1, startedHoursAgo: 5, verifiedDaysAgo: 25 },
];

function backupFor(seed: BackupSeed): Backup[] {
  const instance = INSTANCES.find((item) => item.id === seed.instanceId);
  if (instance === undefined) return [];
  const size = seed.sizeGb * GB;
  const startedAt = hoursAgo(seed.startedHoursAgo);
  const label = `${instance.entryKey} ${instance.product}`;
  const includes = includesFor(instance.id, instance.product);
  const renderSetId = `rs-${instance.slug}-${instance.currentVersion.replace(/\./g, '')}`;
  const verified = seed.verifiedDaysAgo !== null;
  return [
    {
      id: `bkp-${instance.slug}-latest`,
      kind: 'instance',
      instanceId: instance.id,
      instanceLabel: label,
      state: 'succeeded',
      startedAt,
      finishedAt: at(-(seed.startedHoursAgo * 60 - 20)),
      sizeBytes: Math.round(size),
      objectKey: `s3://seamnex-backups/${instance.slug}/${instance.currentVersion}/latest.tar.zst.age`,
      includes,
      verifiedAt: verified ? daysAgo(seed.verifiedDaysAgo ?? 0) : null,
      verifyMethod: verified ? 'scratch-stack smoke test' : null,
      renderSetId,
    },
    {
      id: `bkp-${instance.slug}-previous`,
      kind: 'instance',
      instanceId: instance.id,
      instanceLabel: label,
      state: 'succeeded',
      startedAt: at(-(24 * 60 + seed.startedHoursAgo * 60)),
      finishedAt: at(-(24 * 60 + seed.startedHoursAgo * 60 - 19)),
      sizeBytes: Math.round(size * 0.94),
      objectKey: `s3://seamnex-backups/${instance.slug}/${instance.currentVersion}/previous.tar.zst.age`,
      includes,
      verifiedAt: null,
      verifyMethod: null,
      renderSetId,
    },
  ];
}

export const BACKUPS: Backup[] = [
  ...BACKUP_SEEDS.flatMap(backupFor),
  {
    id: 'bkp-platform-1022',
    kind: 'platform',
    instanceId: null,
    instanceLabel: 'Platform state (including IdP realm)',
    state: 'succeeded',
    startedAt: hoursAgo(6),
    finishedAt: at(-6 * 60 + 18),
    sizeBytes: Math.round(2.2 * GB),
    objectKey: `s3://seamnex-backups/platform/${hoursAgo(6).slice(0, 10)}/platform-state.tar.zst.age`,
    includes: includedLabels('bkp-platform-1022'),
    verifiedAt: daysAgo(9),
    verifyMethod: 'platform restore drill with post-restore login',
    renderSetId: 'rs-platform-183',
  },
  {
    id: 'bkp-platform-1021',
    kind: 'platform',
    instanceId: null,
    instanceLabel: 'Platform state (including IdP realm)',
    state: 'succeeded',
    startedAt: at(-30 * 60),
    finishedAt: at(-30 * 60 + 20),
    sizeBytes: Math.round(2.1 * GB),
    objectKey: `s3://seamnex-backups/platform/${at(-30 * 60).slice(0, 10)}/platform-state.tar.zst.age`,
    includes: includedLabels('bkp-platform-1021'),
    verifiedAt: null,
    verifyMethod: null,
    renderSetId: 'rs-platform-182',
  },
  {
    id: 'bkp-platform-1020',
    kind: 'platform',
    instanceId: null,
    instanceLabel: 'Platform state (including IdP realm)',
    state: 'succeeded',
    startedAt: daysAgo(34),
    finishedAt: at(-34 * 24 * 60 + 22),
    sizeBytes: Math.round(2 * GB),
    objectKey: `s3://seamnex-backups/platform/${daysAgo(34).slice(0, 10)}/platform-state.tar.zst.age`,
    includes: includedLabels('bkp-platform-1020'),
    // The restore rehearsal of this set failed at the product phase, so it never earned a verification.
    verifiedAt: null,
    verifyMethod: null,
    renderSetId: 'rs-platform-181',
  },
];

export const RESTORE_RUNS: RestoreRun[] = [
  {
    id: 'rst-118',
    backupId: 'bkp-platform-1022',
    kind: 'platform',
    phase: 'complete',
    state: 'succeeded',
    startedAt: daysAgo(9),
    finishedAt: at(-9 * 24 * 60 + 44),
    loginVerifiedAt: at(-9 * 24 * 60 + 26),
    concurrency: 4,
    failedReason: null,
  },
  {
    id: 'rst-119',
    backupId: 'bkp-krayin-latest',
    kind: 'instance',
    phase: 'complete',
    state: 'succeeded',
    startedAt: daysAgo(21),
    finishedAt: at(-21 * 24 * 60 + 34),
    loginVerifiedAt: null,
    concurrency: 4,
    failedReason: null,
  },
  {
    id: 'rst-120',
    backupId: 'bkp-projects-latest',
    kind: 'instance',
    phase: 'products',
    state: 'failed',
    startedAt: daysAgo(97),
    finishedAt: at(-97 * 24 * 60 + 12),
    loginVerifiedAt: null,
    concurrency: 4,
    failedReason: 'Smoke test found 0 work packages; the attachments volume was excluded.',
  },
];

type DrillSeed = {
  instanceId: string;
  daysAgo: number;
  smokeTest: string;
  passed: boolean;
};

const DRILL_SEEDS: DrillSeed[] = [
  {
    instanceId: 'inst-krayin',
    daysAgo: 8,
    smokeTest: 'Admin login and contact count within tolerance',
    passed: true,
  },
  {
    instanceId: 'inst-atomic',
    daysAgo: 12,
    smokeTest: 'Admin login and deal count within tolerance',
    passed: true,
  },
  {
    instanceId: 'inst-marketing',
    daysAgo: 17,
    smokeTest: 'Admin login and lead count within tolerance',
    passed: true,
  },
  {
    instanceId: 'inst-erp',
    daysAgo: 26,
    smokeTest: 'Admin login and invoice count within tolerance',
    passed: true,
  },
  {
    instanceId: 'inst-dolibarr',
    daysAgo: 21,
    smokeTest: 'Admin login and invoice count within tolerance',
    passed: true,
  },
  {
    instanceId: 'inst-people',
    daysAgo: 35,
    smokeTest: 'Admin login and employee count within tolerance',
    passed: true,
  },
  {
    instanceId: 'inst-projects',
    daysAgo: 44,
    smokeTest: 'Work-package count matches the manifest',
    passed: false,
  },
  {
    instanceId: 'inst-insights',
    daysAgo: 53,
    smokeTest: 'Admin login and query count within tolerance',
    passed: true,
  },
];

export const RESTORE_DRILLS: RestoreDrill[] = DRILL_SEEDS.map((seed) => {
  const instance = INSTANCES.find((item) => item.id === seed.instanceId);
  return {
    id: `drill-${instance?.slug ?? seed.instanceId}`,
    instanceId: seed.instanceId,
    instanceLabel:
      instance === undefined ? seed.instanceId : `${instance.entryKey} ${instance.product}`,
    performedAt: daysAgo(seed.daysAgo),
    smokeTest: seed.smokeTest,
    passed: seed.passed,
    evidenceUrl: `https://evidence.seamnex.local/restore-drills/${instance?.slug ?? seed.instanceId}`,
  };
});
