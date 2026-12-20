import type { CatalogEntry, EnvProfile, EnvSchemaVar } from '@seamnex/domain';
import { at, daysAgo } from './context';

const BASE_VARS: EnvSchemaVar[] = [
  {
    name: 'ADMIN_EMAIL',
    purpose: 'Bootstrap administrator address; receives the first sign-in invitation.',
    type: 'string',
    required: true,
    defaultValue: null,
    constraint: 'valid e-mail address',
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_and_instance',
  },
  {
    name: 'ADMIN_DISPLAY_NAME',
    purpose: 'Display name for the bootstrap administrator account.',
    type: 'string',
    required: false,
    defaultValue: null,
    constraint: '1–80 characters',
    rule: { minLength: 1, maxLength: 80 },
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_and_instance',
  },
  {
    name: 'SMTP_HOST',
    purpose: 'Outbound mail relay used for notifications and password resets.',
    type: 'string',
    required: true,
    defaultValue: 'smtp.seamnex.local',
    constraint: 'hostname or IP',
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_only',
  },
  {
    name: 'SMTP_PORT',
    purpose: 'Relay port. 587 implies STARTTLS.',
    type: 'integer',
    required: false,
    defaultValue: '587',
    constraint: '1–65535',
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_only',
  },
  {
    name: 'SMTP_USERNAME',
    purpose: 'Relay account name.',
    type: 'string',
    required: false,
    defaultValue: null,
    constraint: null,
    conditional: 'required when SMTP_PASSWORD is set',
    secret: false,
    overrideCeiling: 'profile_only',
  },
  {
    name: 'SMTP_PASSWORD',
    purpose: 'Relay account password. Stored in the platform secret store and never re-displayed.',
    type: 'secret',
    required: false,
    defaultValue: null,
    constraint: 'minimum 12 characters',
    rule: { minLength: 12 },
    conditional: 'required when SMTP_USERNAME is set',
    secret: true,
    overrideCeiling: 'none',
  },
  {
    name: 'DB_PASSWORD',
    purpose: 'Generated database password for the instance-local database role.',
    type: 'secret',
    required: true,
    defaultValue: null,
    constraint: 'minimum 24 characters',
    conditional: null,
    secret: true,
    overrideCeiling: 'none',
  },
  {
    name: 'TZ',
    purpose: 'Container timezone. Affects log timestamps and scheduled jobs.',
    type: 'enum',
    required: false,
    defaultValue: 'Europe/Berlin',
    constraint: null,
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_and_instance',
    options: ['Europe/Berlin', 'Europe/London', 'UTC'],
  },
  {
    name: 'CLIENT_MAX_BODY_SIZE',
    purpose: 'Largest accepted request body in megabytes.',
    type: 'integer',
    required: false,
    defaultValue: '64',
    constraint: '1–2048',
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_only',
  },
];

