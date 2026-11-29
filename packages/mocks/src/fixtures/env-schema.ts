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

/** D05-01 and D06-01 are two domain entries over one ERPNext deployment, so they share a schema. */
const ERP_VARS: EnvSchemaVar[] = [
  {
    name: 'SITE_NAME',
    purpose: 'Company name shown in ERPNext documents and e-mails.',
    type: 'string',
    required: true,
    defaultValue: null,
    constraint: '1–60 characters',
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_and_instance',
  },
  {
    name: 'WORKER_CONCURRENCY',
    purpose: 'Background worker processes for report and e-mail queues.',
    type: 'integer',
    required: false,
    defaultValue: '2',
    constraint: '1–4',
    conditional: null,
    secret: false,
    overrideCeiling: 'profile_only',
  },
];

const PRODUCT_VARS: Record<string, EnvSchemaVar[]> = {
  'D01-01': [
    {
      // The image reads `ESPOCRM_LANGUAGE` (install-time `config:set language`); there is no
      // `ESPO_DEFAULT_LANGUAGE` variable, so a value set under that name reached nothing.
      name: 'ESPOCRM_LANGUAGE',
      purpose: 'Default interface language for new users, written at install.',
      type: 'enum',
      required: false,
      defaultValue: 'en_US',
      constraint: null,
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
      options: ['en_US', 'de_DE'],
    },
    {
      /*
       * The real D01-01 ships six `ESPOCRM_CONFIG_OIDC_*` booleans at `profile_and_instance`; this is
       * the demo's stand-in for that block. It matters that one boolean is overridable: without it the
       * fixtures offer no boolean the Environment drawer can edit, and the checkbox that replaced a
       * free-text field would have no coverage in the demo at all.
       */
      name: 'ESPOCRM_CONFIG_OIDC_SYNC_TEAMS',
      purpose: 'Mirror identity-provider teams onto EspoCRM teams at each sign-in.',
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: null,
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
  ],
  'D02-01': [
    {
      name: 'MAUTIC_SITE_URL',
      purpose: 'Canonical public URL used in tracking links and e-mails.',
      type: 'url',
      required: true,
      defaultValue: null,
      constraint: 'https URL on the published route',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'MAUTIC_MAILER_DSN',
      purpose: 'Mailer transport with its credentials; resolved from the secret store.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'Symfony mailer DSN',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
  ],
  'D05-01': ERP_VARS,
  'D06-01': ERP_VARS,
  'D07-01': [
    {
      name: 'SITE_NAME',
      purpose: 'Public base URL OrangeHRM uses for links and redirects.',
      type: 'url',
      required: true,
      defaultValue: null,
      constraint: 'https URL on the published route',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'ORANGEHRM_LDAP_ENABLED',
      purpose: 'Keep directory sync enabled for the forward-auth identity header.',
      type: 'boolean',
      required: false,
      defaultValue: 'false',
      constraint: null,
      conditional: null,
      secret: false,
      overrideCeiling: 'none',
    },
  ],
  'D09-01': [
    {
      name: 'OPENPROJECT_HOST__NAME',
      purpose: 'Public host Rails accepts requests for; copied into the Apache vhost too.',
      type: 'string',
      required: true,
      defaultValue: null,
      constraint: 'hostname without a scheme',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_and_instance',
    },
    {
      name: 'OPENPROJECT_HTTPS',
      purpose: 'Tell Rails and the asset pipeline that the public scheme is HTTPS.',
      type: 'boolean',
      required: false,
      defaultValue: 'true',
      constraint: null,
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
    },
    {
      name: 'DATABASE_URL',
      purpose: 'Connection string for the instance database, including its password.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'postgres:// URL',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'WORKER_CONCURRENCY',
      purpose: 'Delayed-job workers for exports and notification fan-out.',
      type: 'integer',
      required: false,
      defaultValue: '2',
      constraint: '1–4',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
    },
  ],
  'D11-01': [
    {
      name: 'MB_SITE_URL',
      purpose: 'Public base URL used in dashboard subscriptions.',
      type: 'url',
      required: true,
      defaultValue: null,
      constraint: 'https URL on the published route',
      conditional: null,
      secret: false,
      overrideCeiling: 'profile_only',
    },
    {
      name: 'MB_DB_CONNECTION_URI',
      purpose: 'Application-database connection string, including its password.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: 'postgres:// URL',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
    {
      name: 'MB_ENCRYPTION_SECRET_KEY',
      purpose: 'Key that encrypts stored database credentials for connected data sources.',
      type: 'secret',
      required: true,
      defaultValue: null,
      constraint: '32-byte base64 value',
      conditional: null,
      secret: true,
      overrideCeiling: 'none',
    },
  ],
};

/**
 * OpenProject and Metabase name their own database connection string, so the generic
 * `DB_PASSWORD` would be a second credential for the same database.
 */
const OWNS_DATABASE_URL = new Set(['D09-01', 'D11-01']);

export function envSchemaFor(entry: CatalogEntry): EnvSchemaVar[] {
  const base = OWNS_DATABASE_URL.has(entry.key)
    ? BASE_VARS.filter((variable) => variable.name !== 'DB_PASSWORD')
    : BASE_VARS;
  return [...base, ...(PRODUCT_VARS[entry.key] ?? [])];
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
