import type { EntrySeed } from './catalog-seed';

/** D09-01: delivery work. */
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
    licenseNote:
      'OpenProject is GPL-3.0-only; bundled third-party components remain under their own licences.',
    imageRef: 'openproject/openproject:18.0.2',
    latestVersion: '18.0.2',
    currentVersion: '18.0.2',
    releaseUrl: 'https://github.com/opf/openproject/releases',
    stack: 'Ruby / Postgres',
    guaranteeClass: 'fa_gate',
    authMethod:
      'Proxy gate only: the product keeps its own local credential (native OIDC/SAML needs the Enterprise token for `sso_auth_providers`)',
    packaging: 'compose',
    packagingSource:
      'vendored definition (platform/upstream/D9) pinning the published all-in-one image @ 18.0.2',
    primaryInstanceId: 'inst-projects',
    sharedWith: [],
    httpPort: 80,
    resources: { cpu: 4, memoryMb: 4096, diskMb: 51200 },
    dependencies: ['database', 'cache', 'worker'],
    volumes: [
      { name: 'pgdata', mountPath: '/var/openproject/pgdata', quotaMb: 30720 },
      { name: 'assets', mountPath: '/var/openproject/assets', quotaMb: 20480 },
    ],
    operations: [
      {
        id: 'work_packages.read',
        label: 'Read work packages',
        mode: 'read',
        description: 'Work package status, assignee and dates.',
        path: '/api/v3/work_packages',
        method: 'GET',
      },
      {
        id: 'work_packages.write',
        label: 'Create work package',
        mode: 'write',
        description: 'Create a task or milestone in a project.',
        path: '/api/v3/work_packages',
        method: 'POST',
      },
      {
        id: 'time_entries.write',
        label: 'Log time entry',
        mode: 'write',
        description: 'Record hours against a work package.',
        path: '/api/v3/time_entries',
        method: 'POST',
      },
      {
        id: 'projects.write',
        label: 'Create project',
        mode: 'write',
        description: 'Create a project from a new opportunity.',
        path: '/api/v3/projects',
        method: 'POST',
        write: {
          fields: [
            { name: 'name', type: 'string', required: true, maxLength: 255 },
            {
              name: 'identifier',
              type: 'string',
              required: true,
              pattern: '^[a-z0-9][a-z0-9_-]{1,62}$',
            },
            { name: 'description', type: 'string', required: false, maxLength: 4096 },
          ],
          naturalKey: {
            lookupPath: '/api/v3/projects',
            lookupQuery:
              'filters=[{"name_and_identifier":{"operator":"=","values":["{identifier}"]}}]',
            foundPath: '_embedded.elements.0.id',
            field: 'identifier',
          },
          maxPerHour: 60,
        },
      },
    ],
    events: [
      { mode: 'webhook', label: 'work_package.updated' },
      { mode: 'poll', label: 'Poll overdue work packages', minimumIntervalMinutes: 15 },
    ],
    apiBaseUrl: 'https://openproject.seamnex.local/api',
    credentialGranularity: 'account',
    sessionMaxMinutes: 120,
    sloSupported: false,
    owner: { name: 'Project Administrator', team: 'Delivery' },
    notes:
      "Free core is genuinely capable. Advanced boards are paid features and are not assumed; the seeded administrator is the only account that exists before the opt-in sign-in relay provisions one per person (ADR-BE-22), and that path is not yet verified end to end. Runtime verified on 17.9.6; the definition now pins 18.0.2, whose all-in-one image bundles PostgreSQL 17 and 18 (both with pgvector), memcached, Caddy and the worker (plus a hocuspocus collaborative-editing process), so the definition is a single service that exposes port 80 and never publishes a host port. PGVERSION defaults to 17 so an existing pgdata volume keeps starting on its PostgreSQL 17 cluster; switching to 18 requires the upstream PostgreSQL migration guide, backing up first and keeping the old volume until verification. The reservation is OpenProject's documented minimum for that image (4 cores / 4 GiB), because the bundled database, application server, web server and worker share one cgroup.",
    deviation:
      'Native OIDC/SAML is Enterprise-gated (`sso_auth_providers`): measured on 17.9.6 with OPENPROJECT_EDITION=standard, the OmniAuth strategy is filtered at boot and no provider can be signed in with, so the free core runs behind the proxy gate. The gate protects the route; it does not sign anyone in. ADR-BE-22 adds an opt-in relay that may sign a person in afterwards, and the class stays `fa_gate` either way. ADR-BE-15 records the flip to native OIDC once a token exists.',
    verifiedDaysAgo: 49,
    reviewDaysFromNow: 42,
  },
];