const PRODUCT_VARS: Record<string, EnvSchemaVar[]> = {
  'D01-02': [
    {
      name: 'KRAYIN_APP_URL',
      purpose:
        'Public base URL at which Krayin is reached, written to the application `.env` on every start and used by Laravel for redirects, absolute links and the Secure-cookie decision. With the platform edge terminating TLS this must be the published HTTPS route including the edge port (`https://krayin.seamnex.localhost:8443` on the development edge), with no trailing slash or path. A plain `http://` value is accepted for local development only and disables the Secure cookie flag.',
      type: 'url',
      required: true,
      defaultValue: 'https://krayin-crm.seamnex.localhost:8443',
      constraint: 'Absolute http(s) URL with host, no trailing slash, path, query or fragment',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^/?#\\s]+$',
        patternDescription:
          'an absolute http(s) URL with a host and no trailing slash, path, query or fragment',
      },
    },
    {
      name: 'KRAYIN_APP_KEY',
      purpose:
        'Laravel application encryption key written to `APP_KEY` on every start. The official image ships a public key, so this must be freshly generated for the instance: run `php artisan key:generate --show` or prefix `base64:` to the standard base64 encoding of 32 cryptographically random bytes. Changing it makes existing encrypted values and sessions unreadable.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        'Exactly 51 characters: `base64:` followed by 44 base64 characters encoding 32 random bytes',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 51,
        maxLength: 51,
        pattern: '^base64:[A-Za-z0-9+/]{43}=$',
        patternDescription:
          '`base64:` followed by the standard base64 encoding of exactly 32 bytes',
      },
    },
    {
      name: 'KRAYIN_APP_TIMEZONE',
      purpose:
        'PHP/IANA timezone identifier written to `APP_TIMEZONE` on every start and used for dates and times displayed by Krayin. The render set defaults to `UTC`; set a team-local zone such as `Asia/Shanghai` only when that is what operators expect to see. An empty value is normalised to `UTC` by the bootstrap.',
      type: 'string',
      required: false,
      defaultValue: 'UTC',
      constraint:
        "Recognised PHP/IANA timezone identifier such as `UTC` or `Asia/Shanghai` (the bootstrap validates it against PHP's timezone list)",
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^[A-Za-z0-9_+.-]+(?:/[A-Za-z0-9_+.-]+)*$',
        patternDescription:
          'an IANA timezone identifier using letters, digits, underscore, plus, dot and slash',
      },
    },
    {
      name: 'KRAYIN_DB_ROOT_PASSWORD',
      purpose:
        "Password for the bundled MySQL `root` account, consumed only by the bootstrap helper. On a first boot with the image's untouched datadir the helper briefly starts a private socket-only MySQL instance and sets the root password to this value; on later starts it must authenticate with this value to open the existing datadir. The helper then shuts that temporary instance down before supervisord starts the normal MySQL service. This setting is not a rotation mechanism: changing it after first boot does not change the stored root password and makes bootstrap fail until the original credential is restored. Store it in the platform secret store and keep it with any backup of `krayin-db`; it is never defaulted.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '16-256 printable non-space ASCII characters; must differ from KRAYIN_DB_PASSWORD; must remain the existing root credential after first boot',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 16,
        maxLength: 256,
        pattern: '^[!-~]+$',
        patternDescription: 'printable non-space ASCII characters only',
      },
    },
    {
      name: 'KRAYIN_DB_PASSWORD',
      purpose:
        "Password of the `krayin` MySQL application account, written to `DB_PASSWORD` in `.env` and set on the bundled MySQL on every start. The helper rotates the accounts `'krayin'@'127.0.0.1'` and `'krayin'@'localhost'` to this value before the normal services start, so the declared secret and a preserved data volume stay in step. Store it in the platform secret store; it has no default.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '16-256 printable non-space ASCII characters; must differ from KRAYIN_DB_ROOT_PASSWORD',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 16,
        maxLength: 256,
        pattern: '^[!-~]+$',
        patternDescription: 'printable non-space ASCII characters only',
      },
    },
    {
      name: 'KRAYIN_ADMIN_NAME',
      purpose:
        'Display name of the initial Krayin administrator (`users.id = 1`). The bootstrap applies it only while that account still carries the shipped factory password; after an operator changes the password the account is left untouched and this value is ignored until reset inside Krayin. Leading and trailing whitespace is stripped.',
      type: 'string',
      required: true,
      defaultValue: 'Platform Administrator',
      constraint: '1-255 bytes after trimming; must contain a non-whitespace character',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 255,
        pattern: '\\S',
        patternDescription: 'contains at least one non-whitespace character',
      },
    },
    {
      name: 'KRAYIN_ADMIN_EMAIL',
      purpose:
        'Email address and login of the initial Krayin administrator (`users.id = 1`). The bootstrap applies it only while the factory password `admin123` still verifies; after a real password is set the admin account is never overwritten from the environment. Use a monitored mailbox, because Krayin also addresses account and system notices here.',
      type: 'string',
      required: true,
      defaultValue: 'crm.admin@example.com',
      constraint: 'Valid email address of at most 255 bytes after trimming',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        maxLength: 255,
        pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
        patternDescription: 'an email address such as crm.admin@example.com',
      },
    },
    {
      name: 'KRAYIN_ADMIN_PASSWORD',
      purpose:
        'Password for the initial Krayin administrator (`users.id = 1`). The bootstrap replaces the shipped demo password only while the stored hash still verifies as the factory password `admin123`; an already-changed administrator password is never reset. Store it in the platform secret store and give it to the operator for first login. The shipped default and non-ASCII or whitespace-containing passwords are refused.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: '12-72 printable non-space ASCII characters; not the shipped default `admin123`',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 12,
        maxLength: 72,
        pattern: '^[!-~]+$',
        patternDescription: '12-72 printable non-space ASCII characters',
        disallow: ['admin123'],
      },
    },
  ],
  'D01-03': [
    {
      name: 'ATOMIC_CRM_PUBLIC_URL',
      purpose:
        'Public origin at which Atomic CRM is reached, with no trailing slash or path. It is written to the SPA runtime config as `supabaseUrl`, to GoTrue as `SITE_URL`, `API_EXTERNAL_URL` and the JWT issuer, to the generated Supabase runtime scripts, and to `CRM_BASE_URL` for Edge Functions. With the platform edge terminating TLS this must be the published HTTPS origin including the edge port (`https://atomic-crm.seamnex.localhost:8443` on the development edge). A plain `http://` value is accepted for local development only. Changing it after first boot invalidates existing user sessions until they sign in again.',
      type: 'url',
      required: true,
      defaultValue: 'https://atomic-crm.seamnex.localhost:8443',
      constraint:
        'Absolute http(s) origin with host and optional port, no trailing slash, path, query or fragment',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^/?#\\s]+$',
        patternDescription:
          'an absolute http(s) URL with a host and no trailing slash, path, query or fragment',
      },
    },
    {
      name: 'ATOMIC_CRM_DB_PASSWORD',
      purpose:
        "Password for the `postgres` superuser of the private Supabase PostgreSQL service, which this render set also assigns to its `authenticator`, `pgbouncer`, `supabase_auth_admin`, `supabase_functions_admin` and `supabase_storage_admin` roles. It is interpolated unescaped into the sidecars' PostgreSQL connection URLs and service SQL, so it must be URL-safe. It is applied when the `atomic-crm-db` data volume is first initialized; changing it afterwards does not rotate the stored roles and breaks every sidecar until the database password is changed to match or the volume is reset. Store it in the platform secret store and keep it with any backup of `atomic-crm-db`; it has no default.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '16-128 URL-safe characters: letters, digits, dot, underscore, tilde or hyphen only',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 16,
        maxLength: 128,
        pattern: '^[A-Za-z0-9._~-]+$',
        patternDescription:
          '16-128 URL-safe characters: letters, digits, dot, underscore, tilde or hyphen',
      },
    },
    {
      name: 'ATOMIC_CRM_ADMIN_EMAIL',
      purpose:
        'Email address and login of the first Atomic CRM administrator. The initializer creates this user once in GoTrue with the email already confirmed, so the first sign-in needs no mail delivery. It is matched as a Supabase Auth user; after provisioning, the in-app account email is authoritative and this value is not applied again. Use a monitored mailbox, because Atomic CRM addresses account and system notices here.',
      type: 'string',
      required: true,
      defaultValue: 'crm.admin@example.com',
      constraint: 'Valid email address of at most 255 bytes after trimming',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        maxLength: 255,
        pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
        patternDescription: 'an email address such as crm.admin@example.com',
      },
    },
    {
      name: 'ATOMIC_CRM_ADMIN_PASSWORD',
      purpose:
        'Password for the first Atomic CRM administrator, sent to GoTrue when the initializer provisions the account. It is read only while no administrator exists; after first boot, change the password in Atomic CRM and this value no longer controls the account. Store it in the platform secret store and give it or the login to the operator. It has no default.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: '12-72 printable non-space ASCII characters',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 12,
        maxLength: 72,
        pattern: '^[!-~]+$',
        patternDescription: '12-72 printable non-space ASCII characters',
      },
    },
    {
      name: 'ATOMIC_CRM_ADMIN_FIRST_NAME',
      purpose:
        "First name stored in the first administrator's Atomic CRM sales profile when the account is provisioned. It is applied only on first boot; the profile stays editable in the application afterwards. Leading and trailing whitespace is stripped.",
      type: 'string',
      required: true,
      defaultValue: 'Platform',
      constraint: 'At most 255 characters after trimming; must contain a non-whitespace character',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 255,
        pattern: '\\S',
        patternDescription: 'contains at least one non-whitespace character',
      },
    },
    {
      name: 'ATOMIC_CRM_ADMIN_LAST_NAME',
      purpose:
        "Last name stored in the first administrator's Atomic CRM sales profile when the account is provisioned. It is applied only on first boot; the profile stays editable in the application afterwards. Leading and trailing whitespace is stripped.",
      type: 'string',
      required: true,
      defaultValue: 'Administrator',
      constraint: 'At most 255 characters after trimming; must contain a non-whitespace character',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 255,
        pattern: '\\S',
        patternDescription: 'contains at least one non-whitespace character',
      },
    },
    {
      name: 'ATOMIC_CRM_SMTP_HOST',
      purpose:
        'Hostname or IP address of the SMTP relay GoTrue uses for invitations, email confirmation, email change and password recovery. The default `localhost` points at no relay inside the auth container, so mail is not delivered until this is set to a reachable relay; the application, sign-in and administrator-created accounts do not need SMTP. The platform neither provides nor tests a relay.',
      type: 'string',
      required: false,
      defaultValue: 'localhost',
      constraint:
        'Hostname or IPv4 address of at most 253 characters; default `localhost` disables delivery',
      conditional:
        'Set together with the other ATOMIC_CRM_SMTP_* values to enable outbound email; leave at localhost to disable it.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 253,
        pattern: '^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$',
        patternDescription: 'a hostname or IPv4 address made of letters, digits, dots and hyphens',
      },
    },
    {
      name: 'ATOMIC_CRM_SMTP_PORT',
      purpose:
        'TCP port of the SMTP relay GoTrue connects to when ATOMIC_CRM_SMTP_HOST names a real relay. The default is the submission port 587.',
      type: 'integer',
      required: false,
      defaultValue: '587',
      constraint: 'Integer between 1 and 65535',
      conditional: 'Consulted only when ATOMIC_CRM_SMTP_HOST names a reachable relay.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern:
          '^(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$',
        patternDescription: 'an integer between 1 and 65535',
      },
    },
    {
      name: 'ATOMIC_CRM_SMTP_USER',
      purpose:
        'SMTP authentication username for the relay, if it requires authentication. Leave unset for unauthenticated relays. It is passed to GoTrue as GOTRUE_SMTP_USER.',
      type: 'string',
      required: false,
      defaultValue: null,
      constraint: 'At most 255 characters; optional',
      conditional:
        'Consulted only when ATOMIC_CRM_SMTP_HOST names a reachable relay that requires authentication.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: { maxLength: 255 },
    },
    {
      name: 'ATOMIC_CRM_SMTP_PASSWORD',
      purpose:
        'SMTP authentication password for the relay, if it requires authentication. Leave unset for unauthenticated relays. It is passed to GoTrue as GOTRUE_SMTP_PASS and never written to the runtime web config or exposed to the browser.',
      type: 'secret',
      required: false,
      defaultValue: null,
      constraint: 'At most 512 characters; optional',
      conditional:
        'Consulted only when ATOMIC_CRM_SMTP_HOST names a reachable relay that requires authentication.',
      secret: true,
      overrideCeiling: 'none',
      rule: { maxLength: 512 },
    },
    {
      name: 'ATOMIC_CRM_SMTP_ADMIN_EMAIL',
      purpose:
        'Administrator From address GoTrue uses on mail it sends through SMTP. The default `noreply@example.com` is a placeholder for deployments without mail delivery; set it to a sender the relay accepts. It is passed as GOTRUE_SMTP_ADMIN_EMAIL.',
      type: 'string',
      required: false,
      defaultValue: 'noreply@example.com',
      constraint: 'Valid email address of at most 255 bytes after trimming',
      conditional: 'Consulted only when ATOMIC_CRM_SMTP_HOST names a reachable relay.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        maxLength: 255,
        pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
        patternDescription: 'an email address such as noreply@example.com',
      },
    },
    {
      name: 'ATOMIC_CRM_SMTP_SENDER_NAME',
      purpose:
        'Friendly sender name GoTrue uses on mail it sends through SMTP. It is passed as GOTRUE_SMTP_SENDER_NAME.',
      type: 'string',
      required: false,
      defaultValue: 'Atomic CRM',
      constraint: '1-255 characters after trimming; must contain a non-whitespace character',
      conditional: 'Consulted only when ATOMIC_CRM_SMTP_HOST names a reachable relay.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 255,
        pattern: '\\S',
        patternDescription: 'contains at least one non-whitespace character',
      },
    },
  ],
  'D02-01': [
    {
      name: 'MAUTIC_SITE_URL',
      purpose:
        "Public URL the product is reached at, written into `local.php` by the first-boot installer. It is the base of every absolute URL Mautic puts in an e-mail — unsubscribe links, tracked links, landing pages — so it must be the published route including the edge port (`https://mautic.seamnex.localhost:8443` on the development edge), not the container name. The platform derives it from the instance's own route at deploy time, so an instance under another slug or domain gets its own value without an override; override it only when the product is deliberately reached at an address other than its route. Installation-only: changing the route of a running instance has to be changed inside the product as well.",
      type: 'url',
      required: true,
      defaultValue: 'https://mautic.seamnex.localhost:8443',
      constraint:
        'Absolute URL, no trailing slash; must match the published route (`<slug>.<ingress domain>:<edge port>`)',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^/]+$',
        patternDescription: 'an absolute URL with no trailing slash and no path',
      },
    },
    {
      name: 'MAUTIC_DB_HOST',
      purpose:
        'Host of the MySQL server the installer creates its tables on. The render set ships that server as the `mautic-db` service, so the default is the service name; override it only to install against a database the platform does not manage.',
      type: 'string',
      required: true,
      defaultValue: 'mautic-db',
      constraint: 'Hostname or IP address reachable from the application container',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_][A-Za-z0-9_.-]*$',
        patternDescription: 'a host name or IP address, without a scheme, port or path',
      },
    },
    {
      name: 'MAUTIC_DB_PORT',
      purpose:
        'Port of that server. 3306 is what the installer expects and what the MariaDB container listens on.',
      type: 'integer',
      required: false,
      defaultValue: '3306',
      constraint: '1–65535',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: { pattern: '^[0-9]{1,5}$', patternDescription: 'a whole TCP port number, 1–65535' },
    },
    {
      name: 'MAUTIC_DB_NAME',
      purpose:
        'Schema the installer writes its tables into. The database container creates it empty on first start; the installer refuses a schema whose tables already exist, so resetting a failed installation means removing the `mautic-db` volume, not re-running against the old one.',
      type: 'string',
      required: true,
      defaultValue: 'mautic',
      constraint: 'MySQL identifier: letters, digits and underscores',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_]+$',
        patternDescription: 'letters, digits and underscores only',
        maxLength: 64,
      },
    },
    {
      name: 'MAUTIC_DB_USER',
      purpose:
        'Application database account, created with grants on `MAUTIC_DB_NAME` only. A profile may change it; an instance may not, because the account is created once by the database container and the installer never re-creates it.',
      type: 'string',
      required: true,
      defaultValue: 'mautic',
      constraint: 'MySQL account name; at most 32 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
      rule: {
        pattern: '^[A-Za-z0-9_.-]+$',
        patternDescription: 'letters, digits, underscore, dot and hyphen',
        maxLength: 32,
      },
    },
    {
      name: 'MAUTIC_DB_PASSWORD',
      purpose:
        'Password of that account. Injected into both the application and the database container, so the two cannot disagree; stored in the platform secret store and resolved at apply time, never rendered into the compose project.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 16 characters',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: { minLength: 16 },
    },
    {
      name: 'MAUTIC_DB_TABLE_PREFIX',
      purpose:
        "Prefix of every table the installation writes, and it must be empty. Mautic 7.2.4's installer records the prefix in `local.php` but creates the schema **unprefixed**: with `mautic_` the install reports 'Install complete' and the migration that runs immediately afterwards fails with `Table 'mautic.mautic_email_stats' doesn't exist`, leaving a product that answers but cannot save a campaign. The rule refuses any non-empty value, which is what turns that failure into a field error before the container starts; the ceiling stays at profile and instance only so an instance that already stored the old `mautic_` default can be converged back to empty. Installation-only either way.",
      type: 'string',
      required: false,
      defaultValue: '',
      constraint: 'Empty; a non-empty prefix is not supported by the 7.2.4 install path',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^$',
        patternDescription: 'empty — any prefix breaks the 7.2.4 install and its first migration',
      },
    },
    {
      name: 'MAUTIC_DATABASE_ROOT_PASSWORD',
      purpose:
        'MariaDB superuser password, read by `MARIADB_ROOT_PASSWORD` in the vendored render set. Declared and required because the database container has no fallback: an unset value leaves the container refusing to start and the installer with nothing to connect to. Independent of `MAUTIC_DB_PASSWORD`, which only holds schema rights.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 16 characters; must differ from MAUTIC_DB_PASSWORD',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: { minLength: 16 },
    },
    {
      name: 'MAUTIC_ADMIN_USERNAME',
      purpose:
        'Login of the initial administrator account, read once by the installer. Mautic keeps its own accounts (the entry is gate-only), so every later user and role is managed inside the product.',
      type: 'string',
      required: true,
      defaultValue: 'admin',
      constraint:
        'At least 3 characters; letters, digits and the characters Mautic accepts in a username',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^[A-Za-z0-9._@-]+$',
        patternDescription: 'letters, digits and the characters . _ @ -',
        minLength: 3,
      },
    },
    {
      name: 'MAUTIC_ADMIN_PASSWORD',
      purpose:
        'Password of that administrator, used by the install only. Nothing on the platform signs in with it, so it is the account an operator uses for the first login and for break-glass access.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 12 characters',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: { minLength: 12 },
    },
    {
      name: 'MAUTIC_ADMIN_EMAIL',
      purpose:
        'Address of that administrator and the mailbox Mautic uses for its own system messages (failed sends, cron errors). It must be a monitored address: Mautic writes to it when a campaign cannot send.',
      type: 'string',
      required: true,
      defaultValue: 'admin@example.com',
      constraint: 'Valid e-mail address',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
        patternDescription: 'an e-mail address, for example marketing-ops@seamnex.local',
      },
    },
    {
      name: 'MAUTIC_ADMIN_FIRSTNAME',
      purpose: "First name on the administrator's contact record. Read once by the installer.",
      type: 'string',
      required: false,
      defaultValue: 'Mautic',
      constraint: 'At most 64 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: { maxLength: 64 },
    },
    {
      name: 'MAUTIC_ADMIN_LASTNAME',
      purpose: "Last name on the administrator's contact record. Read once by the installer.",
      type: 'string',
      required: false,
      defaultValue: 'Admin',
      constraint: 'At most 64 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: { maxLength: 64 },
    },
  ],
  'D06-01': [
    {
      name: 'ERPNEXT_SITE_NAME',
      purpose:
        "Name of the single ERPNext site, and the value the image's nginx pins `FRAPPE_SITE_NAME_HEADER` to (`server_name`, the `X-Frappe-Site-Name` upstream header and the `try_files /<site>/public/...` prefix all read it). The platform derives it from the instance's own route host — `<slug>.<SEAMNEX_INGRESS_DOMAIN>`, `erpnext.seamnex.localhost` here — and that slug is the one the entry's `integration.apiBaseUrl` names, so the site and the API address describe the same deployment. A mismatch does not break the deployment, it produces links that point at a host the browser cannot resolve. A **bare host, with no scheme and no port**: the value is a Frappe *site name*, so it names the directory `sites/<name>`, the argument to `bench new-site`, nginx's `server_name` and the `try_files /<name>/public/` prefix. `http://erpnext.seamnex.localhost:8443` is not a valid site name and fails the first boot at `bench new-site` instead of producing a site — the same URL-shaped mistake the D9 default carried, there rejected by Rails with `400 Invalid host_name configuration`. The absolute URLs the product prints come from `ERPNEXT_SITE_ORIGIN`, not from this value: this one names the site, that one names the origin.",
      type: 'string',
      required: true,
      defaultValue: 'erpnext.seamnex.localhost',
      constraint:
        'Valid hostname (letters, digits, dots, dashes); no scheme, no port; created once on first start and not renamed afterwards',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SITE_ORIGIN',
      purpose:
        "Origin the product builds every absolute URL from — it is written to `host_name` in the site's `site_config.json`, which Frappe reads for password-reset links, notification and email bodies, print/export downloads and the post-login redirect. The platform derives it from the instance's own route as `scheme://<host>[:port]`, and the definition re-applies it on **every** start, so a route change reaches a running site at its next restart; promoted here from the first-boot bootstrap, which set it once to `http://<ERPNEXT_SITE_NAME>` and then never again — on a TLS edge at `:8443` that value sent every printed link to a plain-HTTP port nothing listens on, and on any later host change to the previous host. It is deliberately not the same value as `ERPNEXT_SITE_NAME`: that one is a Frappe *site name* (a directory and a `server_name`, no scheme, no port), this one is a URL. Frappe appends the path itself, so a trailing slash or a path belongs to neither.",
      type: 'url',
      required: true,
      defaultValue: 'https://erpnext.seamnex.localhost:8443',
      constraint:
        'Absolute URL, no trailing slash and no path; the port is present only when the edge publishes one',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^/]+$',
        patternDescription: 'an absolute URL with no trailing slash and no path',
      },
    },
    {
      name: 'ERPNEXT_DATABASE_HOST',
      purpose:
        'Host of the MariaDB server the site is created on. The vendored definition ships that server as the `erpnext-db` service, so the default is the service name; override it only to install against a database the platform does not manage.',
      type: 'string',
      required: true,
      defaultValue: 'erpnext-db',
      constraint: 'Hostname or IP address reachable from the backend container',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_DATABASE_PORT',
      purpose:
        'Port of that server. 3306 is what `bench new-site` expects for a MariaDB service and what the vendored database container listens on.',
      type: 'integer',
      required: false,
      defaultValue: '3306',
      constraint: '1–65535',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_REDIS_CACHE',
      purpose:
        "Redis URL used for the cache and the realtime (socket.io) channel: the definition writes it to both `redis_cache` and `redis_socketio` in `common_site_config.json`, which is where Frappe's own fallback puts the socket.io pub/sub channel when the second key is absent. The two must not be separated onto different instances by accident — pointing socket.io at the queue instance means a queue purge silently drops every open realtime connection. The vendored definition ships a dedicated `erpnext-redis-cache` service; a shared Redis works but then a cache flush also drops queued background jobs.",
      type: 'url',
      required: true,
      defaultValue: 'redis://erpnext-redis-cache:6379',
      constraint: 'redis:// URL (or host:port)',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_REDIS_QUEUE',
      purpose:
        'Redis URL used for the background job queue drained by the two workers. It is written into `common_site_config.json` on every start, so a change reaches a running instance without reinstalling the site.',
      type: 'url',
      required: true,
      defaultValue: 'redis://erpnext-redis-queue:6379',
      constraint: 'redis:// URL (or host:port)',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_DATABASE_ROOT_PASSWORD',
      purpose:
        "Password of the MariaDB privileged account `bench new-site` uses to create the site database and its own account. The image's entrypoint has no fallback for it, so an unset value leaves the database container refusing to start and the site never created. It is also read on **every** start, not only the first: `bench new-site` binds the site's own account to the client address of the container that ran it (`DbManager.get_current_host`), so a recreated container — reconfigure, upgrade, route change — would answer `Access denied` for a site whose database is perfectly intact. The bootstrap therefore re-creates that account for the address the container has now. Stored in the platform secret store and injected at apply time; it never enters the render set.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        "At least 16 characters; independent of the site's own database password, which `bench new-site` generates inside the product",
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'ERPNEXT_ADMIN_PASSWORD',
      purpose:
        "Password of the `Administrator` account the first-boot bootstrap creates. Read once, on the first install; later accounts and their roles are managed inside the product. Sign-in beyond that first account is meant to go through the platform identity provider (the entry's `native` guarantee class), and the platform's SSO registration is what makes that true — the account itself stays as the break-glass path, which is why it is still required.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 12 characters',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'ERPNEXT_SSO_ENABLED',
      purpose:
        "Whether the first boot writes a `Social Login Key` and turns on Frappe's social sign-in (`enable_social_login`). Frappe reads identity settings from a site-database row, never from the environment, so this is the switch the bootstrap obeys rather than a value the product consumes itself. `false` leaves the site exactly as the installer made it: password sign-in only, which is the declared fallback and not a broken state.",
      type: 'boolean',
      required: false,
      defaultValue: 'true',
      constraint: 'true or false',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_CLIENT_ID',
      purpose:
        'Client id the site presents to the identity provider — the `client_id` of the `Social Login Key`. The platform derives it as `seamnex-<instance slug>`, the same name `registerIdentity` registers in Keycloak, so the two halves cannot drift; the default names exactly one deployment and is only what the entry screen shows before an instance exists.',
      type: 'string',
      required: false,
      defaultValue: 'seamnex-erpnext',
      constraint: '`seamnex-<instance slug>`; must equal the client id the platform registered',
      conditional:
        'Required when ERPNEXT_SSO_ENABLED is true; derived from the route slug at deploy time.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^seamnex-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$',
        patternDescription: 'seamnex-<slug>, lower-case letters, digits and hyphens',
      },
    },
    {
      name: 'ERPNEXT_SSO_CLIENT_SECRET',
      purpose:
        "Client secret shared with the identity provider; the bootstrap stores it in the site's `Social Login Key`, and Frappe refuses to show the sign-in button when the stored secret is empty (`www/login.py` skips a key whose password does not decrypt). Leave it empty and the platform mints one at deploy time and writes it back here, which is what keeps the product's secret and Keycloak's registration equal. Without a value and without a minted one the bootstrap writes nothing and password sign-in stays in place.",
      type: 'secret',
      required: false,
      defaultValue: null,
      constraint: '24–128 characters, at least one letter and one digit',
      conditional:
        'Required when ERPNEXT_SSO_ENABLED is true; generated by the platform when left empty.',
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 24,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9._~-]+$',
        patternDescription: 'letters, digits and ._~- only, with at least one of each',
        notNumeric: true,
      },
    },
    {
      name: 'ERPNEXT_SSO_BASE_URL',
      purpose:
        "Issuer of the realm, as the *instance network* reaches it (`http://keycloak:8080/realms/seamnex`). Two things read it: the sign-in page, which renders a provider button only when `base_url` is set, and the platform's own `sso_login` probe, which fetches `<issuer>/.well-known/openid-configuration` from inside the instance network. It is deliberately not the browser's view of the IdP — the product talks to the issuer server-to-server, and the browser leg is `ERPNEXT_SSO_AUTHORIZE_URL`.",
      type: 'url',
      required: false,
      defaultValue: 'http://keycloak:8080/realms/seamnex',
      constraint:
        'Absolute URL of the realm, reachable from the instance network, no trailing slash',
      conditional: 'Required when ERPNEXT_SSO_ENABLED is true.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_AUTHORIZE_URL',
      purpose:
        "Authorization endpoint the *browser* is sent to — the one leg of the flow that must be reachable from a workstation, not from the container. Frappe puts this value on the sign-in button's URL as-is (`Social Login Key.authorize_url`), so it has to carry the IdP's published origin.",
      type: 'url',
      required: false,
      defaultValue: 'http://localhost:8082/realms/seamnex/protocol/openid-connect/auth',
      constraint: 'Absolute URL the browser can reach',
      conditional: 'Required when ERPNEXT_SSO_ENABLED is true.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_TOKEN_URL',
      purpose:
        'Token endpoint the site calls server-to-server to exchange the authorization code. Internal origin, because the exchange never involves a browser; it must be the same realm as the authorize URL or Keycloak rejects the code with `invalid_grant`.',
      type: 'url',
      required: false,
      defaultValue: 'http://keycloak:8080/realms/seamnex/protocol/openid-connect/token',
      constraint: 'Absolute URL of the same realm as ERPNEXT_SSO_AUTHORIZE_URL',
      conditional: 'Required when ERPNEXT_SSO_ENABLED is true.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_USERINFO_URL',
      purpose:
        'Userinfo endpoint the site reads after the token exchange. This response, not the ID token, supplies the attributes Frappe maps onto a user: `email` (falling back to `upn` then `unique_name`), `given_name`/`family_name`, and the id named by `ERPNEXT_SSO_USER_ID_PROPERTY`. Frappe does not verify an ID-token signature on this path, so the userinfo call is the whole trust anchor.',
      type: 'url',
      required: false,
      defaultValue: 'http://keycloak:8080/realms/seamnex/protocol/openid-connect/userinfo',
      constraint:
        'Absolute URL of the same realm; must answer `email` for every user who may sign in',
      conditional: 'Required when ERPNEXT_SSO_ENABLED is true.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_SCOPE',
      purpose:
        "Scope sent on the authorization request, space-separated, written into the `Social Login Key`'s `auth_url_data`. `openid` is what makes the provider issue an ID token and what makes `sub` stable for the account mapping; drop it and Keycloak answers the token request but the authorise leg loses OIDC semantics. `profile` and `email` carry the attributes the userinfo mapping reads.",
      type: 'string',
      required: false,
      defaultValue: 'openid profile email',
      constraint: 'Space-separated OAuth scopes, `openid` first',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_USER_ID_PROPERTY',
      purpose:
        "Claim the site stores as the provider's subject for a user (`Social Login Key.user_id_property`). Frappe falls back to `sub` when this is empty; overriding it to something mutable — an email, a username — means a rename inside the IdP creates a second account instead of finding the first. The mapping is written once per user and never reconciled, which is why `sub` is the default.",
      type: 'string',
      required: false,
      defaultValue: 'sub',
      constraint:
        "A claim present in the userinfo response; `sub` unless the provider's subject is unstable",
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_SIGN_UPS',
      purpose:
        'Whether a person who authenticates at the IdP but has no account on this site is created one (`Social Login Key.sign_ups`). `Allow` creates the user from the userinfo response on the first successful sign-in. `Deny` answers a 403 page — *Sorry. Signup from Website is disabled* — which is the setting for a site whose accounts are seeded deliberately. Either way an existing disabled user is refused, never re-enabled.',
      type: 'enum',
      required: false,
      defaultValue: 'Allow',
      constraint: null,
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      options: ['Allow', 'Deny'],
    },
    {
      name: 'ERPNEXT_SSO_DEFAULT_ROLE',
      purpose:
        "Role granted to a user the sign-in flow creates, written to `Portal Settings.default_role`. This is the only role a social login can confer, and Frappe applies it on *creation* only — an existing user's roles are never touched, so a mapping changed after someone's first sign-in reaches nothing. Frappe needs the role to exist already; an unknown role fails the login instead of being ignored. Empty leaves the site's own default, which is what an installation that manages roles by hand wants.",
      type: 'string',
      required: false,
      defaultValue: '',
      constraint: 'Name of a Role that already exists on the site; empty leaves it unset',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SSO_DISABLE_LOCAL_LOGIN',
      purpose:
        'Whether the sign-in page stops offering a password form (`System Settings.disable_user_pass_login`), which is the fallback decision for local password login. `false` — the default — keeps the local form beside the provider button, so an IdP outage does not lock an administrator out of the site they are meant to repair. `true` is the right setting only once the provider path has been proven on the instance, and it does not remove the `bench` break-glass either way.',
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true or false',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ERPNEXT_SESSION_EXPIRY',
      purpose:
        "Session lifetime as `HH:MM:SS`, written to `System Settings.session_expiry` — Frappe's only session-length setting, and the number the platform's residual-session statement (`integration.sessionMaxMinutes`, 480) claims to know. Frappe measures it as idle time and expires a session after it, so declaring it here is what makes the 480-minute claim true rather than assumed. The product default is 240 hours (`240:00:00`), four weeks of idle time on an ERP; eight hours is the working day the entry declares.",
      type: 'string',
      required: false,
      defaultValue: '08:00:00',
      constraint: 'HH:MM:SS, hours:minutes:seconds; must agree with integration.sessionMaxMinutes',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^[0-9]{2,3}:[0-5][0-9]:[0-5][0-9]$',
        patternDescription: 'HH:MM:SS, e.g. 08:00:00',
      },
    },
  ],
  'D06-02': [
    {
      name: 'DOLI_URL_ROOT',
      purpose:
        'Public base URL at which Dolibarr is reached, written into `/var/www/html/conf/conf.php` as `$dolibarr_main_url_root` when the container starts without a configuration file. Dolibarr derives its absolute links, redirects and generated document URLs from it, and the edge must forward `X-Forwarded-Proto: https` so `isHTTPS()` also treats the request as HTTPS for Secure session cookies. With the platform edge terminating TLS this must be the published HTTPS route including the edge port (`https://dolibarr.seamnex.localhost:8443` on the development edge), with no trailing slash, path, query or fragment. Recreate the container (reconfigure) after changing it so `conf.php` is regenerated; a plain restart keeps the existing file.',
      type: 'url',
      required: true,
      defaultValue: 'https://dolibarr.seamnex.localhost:8443',
      constraint:
        'Absolute http(s) URL with a host and optional port, no trailing slash, path, query or fragment',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^/?#\\s]+$',
        patternDescription:
          'an absolute http(s) URL with a host and no trailing slash, path, query or fragment',
      },
    },
    {
      name: 'DOLI_DB_HOST',
      purpose:
        'Host of the MariaDB server Dolibarr connects to, written into `conf.php` as `$dolibarr_main_db_host`. The render set ships that server as the `dolibarr-db` service, so the default is the service name; override it only to point at a database the platform does not manage, in which case the sidecar is bypassed.',
      type: 'string',
      required: true,
      defaultValue: 'dolibarr-db',
      constraint:
        'Hostname or IPv4 address reachable from the application container, without a scheme, port or path',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_][A-Za-z0-9_.-]*$',
        patternDescription: 'a host name or IPv4 address, without a scheme, port or path',
      },
    },
    {
      name: 'DOLI_DB_PORT',
      purpose:
        'TCP port of that MariaDB server, written into `conf.php` as `$dolibarr_main_db_port`. 3306 is what the bundled MariaDB container listens on.',
      type: 'integer',
      required: false,
      defaultValue: '3306',
      constraint: '1–65535',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: { pattern: '^[0-9]{1,5}$', patternDescription: 'a whole TCP port number, 1–65535' },
    },
    {
      name: 'DOLI_DB_NAME',
      purpose:
        'Identifier of the database Dolibarr installs its tables into. On first start the MariaDB sidecar creates this empty schema and the Dolibarr installer writes its tables into it. It is fixed at deployment creation: changing it after `dolibarr-db` is initialised leaves the sidecar with the old schema while the application looks for a new one, so use a new deployment or restore the original value.',
      type: 'string',
      required: true,
      defaultValue: 'dolibarr',
      constraint: 'Letters, digits and underscores only, at most 64 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_]+$',
        patternDescription: 'letters, digits and underscores only',
        maxLength: 64,
      },
    },
    {
      name: 'DOLI_DB_USER',
      purpose:
        'Application database account used by Dolibarr and created with grants on `DOLI_DB_NAME` by the MariaDB sidecar on first database initialisation. A profile may change it before deployment; an instance may not, because the account is created once and changing this value afterwards would leave the application unable to authenticate.',
      type: 'string',
      required: true,
      defaultValue: 'dolibarr',
      constraint: 'Letters, digits and underscores only, at most 32 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
      rule: {
        pattern: '^[A-Za-z0-9_]+$',
        patternDescription: 'letters, digits and underscores only',
        maxLength: 32,
      },
    },
    {
      name: 'DOLI_DB_PASSWORD',
      purpose:
        'Password of the `DOLI_DB_USER` application account, written into `conf.php` and passed to the MariaDB sidecar as `MARIADB_PASSWORD`. The database sidecar sets the account password only when the `dolibarr-db` volume is first initialised; changing this value later does not rotate the MariaDB account, and the application then fails to connect until the original value is restored or the account is altered manually. Stored in the platform secret store and injected at apply time; no default.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '16–128 characters, letters, digits and ._~@%+=:,/- only, with at least one letter and one digit; choose independently of DOLI_DATABASE_ROOT_PASSWORD',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 16,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9._~@%+=:,/-]+$',
        patternDescription:
          '16–128 characters using letters, digits and ._~@%+=:,/- with at least one letter and one digit',
      },
    },
    {
      name: 'DOLI_DATABASE_ROOT_PASSWORD',
      purpose:
        'MariaDB superuser password, read only by the `dolibarr-db` sidecar as `MARIADB_ROOT_PASSWORD`; the Dolibarr application does not use it. The sidecar sets the root password on first initialisation of `dolibarr-db`; changing this value later does not rotate the root account (use the original credential or reset the volume). Required because the database container has no fallback and an unset value leaves it refusing to start.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '16–128 characters, letters, digits and ._~@%+=:,/- only, with at least one letter and one digit; choose independently of DOLI_DB_PASSWORD',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 16,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9._~@%+=:,/-]+$',
        patternDescription:
          '16–128 characters using letters, digits and ._~@%+=:,/- with at least one letter and one digit',
      },
    },
    {
      name: 'DOLI_ADMIN_LOGIN',
      purpose:
        "Login of the first Dolibarr SuperAdmin account created by the image's first-boot installer. Read only during first database installation; later accounts and logins are managed inside Dolibarr. The value is inserted into SQL by the image script, so the allowed character set is deliberately narrow.",
      type: 'string',
      required: true,
      defaultValue: 'admin',
      constraint: '1–50 characters: letters, digits, dot, underscore, hyphen or @',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 50,
        pattern: '^[A-Za-z0-9._@-]+$',
        patternDescription: 'letters, digits, dot, underscore, hyphen or @',
      },
    },
    {
      name: 'DOLI_ADMIN_PASSWORD',
      purpose:
        'Password of that first SuperAdmin, read only by the first-boot installer and stored in the database as an MD5 hash. On an existing instance a restart or reconfigure skips database initialization, so changing this environment value does not rotate the password; change it inside Dolibarr instead. It is the initial break-glass credential, so it is required and never defaulted.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '12–128 characters, letters, digits and ._~@%+=:,/- only, with at least one letter and one digit',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 12,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9._~@%+=:,/-]+$',
        patternDescription:
          '12–128 characters using letters, digits and ._~@%+=:,/- with at least one letter and one digit',
      },
    },
    {
      name: 'DOLI_INSTANCE_UNIQUE_ID',
      purpose:
        "Instance-unique secret written into `conf.php` as `$dolibarr_main_instance_unique_id`, used by Dolibarr as the encryption and session-cookie salt fallback. It is required so no deployment falls back to the public `myinstanceuniquekey` value baked into the image's `docker-run.sh`. Keep it stable across redeploys and backups: changing it makes previously encrypted values and existing session cookies unreadable. Generate a fresh value per instance, for example with `openssl rand -hex 32`.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '24–128 characters: letters, digits, dot, underscore, tilde or hyphen; generated per instance and persisted',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 24,
        maxLength: 128,
        pattern: '^[A-Za-z0-9._~-]+$',
        patternDescription: 'letters, digits, dot, underscore, tilde or hyphen',
      },
    },
    {
      name: 'DOLI_COMPANY_NAME',
      purpose:
        "Company name stored as the instance's organisation by the first-boot installer and printed on generated business documents. Read only during first database installation; rename the company inside Dolibarr afterwards. The default is only the reference deployment value, so an operator should set the real name before deploying.",
      type: 'string',
      required: true,
      defaultValue: 'Example GmbH',
      constraint: '1–128 characters, containing at least one non-whitespace character',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 128,
        pattern: '\\S',
        patternDescription: 'at least one non-whitespace character',
      },
    },
    {
      name: 'DOLI_COMPANY_COUNTRYCODE',
      purpose:
        "ISO 3166-1 alpha-2 country code of the organisation, looked up in Dolibarr's country table during first database installation; an unknown code is logged as `Unable to find country` and leaves the default country unset. The Dolibarr Docker helper also activates the modules that country requires. Use `DE`, not `Germany`.",
      type: 'string',
      required: false,
      defaultValue: 'DE',
      constraint: 'Two uppercase ISO 3166-1 alpha-2 letters (for example DE, FR, GB, US)',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: { pattern: '^[A-Z]{2}$', patternDescription: 'two uppercase letters' },
    },
    {
      name: 'DOLI_ENABLE_MODULES',
      purpose:
        "Comma-separated Dolibarr module names, without the `mod` prefix and with the case the product uses (for example `Product`, not `Produit`). The first-boot installer activates each module once when the database is initialised; `modUser` is always enabled automatically. The default enables the core CRM/ERP modules and `Api`, which turns on the REST API used by the integration inventory. Unknown names log `FAILED` and installation continues; after first boot, enable or disable modules in Dolibarr's setup UI, because changing this value does not re-run module activation on an existing database.",
      type: 'string',
      required: false,
      defaultValue: 'Societe,Facture,Commande,Fournisseur,Product,Stock,Projet,Agenda,Api',
      constraint:
        'Comma-separated module names matching ^[A-Z][A-Za-z0-9_]*$, at most 512 characters, case-sensitive and without the mod prefix',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        maxLength: 512,
        pattern: '^[A-Z][A-Za-z0-9_]*(?:,[A-Z][A-Za-z0-9_]*)*$',
        patternDescription:
          'comma-separated module names each starting with an uppercase letter and containing letters, digits or underscores',
      },
    },
  ],
  'D07-01': [
    {
      name: 'ORANGEHRM_BASE_URL',
      purpose:
        'Application URL stored in `hs_hr_config` as `instance.base_url` by the first-boot installer (`instance.baseUrl` in the installer config). OrangeHRM 5.9.1 uses it for absolute links that leave the request cycle, chiefly password-reset emails: the value must be the OrangeHRM address as shown in the browser before `/auth/login`, including `/web/index.php` on this render set (`https://orangehrm.seamnex.localhost:8443/web/index.php` on the development edge). Without it no password reset email is sent; a running instance can set it with `php bin/console orangehrm:set-base-url <url>`. It is installation-only: a route change on a running instance has to be applied inside the product as well.',
      type: 'url',
      required: true,
      defaultValue: 'https://orangehrm.seamnex.localhost:8443/web/index.php',
      constraint:
        'Absolute http(s) URL without query or fragment, no trailing slash; must match the published route followed by `/web/index.php`',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^?#]+[^/?#]$',
        patternDescription:
          'an absolute http(s) URL with no query, no fragment and no trailing slash',
      },
    },
    {
      name: 'ORANGEHRM_DATABASE_HOST',
      purpose:
        'Host of the MySQL server the installer creates the schema on (`database.hostName`). The render set for this entry ships that server as the `orangehrm-db` service, so the default is the service name; override it only to install against a database the platform does not manage.',
      type: 'string',
      required: false,
      defaultValue: 'orangehrm-db',
      constraint: 'Hostname or IP address reachable from the application container',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_DATABASE_PORT',
      purpose:
        'Port of that server (`database.hostPort`). 3306 is what the installer pre-fills and what its own validator expects; change it only for a database listening elsewhere.',
      type: 'integer',
      required: false,
      defaultValue: '3306',
      constraint: '1–65535',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_DATABASE_NAME',
      purpose:
        'Schema the installer creates and the product then uses (`database.databaseName`). The installer refuses punctuation, refuses a name longer than 64 characters and refuses a schema that already exists — which is why the render set does not pre-create one — so this value must name an empty database rather than an existing one.',
      type: 'string',
      required: true,
      defaultValue: 'orangehrm',
      constraint: 'At most 64 characters, letters and digits only',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
    },
    {
      name: 'ORANGEHRM_DATABASE_USER',
      purpose:
        'Application database account the installer creates when it is not told to reuse the privileged one (`database.orangehrmDatabaseUser`). A profile may change it; an instance may not, because the account and its grants are created once together with the schema.',
      type: 'string',
      required: true,
      defaultValue: 'orangehrm',
      constraint: 'At most 32 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
    },
    {
      name: 'ORANGEHRM_DATABASE_PASSWORD',
      purpose:
        'Password of that application account, written into `lib/confs/Conf.php` by the install. Stored in the platform secret store and injected at apply time; the installer keeps its only other copy in a plaintext YAML file that it deletes on success.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 16 characters',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'ORANGEHRM_DATABASE_ROOT_PASSWORD',
      purpose:
        'Password of the privileged account the installer uses to create the schema and the application user (`database.privilegedDatabasePassword`). The installer has no fallback for it, so an unset value stops the install — and reusing the application password would give the runtime account schema rights it never needs.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 16 characters; independent of ORANGEHRM_DATABASE_PASSWORD',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'ORANGEHRM_ADMIN_USERNAME',
      purpose:
        'Initial administrator login (`admin.adminUserName`), read once by the install. Later accounts and their roles are managed inside the product, not through the environment.',
      type: 'string',
      required: true,
      defaultValue: 'Admin',
      constraint: 'At most 40 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_ADMIN_PASSWORD',
      purpose:
        'Password for that administrator (`admin.adminPassword`), used by the install only. The value shipped in the upstream sample (`Ohrm@1423`) is public, which is why this one is required and never defaulted.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'At least 12 characters',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'ORANGEHRM_ADMIN_EMAIL',
      purpose:
        "Work address on the administrator's employee record (`admin.workEmail`). It is also the mailbox the product's own notifications are sent to, so it must be a monitored address. The shipped default is the address the reference deployment used; replace it with the team's monitored mailbox before a production install.",
      type: 'string',
      required: true,
      defaultValue: 'hr.admin@example.com',
      constraint: 'Valid e-mail address, at most 50 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_ADMIN_FIRST_NAME',
      purpose:
        "First name of the employee record the administrator account is attached to (`admin.adminEmployeeFirstName`). The installer requires it and truncates nothing, so a longer value fails the install rather than being shortened. The default is the platform's own administrator persona, which is what the reference deployment installed.",
      type: 'string',
      required: true,
      defaultValue: 'Platform',
      constraint: 'At most 30 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_ADMIN_LAST_NAME',
      purpose:
        'Last name of that employee record (`admin.adminEmployeeLastName`). Same limit and same install-time-only behaviour as the first name. The default completes the platform administrator persona.',
      type: 'string',
      required: true,
      defaultValue: 'Administrator',
      constraint: 'At most 30 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_ORGANIZATION_NAME',
      purpose:
        "Company name stored as the instance's organisation (`organization.name`), shown in the product and printed on the documents it generates. Written at install; renaming it later is a change inside the product. The default is the name the reference deployment installed: an operator must set the real company name before a production install, because the value is not read again afterwards.",
      type: 'string',
      required: true,
      defaultValue: 'Example GmbH',
      constraint: 'At most 100 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_ORGANIZATION_COUNTRY',
      purpose:
        'Country of the organisation (`organization.country` in the installer config). The installer stores it in `ohrm_organization_gen_info.country`, a two-character column validated against its own country list, so a name such as "Germany" is refused and `DE` is required.',
      type: 'string',
      required: false,
      defaultValue: 'DE',
      constraint: 'ISO 3166-1 alpha-2 country code (DE, FR, GB, US …)',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_DATA_ENCRYPTION',
      purpose:
        "Turn on the product's data encryption at install (`database.enableDataEncryption`). It also makes the installer write the key file into `lib/confs/cryptokeys` and add a write-permission check to its system check, so the mounted configuration volume becomes mandatory and must be in every backup: without the key file the encrypted columns cannot be read back.",
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true or false',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
    },
    {
      name: 'ORANGEHRM_REGISTRATION_CONSENT',
      purpose:
        "Let the install register the instance with OrangeHRM and send it usage data (the installer's `registrationConsent` prompt). Upstream defaults to yes; the platform default is no, so an installation only reports itself when an operator asks for it.",
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true or false',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_INSTALLER_LICENSE_AGREED',
      purpose:
        "Confirm that an operator has read the release archive's licence and accepts it (the installer's `license.agree` step). It defaults to true. the install refuses while it is false, because a licence acceptance is the person installing it — a deployment script that ticks the box records consent nobody gave. Apache still starts, so the product's own installer stays reachable with the reason in the log; set this to true on the instance once the review is done.",
      type: 'boolean',
      required: true,
      defaultValue: 'true',
      constraint: 'true',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
  ],
  'D09-01': [
    {
      name: 'OPENPROJECT_HOST__NAME',
      purpose:
        "Host name OpenProject uses to build absolute URLs and to accept requests (`host_name`). Set it to the published route host — `<slug>.<SEAMNEX_INGRESS_DOMAIN>`. The image's fallback is `localhost`, which produces links and a post-login redirect to a host the browser cannot reach through the edge, so a mismatch is a broken sign-in rather than a cosmetic defect. Change it together with `SERVER_NAME`, or the Caddy vhost and Rails disagree. A **bare host, with no scheme and no port**: `config/environments/production.rb` copies this value verbatim into Rails' `config.hosts`, so `http://<slug>.<domain>:<port>` matches no incoming `Host` header and every request is answered `400 Invalid host_name configuration`. Measured on 2026-11-02 — the value was `http://openproject.localhost:8020` and the product answered that 400 on every path, including `/login`.",
      type: 'string',
      required: true,
      defaultValue: 'openproject.seamnex.localhost',
      constraint: 'Valid hostname (letters, digits, dots, dashes); no scheme, no path',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'SERVER_NAME',
      purpose:
        "Host name Caddy renders into the site address (`docker/prod/Caddyfile.erb`). Requests matching this value are reverse-proxied to Puma; requests with a different `Host` hit Caddy's `:80` static placeholder, so a mismatch shows up as the placeholder instead of the application. Keep it equal to `OPENPROJECT_HOST__NAME` — a bare host, no scheme: the container healthcheck forwards this value as the `Host` header, and a scheme there fails the probe (`curl: (22) 400`) as well as the sign-in.",
      type: 'string',
      required: true,
      defaultValue: 'openproject.seamnex.localhost',
      constraint: 'Valid hostname; must equal OPENPROJECT_HOST__NAME',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'OPENPROJECT_HTTPS',
      purpose:
        "The public scheme OpenProject must assume. TLS ends at the edge, which forwards plain HTTP to the container, so this is not a description of the internal hop: `true` is what makes Rails build `https` URLs when no request is available (mail, exports) and mark session cookies `Secure`. It is the platform default because NFR-4.1 forbids a plain-HTTP route; `false` disables secure cookies and produces `http` links to a port the edge does not serve. The definition also pins `OPENPROJECT_HSTS=false`: the edge owns the HSTS header and the http→https redirect, and Rails must not redirect the internal plain-HTTP calls the relay's admin API client makes on the instance network (the login driver does send `X-Forwarded-Proto`). An instance deployed before this default changed may hold a stored `false` override; a catalog reload does not rewrite it, so update it through `PUT /instances/<id>/env`.",
      type: 'boolean',
      required: false,
      defaultValue: 'true',
      constraint: 'true | false',
      conditional:
        'must be true while SEAMNEX_PRODUCT_URL_SCHEME is https; false would disable secure cookies and is not a supported production value',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'OPENPROJECT_HSTS',
      purpose:
        "Whether Rails emits its own `Strict-Transport-Security` header and redirects plain HTTP to HTTPS. It is `false` because the edge owns both: Rails must not redirect the relay's admin API calls on the instance network, which do not send `X-Forwarded-Proto` (the login driver does, and Rails exempts `/health_checks` either way). The D09-01 router already sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`, so this removes a duplicate, not the protection.",
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true | false',
      conditional:
        'false while the edge terminates TLS and emits HSTS; true only when OpenProject itself is the TLS endpoint',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'PGVERSION',
      purpose:
        'PostgreSQL major version the bundled supervisord starts. The 18.0.2 image carries both PostgreSQL 17 and 18 (each with pgvector), and supervisord compares this value with `$PGDATA/PG_VERSION`, exiting with code 2 when they disagree (`Configured PostgreSQL 18 cannot use PostgreSQL 17 data`). It defaults to `17` so an existing `pgdata` volume, created by an earlier release whose image defaulted to PostgreSQL 17, keeps starting after the image bump. Set `18` only for a fresh instance or after migrating the cluster with the upstream PostgreSQL 18 guide (back up first, keep the old volume until verified); never point the PostgreSQL 17 binaries at PostgreSQL 18 data.',
      type: 'enum',
      required: false,
      defaultValue: '18',
      constraint: null,
      conditional:
        '17 while the pgdata volume holds a PostgreSQL 17 cluster; 18 only after the PostgreSQL 18 migration and verification',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      options: ['17', '18'],
    },
    {
      name: 'OPENPROJECT_SEED__ADMIN__USER__PASSWORD__RESET',
      purpose:
        "Whether the administrator the first-boot seeder creates must change its password on first sign-in (`seed.admin.user.password_reset`, default `true`). The name must carry the doubled underscores: OpenProject maps nested keys by doubling the separator, and the earlier `OPENPROJECT_SEED_ADMIN_USER_PASSWORD_RESET` spelling was not recognised, so the seeder kept `true` and the relay's provisioning token could not be minted through the account (ADR-BE-22 §Credentials). The password is **not** rotated: it stays the value the deploy generated and stored as `OPENPROJECT_SEED__ADMIN__USER__PASSWORD`, so a person can still sign in as the product's administrator. Read once, at first boot: the flag lives on the created account, so changing this value later neither clears nor sets it — an instance seeded with `true` keeps owing the change until it is recreated.",
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true | false',
      conditional:
        'false while the platform derives the provisioning token; true when a person owns the administrator account from the start (the relay then needs an operator-supplied token)',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'SECRET_KEY_BASE',
      purpose:
        'Key Rails derives session and CSRF material from. The image ships `OVERWRITE_ME`, which boots but signs every session with a value published in the Dockerfile — inheriting it would make session cookies forgeable. Stored in the platform secret store and injected as an `environment` entry at apply time, so it never enters the render set. Rotating it signs every existing user out.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        "At least 64 hexadecimal characters (the image's own setup uses `openssl rand -hex 64`); must not be `OVERWRITE_ME`",
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'OPENPROJECT_SEED__ADMIN__USER__PASSWORD',
      purpose:
        "Password of the `admin` account the first-boot seeder creates. The seeder reads it as `Setting.seed_admin_user_password`, which this variable maps to; with no value the documented default `admin` applies. Do not read the log line `On first installation, the default admin credentials are login: admin, password: admin` as evidence either way: the all-in-one image prints it unconditionally after the database setup (`docker/prod/supervisord`), so it appears with a supplied password too. Verified on the 2026-11-01 deployment: the seeded account existed, was active, accepted the supplied value (`User#check_password?` → true) and carried `force_password_change` (the seeder's `seed_admin_user_password_reset` default), so the value is read **once**, on the first boot — the seeder only runs while no administrator exists, and changing the value later neither rotates nor resets the account. Stored in the platform secret store.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        "At least 10 characters with upper case, lower case, a digit and a special character (the product's own policy for this account); must not be `admin`",
      conditional: 'first boot only — ignored by later reconfigures',
      secret: true,
      overrideCeiling: 'none',
    },
  ],
  'D11-02': [
    {
      name: 'REDASH_HOST',
      purpose:
        "Public base URL at which Redash is reached, with no trailing slash. Redash uses it to build absolute links in invitations, password resets, scheduled-query and alert notifications; behind an edge that forwards only a short host name or an internal address, leaving this at the image default produces links the browser cannot reach. Set it to the published route including the edge port (`https://redash.seamnex.localhost:8443` on the development edge). The platform derives it from the instance's own route at deploy time, so an instance under another slug or domain gets its own value without an override.",
      type: 'url',
      required: true,
      defaultValue: 'https://redash.seamnex.localhost:8443',
      constraint:
        'Absolute http(s) URL with a host and optional port, no trailing slash, path, query or fragment',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^https?://[^/?#\\s]+$',
        patternDescription:
          'an absolute http(s) URL with a host and no trailing slash, path, query or fragment',
      },
    },
    {
      name: 'REDASH_COOKIE_SECRET',
      purpose:
        "Flask secret key used to sign Redash session and remember-me cookies. Redash refuses to start when it is unset (`You must set the REDASH_COOKIE_SECRET environment variable`), and a shared or guessed value lets one deployment forge another's sessions. Store it in the platform secret store; rotating it signs every existing user out. Generate it with `openssl rand -hex 32`.",
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '32–128 characters from letters, digits and . _ ~ + / = -; must contain at least one letter',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 32,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])[A-Za-z0-9._~+/=-]+$',
        patternDescription:
          '32–128 characters from letters, digits and . _ ~ + / = -, with at least one letter',
      },
    },
    {
      name: 'REDASH_SECRET_KEY',
      purpose:
        'Key Redash uses to encrypt stored data-source credentials and notification-destination secrets (it falls back to `REDASH_COOKIE_SECRET` when unset). Declaring it separately keeps session signing and credential encryption independent. It must stay stable across redeploys and backups: changing it leaves previously encrypted credentials unreadable until they are re-encrypted or re-entered. Generate it independently of `REDASH_COOKIE_SECRET`, for example with `openssl rand -hex 32`.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '32–128 characters from letters, digits and . _ ~ + / = -; must contain at least one letter and differ from REDASH_COOKIE_SECRET',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 32,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])[A-Za-z0-9._~+/=-]+$',
        patternDescription:
          '32–128 characters from letters, digits and . _ ~ + / = -, with at least one letter',
      },
    },
    {
      name: 'REDASH_DB_HOST',
      purpose:
        "Host of the PostgreSQL server holding Redash's metadata, saved queries and query results. The render set ships that server as the `redash-db` service, so the default is the service name; override it only to point at a database the platform does not manage, in which case the sidecar is bypassed.",
      type: 'string',
      required: true,
      defaultValue: 'redash-db',
      constraint:
        'Hostname or IPv4 address reachable from the application containers, without a scheme, port or path',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_][A-Za-z0-9_.-]*$',
        patternDescription: 'a host name or IPv4 address, without a scheme, port or path',
      },
    },
    {
      name: 'REDASH_DB_PORT',
      purpose:
        'TCP port of that PostgreSQL server. `5432` is what the bundled `postgres:17.12-alpine` container listens on.',
      type: 'integer',
      required: false,
      defaultValue: '5432',
      constraint: '1–65535',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: { pattern: '^[0-9]{1,5}$', patternDescription: 'a whole TCP port number, 1–65535' },
    },
    {
      name: 'REDASH_DB_NAME',
      purpose:
        'Name of the PostgreSQL database Redash creates its schema in. The sidecar creates it on first boot from `POSTGRES_DB`, which the render set derives from this same value, so the two cannot drift. Fixed at deployment creation: changing it after the database volume is initialised leaves the sidecar with the old database while the application looks for a new one.',
      type: 'string',
      required: true,
      defaultValue: 'redash',
      constraint: 'Letters, digits and underscores only, at most 63 characters',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_]+$',
        patternDescription: 'letters, digits and underscores only',
        maxLength: 63,
      },
    },
    {
      name: 'REDASH_DB_USER',
      purpose:
        'PostgreSQL account Redash connects as and that the sidecar creates as its superuser. This first-boot step runs only while the `redash-db` volume is empty; changing the value afterwards leaves the application unable to authenticate. Postgres caps role names at 63 characters.',
      type: 'string',
      required: true,
      defaultValue: 'redash',
      constraint: 'Letters, digits and underscores only, at most 63 characters',
      conditional: 'first boot only — ignored by later reconfigures',
      secret: false,
      overrideCeiling: 'profile_only',
      rule: {
        pattern: '^[A-Za-z0-9_]+$',
        patternDescription: 'letters, digits and underscores only',
        maxLength: 63,
      },
    },
    {
      name: 'REDASH_DB_PASSWORD',
      purpose:
        'Password of that PostgreSQL account, passed to the sidecar as `POSTGRES_PASSWORD` and embedded in `REDASH_DATABASE_URL`. Because the URL is assembled in the Compose file without percent-encoding, the allowed alphabet is restricted to URL-safe characters. The database sidecar sets the password only when the `redash-db` volume is first initialised; changing this value later does not rotate the PostgreSQL account. Stored in the platform secret store; no default.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint:
        '16–128 characters, letters, digits and . _ ~ - only, with at least one letter and one digit; must not be `redash` or `postgres`',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
      rule: {
        minLength: 16,
        maxLength: 128,
        pattern: '^(?=.*[A-Za-z])(?=.*[0-9])[A-Za-z0-9._~-]+$',
        patternDescription:
          '16–128 characters using letters, digits and . _ ~ -, with at least one letter and one digit',
        disallow: ['redash', 'postgres'],
      },
    },
    {
      name: 'REDASH_REDIS_HOST',
      purpose:
        'Host of the Redis server Redash uses for its RQ job queues, cache and rate-limit counters. The render set ships that server as the `redash-redis` service, so the default is the service name.',
      type: 'string',
      required: true,
      defaultValue: 'redash-redis',
      constraint:
        'Hostname or IPv4 address reachable from the application containers, without a scheme, port or path',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: {
        pattern: '^[A-Za-z0-9_][A-Za-z0-9_.-]*$',
        patternDescription: 'a host name or IPv4 address, without a scheme, port or path',
      },
    },
    {
      name: 'REDASH_REDIS_PORT',
      purpose:
        'TCP port of that Redis server. `6379` is what the bundled `redis:7.4.12-alpine` container listens on.',
      type: 'integer',
      required: false,
      defaultValue: '6379',
      constraint: '1–65535',
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
      rule: { pattern: '^[0-9]{1,5}$', patternDescription: 'a whole TCP port number, 1–65535' },
    },
    {
      name: 'REDASH_LOG_LEVEL',
      purpose:
        'Python logging level for the server, scheduler and worker processes. `INFO` is the upstream default and is enough to see startup migrations, query failures and mail errors without logging request bodies.',
      type: 'enum',
      required: false,
      defaultValue: 'INFO',
      constraint: null,
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      options: ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'],
    },
    {
      name: 'REDASH_WEB_WORKERS',
      purpose:
        "Number of gunicorn worker processes the `redash` web service starts. Four is the upstream production template default; raise it only on a larger CPU shape, because each worker has its own Python memory footprint inside the instance's memory limit.",
      type: 'integer',
      required: false,
      defaultValue: '4',
      constraint: '1–16',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: { pattern: '^([1-9]|1[0-6])$', patternDescription: 'a whole number between 1 and 16' },
    },
    {
      name: 'REDASH_GUNICORN_TIMEOUT',
      purpose:
        'Seconds a gunicorn worker may take on one HTTP request before it is killed. The upstream production template sets 60. Query execution itself is queued to the worker roles, so this mostly bounds slow API and dashboard-render requests; raise it for slow identity providers or very large dashboards.',
      type: 'integer',
      required: false,
      defaultValue: '60',
      constraint: '30–900',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern: '^([3-9][0-9]|[1-8][0-9]{2}|900)$',
        patternDescription: 'a whole number between 30 and 900',
      },
    },
    {
      name: 'REDASH_ENFORCE_HTTPS',
      purpose:
        "Whether Redash redirects plain-HTTP requests to HTTPS and marks its cookies `Secure`. It must remain `false` behind the platform edge: TLS ends at the edge and the internal hop is plain HTTP, and Redash's Flask ProxyFix wrapper trusts `X-Forwarded-For` and `Host` but not `X-Forwarded-Proto`, so enabling this would consider every edge-forwarded request insecure and redirect it to an HTTPS address the product container does not serve.",
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true | false',
      conditional:
        'must remain false while the platform edge terminates TLS; true only when Redash itself is the TLS endpoint',
      secret: false,
      overrideCeiling: 'none',
    },
    {
      name: 'REDASH_MAIL_SERVER',
      purpose:
        'Hostname or IP address of the SMTP relay Redash uses for invitations, password resets and alert e-mail. The default `localhost` points at no relay inside the container, so those messages are not delivered until this is set to a reachable server; dashboards, queries and API access do not depend on mail. The platform neither provides nor tests a relay.',
      type: 'string',
      required: false,
      defaultValue: 'localhost',
      constraint:
        'Hostname or IPv4 address of at most 253 characters; default `localhost` disables delivery',
      conditional:
        'Set to a reachable SMTP relay to enable invitations, password resets and alert e-mail; leave at localhost to disable delivery.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        minLength: 1,
        maxLength: 253,
        pattern: '^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$',
        patternDescription: 'a hostname or IPv4 address made of letters, digits, dots and hyphens',
      },
    },
    {
      name: 'REDASH_MAIL_PORT',
      purpose:
        'TCP port of the SMTP relay. The default `25` is the traditional relay port; use 587 with STARTTLS or 465 with implicit TLS when the relay requires them.',
      type: 'integer',
      required: false,
      defaultValue: '25',
      constraint: '1–65535',
      conditional: 'Consulted only when REDASH_MAIL_SERVER names a reachable relay.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        pattern:
          '^(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$',
        patternDescription: 'an integer between 1 and 65535',
      },
    },
    {
      name: 'REDASH_MAIL_USE_TLS',
      purpose:
        'Whether the SMTP connection upgrades with STARTTLS. Leave `false` for a relay on port 25 that does not offer it, and use `true` for a submission relay on port 587. Mutually exclusive with `REDASH_MAIL_USE_SSL`.',
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true | false',
      conditional:
        'Consulted only when REDASH_MAIL_SERVER names a reachable relay; not set together with REDASH_MAIL_USE_SSL.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'REDASH_MAIL_USE_SSL',
      purpose:
        'Whether the SMTP connection uses implicit TLS from the start, as on port 465. Mutually exclusive with `REDASH_MAIL_USE_TLS`.',
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: 'true | false',
      conditional:
        'Consulted only when REDASH_MAIL_SERVER names a reachable relay; not set together with REDASH_MAIL_USE_TLS.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'REDASH_MAIL_USERNAME',
      purpose:
        'SMTP authentication username when the relay requires authentication. Leave unset for an unauthenticated internal relay.',
      type: 'string',
      required: false,
      defaultValue: null,
      constraint: 'At most 255 characters; optional',
      conditional: 'Consulted only when the relay requires authentication.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: { maxLength: 255 },
    },
    {
      name: 'REDASH_MAIL_PASSWORD',
      purpose:
        'SMTP authentication password when the relay requires authentication. Stored in the platform secret store and injected at apply time; leave unset for an unauthenticated relay.',
      type: 'secret',
      required: false,
      defaultValue: null,
      constraint: 'At most 512 characters; optional',
      conditional:
        'Consulted only when the relay requires authentication and REDASH_MAIL_USERNAME is set.',
      secret: true,
      overrideCeiling: 'none',
      rule: { maxLength: 512 },
    },
    {
      name: 'REDASH_MAIL_DEFAULT_SENDER',
      purpose:
        'From address on invitations, password resets and alert notifications. The default `redash@example.com` is a placeholder for deployments without mail delivery; set it to a sender the relay accepts. Redash treats a configured sender as the marker that outgoing mail is enabled, so placeholder settings only surface as mail errors when a message is actually sent.',
      type: 'string',
      required: false,
      defaultValue: 'redash@example.com',
      constraint: 'Valid e-mail address of at most 255 characters',
      conditional:
        'Used only when a message is sent; set it to a sender the configured relay accepts.',
      secret: false,
      overrideCeiling: 'profile_and_instance',
      rule: {
        maxLength: 255,
        pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$',
        patternDescription: 'an e-mail address such as redash@example.com',
      },
    },
  ],
};

