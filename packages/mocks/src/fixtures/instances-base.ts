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
    id: 'inst-krayin',
    slug: 'krayin',
    entryKey: 'D01-02',
    entryKeys: ['D01-02'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 147,
    currentVersion: '2.2.0',
    availableVersion: '2.2.8',
    imageDigest: 'sha256:c14153c3effb06ac59db5e8938c049a57168cf2f84cbc663d554004bbeb2f4a6',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D01-02/docker-compose.yml @ v2.2.0',
      sourceRevision: '4e8a2c1',
      policyVerdict: 'compliant',
      policyNotes: [
        'Bundled MySQL and application in one image; pinned by digest.',
        'Proxy gate configured; no native SSO assumed.',
      ],
    },
    resources: { cpu: 2, memoryMb: 3072, diskMb: 12_288 },
    usage: { cpuPercent: 14, memoryMb: 1_150, diskMb: 4_600 },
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
    id: 'inst-atomic',
    slug: 'atomic',
    entryKey: 'D01-03',
    entryKeys: ['D01-03'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 120,
    currentVersion: '2.0.0',
    availableVersion: null,
    imageDigest: 'sha256:c14153c3effa084ea5c9143e4768da71959786c59d67a0f765fc19af71ed620b',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D01-03/docker-compose.yml @ v2.0.0',
      sourceRevision: 'a71f3d9',
      policyVerdict: 'compliant',
      policyNotes: [
        'Local build from pinned source tarball; Supabase sidecars pinned by digest.',
        'Proxy gate configured; no native SSO assumed.',
      ],
    },
    resources: { cpu: 4, memoryMb: 6144, diskMb: 32_768 },
    usage: { cpuPercent: 21, memoryMb: 2_100, diskMb: 8_900 },
    backup: {
      lastSuccessHoursAgo: 4,
      lastVerifiedRestoreDaysAgo: 12,
      schedule: 'Daily 02:10 Europe/Berlin',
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
    currentVersion: '7.2.4',
    availableVersion: null,
    imageDigest: 'sha256:c1413c49285526643f4fe2bc9dc04dc1b0dba7a8730d236e0877691cdefa6ef0',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D02-01/docker-compose.yml @ v7.2.4',
      sourceRevision: 'bc7d411',
      policyVerdict: 'compliant',
      policyNotes: [
        'Vendored Compose render set; inline first-boot bootstrap.',
        'Cron worker sends campaigns and segments; no published ports.',
      ],
    },
    resources: { cpu: 2, memoryMb: 2048, diskMb: 20_480 },
    usage: { cpuPercent: 16, memoryMb: 1_100, diskMb: 5_300 },
    backup: {
      lastSuccessHoursAgo: 5,
      lastVerifiedRestoreDaysAgo: 19,
      schedule: 'Daily 02:20 Europe/Berlin',
    },
    licenseRestricted: false,
    metadataStale: false,
    published: true,
  },
  {
    id: 'inst-erp',
    slug: 'erp',
    entryKey: 'D06-01',
    entryKeys: ['D06-01'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 138,
    currentVersion: '16.63.0',
    availableVersion: null,
    imageDigest: 'sha256:c14138c1729100d2d484398634190e224d3866fe98a36bdf4dd7be1a8fae4d94',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D06-01/docker-compose.yml @ v16.63.0',
      sourceRevision: 'd31f8b9',
      policyVerdict: 'compliant',
      policyNotes: [
        'Four services plus MariaDB; worker concurrency bounded by catalog default.',
        'No published ports.',
      ],
    },
    resources: { cpu: 4, memoryMb: 8192, diskMb: 81_920 },
    usage: { cpuPercent: 38, memoryMb: 4_700, diskMb: 24_100 },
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
    id: 'inst-dolibarr',
    slug: 'dolibarr',
    entryKey: 'D06-02',
    entryKeys: ['D06-02'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 74,
    currentVersion: '24.0.4',
    availableVersion: null,
    imageDigest: 'sha256:c14138c17292eec485a72c2322d18f02c7bcbd82b652980786e41d51ecfbdda9',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D06-02/docker-compose.yml @ v24.0.4',
      sourceRevision: '6c2e8a4',
      policyVerdict: 'compliant',
      policyNotes: [
        'Vendored Compose render set; official image plus MariaDB sidecar.',
        'Proxy gate configured; no native SSO assumed.',
      ],
    },
    resources: { cpu: 2, memoryMb: 3072, diskMb: 16_384 },
    usage: { cpuPercent: 11, memoryMb: 890, diskMb: 3_900 },
    backup: {
      lastSuccessHoursAgo: 6,
      lastVerifiedRestoreDaysAgo: 8,
      schedule: 'Daily 02:30 Europe/Berlin',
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
    currentVersion: '5.9.1',
    availableVersion: null,
    imageDigest: 'sha256:c14139e3e37c96f13135e79f78d8fdc92f59650e5e588eb6c15dba195b96e9a5',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D07-01/docker-compose.yml @ v5.9.1',
      sourceRevision: '5a0c7e2',
      policyVerdict: 'compliant',
      policyNotes: [
        'Vendored Compose render set; inline first-boot installer.',
        'Images pinned by digest; no published ports.',
      ],
    },
    resources: { cpu: 2, memoryMb: 3072, diskMb: 12_288 },
    usage: { cpuPercent: 8, memoryMb: 760, diskMb: 3_500 },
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
    currentVersion: '18.0.2',
    availableVersion: null,
    imageDigest: 'sha256:c1413b2396b3f608017111b4e4bcd6dd479acab687e6dadf5e7fcf27011fc8c2',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D09-01/docker-compose.yml @ v18.0.2',
      sourceRevision: '8f31d0c',
      policyVerdict: 'compliant',
      policyNotes: [
        'All-in-one image pinned by digest.',
        'Proxy gate configured; no native SSO assumed.',
      ],
    },
    resources: { cpu: 4, memoryMb: 4096, diskMb: 51_200 },
    usage: { cpuPercent: 20, memoryMb: 1_700, diskMb: 11_400 },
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
    entryKey: 'D11-02',
    entryKeys: ['D11-02'],
    state: 'ready',
    desiredState: 'running',
    ready: true,
    stateReason: null,
    profileKey: 'production',
    createdDaysAgo: 88,
    currentVersion: '26.9.0',
    availableVersion: null,
    imageDigest: 'sha256:c128529e4118ef1be9df54518847456b88e1711c91ccabe066ad74f706ee1fa8',
    source: {
      path: 'compose',
      sourceUrl: 'upstream/D11-02/docker-compose.yml @ v26.9.0',
      sourceRevision: '2c94b17',
      policyVerdict: 'compliant',
      policyNotes: [
        'Vendored Compose render set; Redash with PostgreSQL and Redis sidecars.',
        'Proxy gate configured; no native SSO assumed.',
      ],
    },
    resources: { cpu: 2, memoryMb: 4096, diskMb: 20_480 },
    usage: { cpuPercent: 13, memoryMb: 1_350, diskMb: 5_600 },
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
