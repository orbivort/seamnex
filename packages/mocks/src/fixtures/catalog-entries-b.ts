import type { EntrySeed } from './catalog-seed';

/** D09-01–D11-02: delivery work and the reporting platform. */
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
  {
    key: 'D11-02',
    domain: 'Data, Reporting & BI',
    cluster: 'Enabling Platform',
    product: 'Redash',
    description:
      'Open-source SQL query, visualization and dashboard tool that connects to more than 35 data sources and schedules refreshes and alerts.',
    repoUrl: 'https://github.com/getredash/redash',
    licenseId: 'BSD-2-Clause',
    licenseNote:
      'Redash is distributed under the BSD 2-Clause licence (LICENSE in upstream tag v26.9.0, Copyright (c) 2013-2020, Arik Fraimovich). The official image also bundles Debian 12, Python 3.13 and third-party Python/JS components under their own licences; see THIRD-PARTY-NOTICES.md §4.8, §6.11 and gap G9.',
    imageRef: 'redash/redash:26.9.0',
    latestVersion: '26.9.0',
    currentVersion: '26.9.0',
    releaseUrl: 'https://github.com/getredash/redash/releases',
    stack: 'Python / PostgreSQL / Redis',
    guaranteeClass: 'fa_gate',
    authMethod:
      'Proxy gate only — Redash keeps its own email/password login; REST API calls authenticate with a per-user API key in the Authorization: Key header',
    packaging: 'compose',
    packagingSource:
      'vendored Compose render set (upstream/D11-02/docker-compose.yml) using the official redash/redash:26.9.0 image pulled from Docker Hub, pinned by tag and digest, with postgres:17.12-alpine and redis:7.4.12-alpine sidecars pinned by tag and digest',
    primaryInstanceId: 'inst-insights',
    sharedWith: [],
    httpPort: 5000,
    resources: { cpu: 2, memoryMb: 4096, diskMb: 20480 },
    dependencies: ['database', 'cache', 'worker'],
    volumes: [{ name: 'redash-db', mountPath: '/var/lib/postgresql/data', quotaMb: 16384 }],
    operations: [
      {
        id: 'queries.read',
        label: 'Read queries',
        mode: 'read',
        description: 'List saved queries with their data source, schedules and ownership metadata.',
        path: '/api/queries',
        method: 'GET',
      },
      {
        id: 'query.read',
        label: 'Read a query',
        mode: 'read',
        description:
          'Fetch one saved query with its SQL text, visualization options and recent results metadata.',
        path: '/api/queries/{id}',
        method: 'GET',
      },
      {
        id: 'dashboards.read',
        label: 'Read dashboards',
        mode: 'read',
        description: 'List dashboards with their slug, owner and widget layout metadata.',
        path: '/api/dashboards',
        method: 'GET',
      },
      {
        id: 'dashboard.read',
        label: 'Read a dashboard',
        mode: 'read',
        description: 'Fetch one dashboard by slug with its widgets and the queries behind them.',
        path: '/api/dashboards/{slug}',
        method: 'GET',
      },
      {
        id: 'data_sources.read',
        label: 'Read data sources',
        mode: 'read',
        description:
          'List the connected data sources the instance can query, without returning stored credentials.',
        path: '/api/data_sources',
        method: 'GET',
      },
      {
        id: 'alerts.read',
        label: 'Read alert state',
        mode: 'read',
        description:
          'List alert definitions and their current state for queries the account can access.',
        path: '/api/alerts',
        method: 'GET',
      },
      {
        id: 'users.read',
        label: 'Read users',
        mode: 'read',
        description:
          'List user accounts with their organization, group membership and active state.',
        path: '/api/users',
        method: 'GET',
      },
    ],
    events: [
      { mode: 'webhook', label: 'Alert notifications through configured webhook destinations' },
      {
        mode: 'poll',
        label: 'Poll queries, dashboards, data sources and alerts',
        minimumIntervalMinutes: 15,
      },
    ],
    apiBaseUrl: 'https://redash.seamnex.local/api',
    integrationAuthMethod:
      "Proxy gate only — Redash session login for the UI; REST API calls use a Redash user account's API key in the Authorization: Key header",
    credentialGranularity: 'account',
    sessionMaxMinutes: 360,
    sloSupported: false,
    owner: { name: 'BI Analyst', team: 'Business Intelligence' },
    notes:
      "The render set is a vendored Compose project using the official redash/redash:26.9.0 image from Docker Hub with pinned postgres:17.12-alpine and redis:7.4.12-alpine sidecars and the upstream scheduler and worker roles; no image is built locally. On start the `redash` service runs `/app/manage.py database create_tables` (which builds the schema only when the database is empty and stamps the migration head) followed by `/app/manage.py db upgrade`, then execs the image's own `/app/bin/docker-entrypoint server`; the scheduler and worker services wait for that healthcheck before starting. The first visit to `/setup` creates the initial organization and administrator account — no administrator credential is declared in the environment schema. `REDASH_DATABASE_URL` and `REDASH_REDIS_URL` are assembled by the Compose file from the declared host/port/name/user/password variables; the database password is restricted to URL-safe characters because it is interpolated into the PostgreSQL URL. `REDASH_COOKIE_SECRET` and `REDASH_SECRET_KEY` are separate required secrets: rotating the cookie secret signs existing sessions out, and rotating `REDASH_SECRET_KEY` makes previously encrypted data-source credentials unreadable without the upstream re-encryption command. `REDASH_HOST` must equal the public HTTPS route, because Redash builds absolute links and notification URLs from it. The `redash-db` volume at `/var/lib/postgresql/data` holds the application database, saved query definitions and query results and is the state to back up; Redis holds only cache and queue state and runs without persistence. Outbound e-mail (invitations, password resets, alerts) requires a reachable SMTP relay; the default `localhost` does not deliver. TLS terminates at the platform edge, and `REDASH_ENFORCE_HTTPS` must remain false because Redash's ProxyFix trusts only `X-Forwarded-For` and `Host`, not `X-Forwarded-Proto`. No nginx container is included; the platform edge routes directly to the `redash` service on container port 5000. Upgrade the server, scheduler and all workers together on a version bump.",
    deviation:
      "Upstream getredash/redash ships a build Dockerfile and no runtime Compose definition for the official image; the production template lives in getredash/setup (`data/compose.yaml`). This render set adapts that layout: the application services pull the official `redash/redash:26.9.0` image directly from Docker Hub pinned by tag and digest, with no local build; the upstream `nginx` reverse proxy is omitted because the platform edge owns ingress and routes directly to the `redash` service; published host ports are replaced by `expose: ['5000']`; the upstream `pgautoupgrade/pgautoupgrade:17-alpine` and mutable `redis:7-alpine` images are replaced by official `postgres:17.12-alpine` and `redis:7.4.12-alpine` pinned by tag and digest; and because the upstream template initializes the schema with a separate `create_db` command, the `redash` service runs `create_tables` and `db upgrade` in its entrypoint before starting gunicorn so a managed deployment starts without a manual one-shot step. No upstream application code is patched and no inline bootstrap config is added.",
    verifiedDaysAgo: 1,
    reviewDaysFromNow: 90,
  },
];
