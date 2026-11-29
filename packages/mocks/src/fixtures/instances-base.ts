import type { InstanceState, SourceResolution } from '@seamnex/domain';
import { at, daysAgo } from './context';

export type InstanceSeed = {
  id: string;
  slug: string;
  entryKey: string;
  entryKeys: string[];
  state: InstanceState;
  desiredState: 'running' | 'stopped';
  ready: boolean;
  stateReason: string | null;
  profileKey: string;
  createdDaysAgo: number;
  currentVersion: string;
  availableVersion: string | null;
  imageDigest: string;
  source: Pick<
    SourceResolution,
    'path' | 'sourceUrl' | 'sourceRevision' | 'policyVerdict' | 'policyNotes'
  >;
  resources: { cpu: number; memoryMb: number; diskMb: number };
  usage: { cpuPercent: number; memoryMb: number; diskMb: number };
  backup: {
    lastSuccessHoursAgo: number | null;
    lastVerifiedRestoreDaysAgo: number | null;
    schedule: string;
  };
  licenseRestricted: boolean;
  metadataStale: boolean;
  published: boolean;
};

export const INSTANCE_SEEDS: InstanceSeed[] = [
  {
    id: 'inst-crm',
    slug: 'crm',
    entryKey: 'D01-01',
    entryKeys: ['D01-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 147,
    currentVersion: '10.0.11',
    availableVersion: null,
    imageDigest: 'sha256:c14153c3effcf4633f9d3211b1b938962222b770fe6585bd2e74bb4ed61114d8',
    source: {
      path: 'compose',
      // The application repository ships no Compose file and has no `v`-prefixed tags; the reviewed
      // Compose definition is at `upstream/D01-01/docker-compose.yml` in the catalogue checkout.
      sourceUrl: 'https://github.com/espocrm/espocrm@10.0.11',
      sourceRevision: '9c2f1ab',
      policyVerdict: 'compliant',
      policyNotes: ['No published ports; override normalises expose.', 'Images pinned by digest.'],
    },
    resources: { cpu: 1, memoryMb: 2048, diskMb: 20_480 },
    usage: { cpuPercent: 18, memoryMb: 1_204, diskMb: 8_110 },
    backup: {
      lastSuccessHoursAgo: 5,
      lastVerifiedRestoreDaysAgo: 21,
      schedule: 'Daily 02:00 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: false,
    published: true,
  },
  {
    id: 'inst-marketing',
    slug: 'marketing',
    entryKey: 'D02-01',
    entryKeys: ['D02-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 96,
    currentVersion: '6.0.2',
    availableVersion: '6.0.3',
    imageDigest: 'sha256:c1413c49285526643f4fe2bc9dc04dc1b0dba7a8730d236e0877691cdefa6ef0',
    source: {
      path: 'scaffold',
      sourceUrl: 'catalog/D02-01/compose.yaml',
      sourceRevision: 'bc7d411',
      policyVerdict: 'compliant',
      /*
       * The second note used to read "Trusted registry allow-list verified." — a claim no fixture
       * backed. The allow-list is now a real control with a revision and a screen (NFR-4.16), so the
       * assertion lives there as data instead of in a policy note nobody could check.
       */
      policyNotes: ['Platform-scaffolded definition approved by Platform Administrator.'],
    },
    resources: { cpu: 1, memoryMb: 2048, diskMb: 20_480 },
    usage: { cpuPercent: 12, memoryMb: 1_486, diskMb: 6_920 },
    backup: {
      lastSuccessHoursAgo: 5,
      lastVerifiedRestoreDaysAgo: 34,
      schedule: 'Daily 02:20 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: true,
    published: true,
  },
  {
    id: 'inst-erp',
    slug: 'erp',
    entryKey: 'D06-01',
    entryKeys: ['D05-01', 'D06-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 138,
    currentVersion: '15.41.2',
    availableVersion: '15.42.0',
    imageDigest: 'sha256:c14138c1729100d2d484398634190e224d3866fe98a36bdf4dd7be1a8fae4d94',
    source: {
      path: 'compose',
      sourceUrl: 'https://github.com/frappe/erpnext@v15.41.2/compose.yaml',
      sourceRevision: 'd31f8b9',
      policyVerdict: 'compliant',
      policyNotes: [
        'Four services plus MariaDB; worker concurrency bounded by catalog default.',
        'No published ports.',
      ],
    },
    resources: { cpu: 3, memoryMb: 8192, diskMb: 102_400 },
    usage: { cpuPercent: 44, memoryMb: 5_120, diskMb: 28_700 },
    backup: {
      lastSuccessHoursAgo: 4,
      lastVerifiedRestoreDaysAgo: 14,
      schedule: 'Daily 01:30 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: false,
    published: true,
  },
  {
    id: 'inst-people',
    slug: 'people',
    entryKey: 'D07-01',
    entryKeys: ['D07-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 102,
    currentVersion: '5.8.1',
    availableVersion: null,
    imageDigest: 'sha256:c14139e3e37c96f13135e79f78d8fdc92f59650e5e588eb6c15dba195b96e9a5',
    source: {
      path: 'scaffold',
      sourceUrl: 'catalog/D07-01/compose.yaml',
      sourceRevision: '5a0c7e2',
      policyVerdict: 'compliant',
      policyNotes: [
        'Scaffolded LAMP archive; the upstream project ships no container definition.',
        'Images pinned by digest; no published ports.',
      ],
    },
    resources: { cpu: 1, memoryMb: 2048, diskMb: 20_480 },
    usage: { cpuPercent: 9, memoryMb: 640, diskMb: 4_100 },
    backup: {
      lastSuccessHoursAgo: 6,
      lastVerifiedRestoreDaysAgo: 97,
      schedule: 'Daily 03:00 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: false,
    published: true,
  },
  {
    id: 'inst-projects',
    slug: 'projects',
    entryKey: 'D09-01',
    entryKeys: ['D09-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 64,
    currentVersion: '17.9.6',
    availableVersion: null,
    imageDigest: 'sha256:c1413b2396b3f608017111b4e4bcd6dd479acab687e6dadf5e7fcf27011fc8c2',
    source: {
      path: 'compose',
      sourceUrl: 'catalog/D09-01/compose.yaml',
      sourceRevision: '8f31d0c',
      policyVerdict: 'compliant',
      policyNotes: [
        'All-in-one image pinned by digest.',
        'Proxy gate configured; no native SSO assumed.',
      ],
    },
    resources: { cpu: 4, memoryMb: 4096, diskMb: 51_200 },
    usage: { cpuPercent: 22, memoryMb: 1_800, diskMb: 12_200 },
    backup: {
      lastSuccessHoursAgo: 3,
      lastVerifiedRestoreDaysAgo: null,
      schedule: 'Daily 02:40 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: false,
    published: true,
  },
  {
    id: 'inst-insights',
    slug: 'insights',
    entryKey: 'D11-01',
    entryKeys: ['D11-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 88,
    currentVersion: '0.57.3',
    availableVersion: null,
    imageDigest: 'sha256:c128529e4117e98fe99bea82c57845f8081460dcb8f3427d5bceacec52fdfbba',
    source: {
      path: 'dockerfile',
      sourceUrl: 'https://github.com/metabase/metabase@v0.57.3',
      sourceRevision: '2c94b17',
      policyVerdict: 'compliant',
      policyNotes: [
        'Single JVM service; the database is external to the image.',
        'No published ports.',
      ],
    },
    resources: { cpu: 1, memoryMb: 2048, diskMb: 20_480 },
    usage: { cpuPercent: 14, memoryMb: 920, diskMb: 5_300 },
    backup: {
      lastSuccessHoursAgo: 5,
      lastVerifiedRestoreDaysAgo: 25,
      schedule: 'Daily 03:20 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: false,
    published: true,
  },
];

export const INSTANCE_OBSERVED_AT = at(-2);
export const INSTANCE_CREATED_BASE = daysAgo(1);
