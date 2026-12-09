import type { EntrySeed } from './catalog-seed';

/** D09-01–D11-01: delivery work and the reporting platform. */
export const ENTRY_SEEDS_B: EntrySeed[] = [
  {
    key: 'D09-01',
    domain: 'Project & Work Management',
    cluster: 'Core Operations',
    product: 'OpenProject',
    description:
      'Gantt, baseline and budget reporting alongside agile boards, backlogs and time tracking for delivery teams.',
    repoUrl: 'https://github.com/opf/openproject',
    licenseId: 'GPL-3.0',
    stack: 'Ruby / Postgres',
    // Published as `openproject/openproject`; the derived name would be `openproject` alone, which
    // resolves to docker.io/library and does not exist. Same defect class as D1's explicit ref.
    imageRef: 'openproject/openproject:17.9.6',
    latestVersion: '17.9.6',
    // A gate, not header injection. OpenProject reads no forwarded identity header: the edge
    // requires a platform session and the product then asks for its own password, which is the
    // definition of `fa_gate` (FR-2.16 c). It carried `fa_header` because "SSO is an Enterprise
    // feature" was recorded in the wrong field — `fa_header` is a promise that the user arrives
    // signed in, and no OpenProject deployment on this platform does (ADR-BE-15).
    guaranteeClass: 'fa_gate',
    authMethod:
      'Proxy gate only: the product keeps its own local credential (native OIDC/SAML needs the Enterprise token for `sso_auth_providers`)',
    packaging: 'compose',
    packagingSource: 'upstream definition (upstream/D09-01 in the catalogue checkout) @ 17.9.6',
    primaryInstanceId: 'inst-projects',
    sharedWith: [],
    // The container port, not a host port: the definition declares `expose: ['80']`, and the
    // platform never binds a host port.
    httpPort: 80,
    resources: { cpu: 4, memoryMb: 4096, diskMb: 51_200 },
    dependencies: ['database', 'cache', 'worker'],
    volumes: [
      { name: 'pgdata', mountPath: '/var/openproject/pgdata', quotaMb: 30_720 },
      { name: 'assets', mountPath: '/var/openproject/assets', quotaMb: 20_480 },
    ],
    operations: [
      {
        id: 'work_packages.read',
        label: 'Read work packages',
        mode: 'read',
        description: 'Work package status, assignee and dates.',
      },
      {
        id: 'projects.write',
        label: 'Create project',
        mode: 'write',
        description: 'Create a project from a new opportunity.',
        path: '/api/v3/projects',
        method: 'POST',
        // ADR-BE-45: the declared request shape is what an account-wide token is bounded to.
        write: {
          fields: [
            { name: 'name', type: 'string', required: true, maxLength: 255 },
            {
              name: 'identifier',
              type: 'string',
              required: true,
              pattern: '^[a-z0-9][a-z0-9_-]{1,62}$',
            },
            { name: 'description', type: 'string', required: false, maxLength: 4_096 },
          ],
          naturalKey: {
            lookupPath: '/api/v3/projects',
            lookupQuery: 'filters=[{"identifier":{"operator":"=","values":["{identifier}"]}}]',
            foundPath: 'elements.0.id',
            field: 'identifier',
          },
          maxPerHour: 60,
        },
      },
      {
        id: 'work_packages.write',
        label: 'Create work package',
        mode: 'write',
        description: 'Create a task or milestone in a project.',
      },
      {
        id: 'time_entries.write',
        label: 'Log time entry',
        mode: 'write',
        description: 'Record hours against a work package.',
      },
    ],
    events: [
      { mode: 'webhook', label: 'work_package.updated' },
      { mode: 'poll', label: 'Poll overdue work packages', minimumIntervalMinutes: 15 },
    ],
    credentialGranularity: 'account',
    sessionMaxMinutes: 120,
    sloSupported: false,
    owner: { name: 'Project Administrator', team: 'Delivery' },
    notes:
      'Free core is genuinely capable. Advanced boards are paid features and are not assumed; the seeded administrator is the only account that exists before the opt-in sign-in relay provisions one per person (ADR-BE-22).',
    deviation:
      'Native OIDC/SAML is Enterprise-gated (`sso_auth_providers`): measured on 17.9.6 with `OPENPROJECT_EDITION=standard`, the OmniAuth strategy is filtered at boot, so the free core runs behind the proxy gate. ADR-BE-15 records the flip to native OIDC once a token exists.',
    verifiedDaysAgo: 18,
    reviewDaysFromNow: 73,
  },
  {
    key: 'D11-01',
    domain: 'Data, Reporting & BI',
    cluster: 'Enabling Platform',
    product: 'Metabase',
    description:
      'Visual query builder, dashboards, alerts and subscriptions for non-technical managers.',
    repoUrl: 'https://github.com/metabase/metabase',
    licenseId: 'AGPL-3.0',
    stack: 'JVM / Postgres',
    guaranteeClass: 'fa_gate',
    authMethod: 'Proxy gate only: the product keeps its own credential (SSO is a paid tier)',
    packaging: 'dockerfile',
    packagingSource: 'repository Dockerfile @ v0.57.3',
    imageRef: 'metabase/metabase:v0.57.3',
    latestVersion: '0.57.3',
    primaryInstanceId: 'inst-insights',
    sharedWith: [],
    httpPort: 3000,
    resources: { cpu: 1, memoryMb: 2048, diskMb: 20_480 },
    dependencies: ['database'],
    volumes: [{ name: 'mb-data', mountPath: '/metabase-data', quotaMb: 20_480 }],
    operations: [
      {
        id: 'cards.read',
        label: 'Read cards and dashboards',
        mode: 'read',
        description: 'Saved questions and dashboard definitions.',
      },
      {
        id: 'datasets.read',
        label: 'Read datasets',
        mode: 'read',
        description: 'Query results for reporting extracts.',
      },
    ],
    events: [
      { mode: 'schedule', label: 'Scheduled dashboard subscription', minimumIntervalMinutes: 60 },
    ],
    credentialGranularity: 'none',
    sessionMaxMinutes: 30,
    sloSupported: false,
    owner: { name: 'BI Analyst', team: 'Business Intelligence' },
    notes:
      'Read-only for workflows: the product cannot issue scoped credentials (C-11), so no write workflow may target it.',
    deviation:
      'SSO, sandboxing and audit logs are paid tiers in the source document; the free edition runs behind the proxy gate.',
    verifiedDaysAgo: 25,
    reviewDaysFromNow: 65,
  },
];
