import type { ImageScanReport, TrustedRegistryState } from '@seamnex/domain';
import { daysAgo, hoursAgo } from './context';

/**
 * NFR-4.16 — the allow-list the pull and build paths enforce.
 *
 * The entries are the namespaces the deployed fixtures actually come from, which is what makes the
 * screen checkable against the instance list: every `imageRef` in `instances-base.ts` resolves to one
 * of these, and a namespace that is removed here must visibly cost a product its next deploy.
 *
 * Version 5 exists so the screen has a history to show. A list with only "today" tells an operator
 * nothing about whether the control is maintained or was written once and forgotten.
 */
export const TRUSTED_REGISTRIES: TrustedRegistryState = {
  current: {
    version: 5,
    contentHash: 'sha256:91c4d8a7f0e2b6d35c8a1470e9b2d6f4a0c3e8b1d5f7924a6c0e3b8d1f4a7c25',
    entries: [
      'docker.io/dolibarr',
      'docker.io/frappe',
      'docker.io/kong',
      'docker.io/library',
      'docker.io/mautic',
      'docker.io/openproject',
      'docker.io/orangehrm',
      'docker.io/postgrest',
      'docker.io/redash',
      'docker.io/supabase',
      'docker.io/webkul',
      'ghcr.io/seamnex',
    ],
    note: 'Added docker.io/kong for the D01-03 Supabase self-host render set.',
    createdBy: 'usr-r1-platform-admin',
    createdAt: hoursAgo(26),
  },
  history: [
    {
      version: 5,
      createdAt: hoursAgo(26),
      createdBy: 'usr-r1-platform-admin',
      note: 'Added docker.io/kong for the D01-03 Supabase self-host render set.',
      entryCount: 12,
    },
    {
      version: 4,
      createdAt: daysAgo(12),
      createdBy: 'usr-r1-platform-admin',
      note: 'Added docker.io/redash, docker.io/supabase and docker.io/postgrest for the D11-02, D01-03 and D06-01 catalogue entries.',
      entryCount: 11,
    },
    {
      version: 3,
      createdAt: daysAgo(41),
      createdBy: 'usr-r1-platform-admin',
      note: 'Added docker.io/webkul and docker.io/dolibarr for the D01-02 and D06-02 catalogue entries.',
      entryCount: 8,
    },
    {
      version: 2,
      createdAt: daysAgo(96),
      createdBy: 'usr-r1-platform-admin',
      note: 'Added the platform registry ghcr.io/seamnex for our own wrapper images.',
      entryCount: 6,
    },
    {
      version: 1,
      createdAt: daysAgo(140),
      createdBy: 'system',
      note: 'Shipped default from packages/db/src/seed/trusted-registries.json (NFR-4.16).',
      entryCount: 5,
    },
  ],
};

/**
 * NFR-4.6 / S-10 — the retained scans, one per instance and digest.
 *
 * Three states are represented on purpose, because the screen's job is to tell them apart:
 * `passed` (six deployments), `blocked` with a finding (Krayin CRM), and `error` — the scanner could
 * not finish, which is *not* a pass. Every digest below is the one `instances-base.ts` deploys, so
 * a scan is evidence about the running image rather than about a version that was replaced.
 */
export const IMAGE_SCANS: ImageScanReport[] = [
  {
    instanceId: 'inst-krayin',
    imageRef: 'webkul/krayin:2.2.0',
    imageDigest: 'sha256:c14153c3effb06ac59db5e8938c049a57168cf2f84cbc663d554004bbeb2f4a6',
    /*
     * The deployment predates the scan, so the control blocks the next pull rather than stopping a
     * service that is already running. 2.2.8 fixes the finding.
     */
    verdict: 'blocked',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(9),
    severityCounts: { critical: 1, high: 4, medium: 16, low: 33, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [
      {
        id: 'CVE-2026-31884',
        package: 'libxml2',
        installedVersion: '2.12.7-r1',
        fixedVersion: '2.12.9-r0',
        severity: 'critical',
        title: 'Use-after-free in xmlParseChunk allows remote code execution',
        url: 'https://osv.dev/vulnerability/CVE-2026-31884',
      },
    ],
    reportKey: 'scans/inst-krayin/sha256-c14153c3.json',
  },
  {
    instanceId: 'inst-atomic',
    imageRef: 'seamnex/atomic-crm:2.0.0',
    imageDigest: 'sha256:c14153c3effa084ea5c9143e4768da71959786c59d67a0f765fc19af71ed620b',
    verdict: 'passed',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(9),
    severityCounts: { critical: 0, high: 1, medium: 7, low: 21, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: 'scans/inst-atomic/sha256-c14153c3.json',
  },
  {
    instanceId: 'inst-marketing',
    imageRef: 'mautic/mautic:7.2.4-apache',
    imageDigest: 'sha256:c1413c49285526643f4fe2bc9dc04dc1b0dba7a8730d236e0877691cdefa6ef0',
    verdict: 'passed',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(9),
    severityCounts: { critical: 0, high: 0, medium: 5, low: 19, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: 'scans/inst-marketing/sha256-c1413c49.json',
  },
  {
    instanceId: 'inst-erp',
    imageRef: 'frappe/erpnext:v16.63.0',
    imageDigest: 'sha256:c14138c1729100d2d484398634190e224d3866fe98a36bdf4dd7be1a8fae4d94',
    verdict: 'error',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(20),
    severityCounts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: null,
  },
  {
    instanceId: 'inst-dolibarr',
    imageRef: 'dolibarr/dolibarr:24.0.4',
    imageDigest: 'sha256:c14138c17292eec485a72c2322d18f02c7bcbd82b652980786e41d51ecfbdda9',
    verdict: 'passed',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(9),
    severityCounts: { critical: 0, high: 1, medium: 6, low: 18, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: 'scans/inst-dolibarr/sha256-c14138c1.json',
  },
  {
    instanceId: 'inst-people',
    imageRef: 'orangehrm/orangehrm:5.9.1',
    imageDigest: 'sha256:c14139e3e37c96f13135e79f78d8fdc92f59650e5e588eb6c15dba195b96e9a5',
    verdict: 'passed',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(9),
    severityCounts: { critical: 0, high: 0, medium: 6, low: 24, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: 'scans/inst-people/sha256-c14139e3.json',
  },
  {
    instanceId: 'inst-projects',
    imageRef: 'openproject/openproject:18.0.2',
    imageDigest: 'sha256:c1413b2396b3f608017111b4e4bcd6dd479acab687e6dadf5e7fcf27011fc8c2',
    verdict: 'passed',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: hoursAgo(9),
    severityCounts: { critical: 0, high: 2, medium: 14, low: 31, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: 'scans/inst-projects/sha256-c1413b23.json',
  },
  {
    instanceId: 'inst-insights',
    imageRef: 'redash/redash:26.9.0',
    imageDigest: 'sha256:c128529e4118ef1be9df54518847456b88e1711c91ccabe066ad74f706ee1fa8',
    verdict: 'passed',
    scanner: 'trivy',
    scannerVersion: '0.57.1',
    scannedAt: daysAgo(2),
    severityCounts: { critical: 0, high: 0, medium: 4, low: 18, unknown: 0 },
    blockingSeverities: ['critical'],
    findings: [],
    reportKey: 'scans/inst-insights/sha256-c128529e.json',
  },
];