export function envSchemaFor(entry: CatalogEntry): EnvSchemaVar[] {
  return [...BASE_VARS, ...(PRODUCT_VARS[entry.key] ?? [])];
}

export const ENV_PROFILES: EnvProfile[] = [
  {
    key: 'production',
    name: 'Production',
    target: 'production',
    updatedBy: 'Platform Administrator',
    updatedAt: daysAgo(12),
    values: [
      { varName: 'SMTP_HOST', value: 'smtp.seamnex.local', secretRef: null },
      { varName: 'SMTP_PORT', value: '587', secretRef: null },
      { varName: 'SMTP_USERNAME', value: 'platform-mailer', secretRef: null },
      // `SMTP_PASSWORD` is capped at `none`, so a profile value for it is now refused rather than
      // silently applied (AC-51); the relay credential comes from the secret store, keyed by the
      // variable name, and never through `env_profile_value`.
      { varName: 'TZ', value: 'Europe/Berlin', secretRef: null },
      { varName: 'CLIENT_MAX_BODY_SIZE', value: '128', secretRef: null },
    ],
  },
  {
    key: 'staging',
    name: 'Staging',
    target: 'staging',
    updatedBy: 'ERP Administrator',
    updatedAt: at(-90),
    values: [
      { varName: 'SMTP_HOST', value: 'smtp.staging.seamnex.local', secretRef: null },
      { varName: 'SMTP_PORT', value: '2525', secretRef: null },
      { varName: 'TZ', value: 'UTC', secretRef: null },
    ],
  },
];
