import { z } from 'zod';
import {
  CREDENTIAL_GRANULARITIES,
  DOMAIN_CLUSTERS,
  ENV_TYPES,
  GUARANTEE_CLASSES,
  OPERATION_MODES,
  PRODUCT_HTTP_METHODS,
  OVERRIDE_CEILINGS,
  PACKAGING_KINDS,
  SERVICE_ROLES,
} from '../enums';
import { EntryKeySchema, FieldErrorSchema, IdSchema, TimestampSchema } from './common';
import { EnvVarRuleSchema, ruleIssues } from '../env-rules';

/** The value types a declared write field may have. */
export const WRITE_FIELD_TYPES = ['string', 'number', 'boolean'] as const;
export type WriteFieldType = (typeof WRITE_FIELD_TYPES)[number];

/**
 * One field a bounded write may send.
 *
 * This is a declaration, not enforcement by the product: the broker validates the outgoing body
 * against it (ADR-BE-45 guard 2), which is what turns an account-wide token into one request shape.
 * `maxLength` and `pattern` exist because OpenProject and Mautic both reject on them, and a refusal
 * at the product costs an operator a run to discover.
 */
export const WriteFieldSchema = z.object({
  name: z.string().min(1),
  type: z.enum(WRITE_FIELD_TYPES),
  required: z.boolean().default(false),
  maxLength: z.number().int().positive().optional(),
  pattern: z.string().min(1).optional(),
});

/**
 * The lookup that makes a create idempotent (ADR-BE-45 guard 3).
 *
 * `foundPath` is a dot path into the product's lookup answer (`elements.0.id`); the broker probes
 * before posting, so an n8n retry returns the record the first attempt created instead of a
 * duplicate. `{field}` in `lookupQuery` is the only substitution allowed, and it names a declared
 * field — a template that references anything else is refused at load.
 */
export const NaturalKeySchema = z.object({
  lookupPath: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('/'), 'lookupPath must start with "/"'),
  lookupQuery: z.string().optional(),
  foundPath: z.string().min(1),
  field: z.string().min(1),
});

/** What a bounded write is allowed to send, and how much of it per hour. */
export const OperationWriteSchema = z.object({
  fields: z.array(WriteFieldSchema).min(1),
  naturalKey: NaturalKeySchema,
  /*
   * One write per second is the ceiling (ADR-BE-45 §3), the same number the grant table's CHECK
   * enforces. A descriptor above it would fail only when somebody took a grant, so it is refused
   * here, where the catalogue author can still see it.
   */
  maxPerHour: z.number().int().positive().max(3_600).default(60),
});

/**
 * A `{field}` placeholder in `naturalKey.lookupQuery`.
 *
 * The pattern requires an identifier after the brace, deliberately: a lookup query for OpenProject
 * is JSON (`filters=[{"identifier":…}]`), so a naive `/\{([^}]*)\}/` captured `"identifier":{"…`
 * instead of the token and refused the ADR's own example. Only an identifier-shaped token is a
 * substitution; every other brace belongs to the product's query syntax and is sent as written.
 */
export const WRITE_TOKEN_PATTERN = /\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;

/** The token names a template references, in order. Shared by the loader and the broker. */
export function writeTokenNames(template: string): string[] {
  return [...template.matchAll(WRITE_TOKEN_PATTERN)].map((match) => match[1] ?? '');
}

/**
 * A discovered operation, plus the address it is called at.
 *
 * `path` is absolute from the **product origin**, never from `integration.apiBaseUrl`: the document's
 * base already carries a prefix (`/api/v1`, `/web/index.php/api/v2`), and joining the two produced
 * `/api/v1/api/v1/Contact`. Both fields are optional because an inventory may describe an operation
 * before anyone has measured its endpoint — the compiler and the broker both refuse an operation
 * without them, so "discovered but not callable" is a stated state rather than a guessed URL.
 *
 * `write` is present only on an operation the platform may *bound*: a create (`POST`, static path)
 * whose body and natural key are declared (ADR-BE-45). A `scoped` product does not need one — its
 * own credential is the bound.
 */
export const OperationBaseSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  mode: z.enum(OPERATION_MODES),
  description: z.string().min(1),
  path: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('/'), 'path must start with "/"')
    .optional(),
  method: z.enum(PRODUCT_HTTP_METHODS).optional(),
  write: OperationWriteSchema.optional(),
});

/**
 * The rules a write descriptor has to satisfy before anything is built on it.
 *
 * They are checked at catalogue load, where a human is still editing the file, rather than at the
 * first refused run. The v1 envelope is deliberate: creates only, so `method` must be `POST` and the
 * path may not carry a `{id}` template (ADR-BE-45 §2).
 */
export const OperationSchema = OperationBaseSchema.superRefine((operation, ctx) => {
  const declared = operation.write;
  if (declared === undefined) return;
  const at = ['write'] as const;

  if (operation.mode !== 'write') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...at],
      message: 'Only a write operation may declare a write descriptor.',
    });
  }
  if (operation.method !== 'POST') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['method'],
      message: 'A bounded write is a create: method must be "POST" (ADR-BE-45 §2).',
    });
  }
  if (operation.path === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['path'],
      message: 'A bounded write needs the collection endpoint it posts to.',
    });
  } else if (operation.path.includes('{')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['path'],
      message: 'v1 has no path templating: a bounded write posts to a static path, never /…/{id}.',
    });
  }

  const seen = new Set<string>();
  declared.fields.forEach((field, index) => {
    if (seen.has(field.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...at, 'fields', index, 'name'],
        message: `Duplicate field "${field.name}".`,
      });
    }
    seen.add(field.name);
    if (field.type !== 'string' && (field.maxLength !== undefined || field.pattern !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...at, 'fields', index],
        message: 'maxLength and pattern apply to a string field only.',
      });
    }
  });

  const key = declared.naturalKey;
  if (!seen.has(key.field)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...at, 'naturalKey', 'field'],
      message: `The natural key names "${key.field}", which is not a declared field.`,
    });
  } else if (declared.fields.find((field) => field.name === key.field)?.required !== true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [...at, 'naturalKey', 'field'],
      message:
        'The natural key must be a required field, or a missing value would defeat the lookup.',
    });
  }

  for (const token of writeTokenNames(key.lookupQuery ?? '')) {
    const referenced = declared.fields.find((field) => field.name === token);
    if (referenced === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...at, 'naturalKey', 'lookupQuery'],
        message: `"{${token}}" is not a declared field; the lookup may only substitute declared values.`,
      });
    } else if (referenced.required !== true) {
      /*
       * A token on an optional field makes the probe conditional: a record without that value would
       * silently skip the lookup and create a duplicate. The lookup is the platform's only
       * idempotency guarantee, so every part of it must be present on every write.
       */
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...at, 'naturalKey', 'lookupQuery'],
        message: `"{${token}}" must name a required field, or the lookup could silently skip.`,
      });
    }
  }
});

export const EventModeSchema = z.object({
  mode: z.enum(['webhook', 'schedule', 'poll', 'none']),
  label: z.string().min(1),
  minimumIntervalMinutes: z.number().int().positive().optional(),
});

/**
 * FR-2.4: where the platform pushes a subject's product role when the product has no identity client
 * that reads the directory itself.
 *
 * It is declared by the entry at onboarding rather than guessed: the platform never invents an admin
 * API path, and an entry that does not declare one is never pushed to — its entitlements stay
 * `pending` with the reason recorded instead of pretending `applied`.
 */
export const RolePushSchema = z.object({
  /** Absolute path below the instance origin, e.g. `/api/users/roles`. */
  path: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('/'), 'path must start with "/"'),
  /**
   * Only POST is accepted because the push runs from a `busybox` helper container, whose `wget`
   * cannot issue arbitrary methods. A `method` field that silently fell back to POST would be a
   * configuration lie.
   */
  method: z.literal('POST').default('POST'),
  /** Field name the product expects the role in; defaults to the common `role`. */
  roleField: z.string().min(1).default('role'),
  /** `secret` name in the instance scope holding the product admin API token. */
  secretName: z.string().min(1),
});

/** FR-1.1 integration attributes, verified at onboarding (FR-2.14). */
export const IntegrationMetadataSchema = z.object({
  apiBaseUrl: z.string().min(1),
  authMethod: z.string().min(1),
  guaranteeClassVerified: z.enum(GUARANTEE_CLASSES),
  operationInventory: z.array(OperationSchema),
  eventModes: z.array(EventModeSchema),
  credentialGranularity: z.enum(CREDENTIAL_GRANULARITIES),
  sessionMaxMinutes: z.number().int().positive(),
  sloSupported: z.boolean(),
  /**
   * FR-2.4: the role a product grants when someone is given plain access to it.
   *
   * It is declared rather than hard-coded `member` so a product whose baseline role is `User` or
   * `Viewer` can say so; the direct-grant path and the requestable-product list both read it.
   */
  defaultProductRole: z.string().min(1).optional(),
  /** Optional: only an entry whose product exposes a role-assignment API declares one. */
  rolePush: RolePushSchema.optional(),
  verifiedBy: z.string().min(1),
  verifiedAt: TimestampSchema,
  nextReviewAt: TimestampSchema,
  stale: z.boolean(),
});

export const ResourceShapeSchema = z.object({
  cpu: z.number().positive(),
  memoryMb: z.number().int().positive(),
  diskMb: z.number().int().positive(),
});

export const VolumeSpecSchema = z.object({
  name: z.string().min(1),
  mountPath: z.string().min(1),
  quotaMb: z.number().int().positive(),
});

/**
 * Upstream release and advisory state (FR-2.12). `latestVersion` equal to
 * `currentVersion` means nothing is pending; `advisory` names an open security advisory.
 */
export const UpstreamStatusSchema = z.object({
  currentVersion: z.string().min(1),
  latestVersion: z.string().min(1),
  advisory: z.string().nullable(),
  releaseUrl: z.string().min(1),
  checkedAt: TimestampSchema,
});

export const CatalogEntrySchema = z.object({
  key: EntryKeySchema,
  domain: z.string().min(1),
  cluster: z.enum(DOMAIN_CLUSTERS),
  product: z.string().min(1),
  description: z.string().min(1),
  repoUrl: z.string().min(1),
  licenseId: z.string().min(1),
  licenseNote: z.string().optional(),
  stack: z.string().min(1),
  /** FR-1.5: every image reference is pinned; neither field may be a floating tag. */
  imageRef: z.string().min(1),
  imageDigest: z.string().min(1),
  upstream: UpstreamStatusSchema,
  guaranteeClass: z.enum(GUARANTEE_CLASSES),
  authMethod: z.string().min(1),
  packaging: z.enum(PACKAGING_KINDS),
  packagingSource: z.string().min(1),
  primaryInstanceId: IdSchema.nullable(),
  sharedWith: z.array(EntryKeySchema),
  httpPort: z.number().int().positive(),
  resources: ResourceShapeSchema,
  dependencies: z.array(z.enum(SERVICE_ROLES)),
  volumes: z.array(VolumeSpecSchema),
  integration: IntegrationMetadataSchema,
  /**
   * The domain owner (FR-4.11). `email` is optional because a catalogue document predating the
   * break-glass notice fix has none; when it is present the notice is addressed to it, and when it is
   * absent delivery falls back to the configured alert channels with the owner still named.
   */
  owner: z.object({
    name: z.string().min(1),
    team: z.string().min(1),
    email: z.string().min(3).optional(),
  }),
  notes: z.string().min(1),
  deviation: z.string().optional(),
  verifiedAt: TimestampSchema,
});

export const EnvSchemaVarSchema = z.object({
  name: z.string().min(1),
  purpose: z.string().min(1),
  type: z.enum(ENV_TYPES),
  required: z.boolean(),
  defaultValue: z.string().nullable(),
  constraint: z.string().nullable(),
  conditional: z.string().nullable(),
  secret: z.boolean(),
  overrideCeiling: z.enum(OVERRIDE_CEILINGS),
  options: z.array(z.string()).optional(),
  /**
   * The enforceable half of `constraint`. Optional, so a declaration written before rules existed
   * still loads; when present it is enforced by `checkEnvValue` wherever a value resolves.
   */
  rule: EnvVarRuleSchema.optional(),
  /**
   * Repository revision that declared this variable, `null` for rows written before the schema was
   * projected from `catalog/env/`. Served so the entry screen can say *where* a declaration came
   * from instead of only *what* it says.
   */
  revision: z.string().nullable().optional(),
});

/** The only repository format this build accepts; a future v2 can be read side by side. */
export const ENV_SCHEMA_FORMAT = 'env-schema/v1';

/**
 * One `catalog/env/<KEY>.json`. The loader validates the file with this schema before anything is
 * written, so the authoring rules below are enforced at the boundary that humans edit — not only
 * when a value is finally resolved at deploy time.
 *
 * Rules that exist because their absence has already cost a deployment:
 *   - `secret` and `type: 'secret'` are the same statement, spelled twice; disagreement is a bug.
 *   - a secret may not carry a default: a credential in Git is the failure the secret store exists
 *     to prevent.
 *   - an `enum` must list its options, or the wizard renders an empty `<Select>` (which is exactly
 *     what `ESPOCRM_CONFIG_AUTHENTICATION_METHOD` did while the options lived only inside a
 *     `constraint` string).
 *   - a required variable capped at `none` can never be supplied by anybody, so the entry could
 *     never deploy; that is an authoring error, not a runtime one.
 *   - a `rule` must be correct before it is enforced: an inverted length range, an uncompilable
 *     pattern or a rule on a boolean is refused at load, where a human is still editing the file.
 */
export const EnvSchemaFileSchema = z
  .object({
    format: z.literal(ENV_SCHEMA_FORMAT),
    entryKey: EntryKeySchema,
    /** The image this schema was written against; a mismatch is a review warning, not a load error. */
    appliesTo: z.object({ imageRef: z.string().min(1) }).optional(),
    variables: z.array(EnvSchemaVarSchema),
  })
  .superRefine((file, ctx) => {
    const seen = new Map<string, number>();

    file.variables.forEach((variable, index) => {
      const at = ['variables', index] as const;

      if (!/^[A-Z][A-Z0-9_]*$/.test(variable.name)) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'name'],
          message: 'Use upper-case letters, digits and underscores, starting with a letter.',
        });
      }

      const first = seen.get(variable.name);
      if (first !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'name'],
          message: `Duplicate declaration; first declared at variables.${first}.`,
        });
      } else {
        seen.set(variable.name, index);
      }

      if (variable.secret !== (variable.type === 'secret')) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'secret'],
          message: '`secret` must be true exactly when `type` is "secret".',
        });
      }

      if (variable.secret && variable.defaultValue !== null) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'defaultValue'],
          message: 'A secret may not carry a default value; the value belongs in the secret store.',
        });
      }

      // A boolean's default is checked where an enum's already is: the value the file ships has to
      // be one the runtime would accept, or the first deployment fails on a declaration nobody
      // edited. `True` is the spelling that reaches a `!== 'true'` comparison and loses.
      if (
        variable.type === 'boolean' &&
        variable.defaultValue !== null &&
        variable.defaultValue !== 'true' &&
        variable.defaultValue !== 'false'
      ) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'defaultValue'],
          message: 'A boolean default is exactly "true" or "false".',
        });
      }

      if (variable.type === 'enum') {
        if (variable.options === undefined || variable.options.length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: [...at, 'options'],
            message: 'An enum must list its options, or the wizard has nothing to choose from.',
          });
        } else if (
          variable.defaultValue !== null &&
          !variable.options.includes(variable.defaultValue)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: [...at, 'defaultValue'],
            message: 'The default is not one of the declared options.',
          });
        }
      }

      // Locked is fine when the catalog itself supplies the value (`ESPOCRM_DATABASE_HOST`); it is
      // unsatisfiable when nobody may set it and there is no default to fall back on.
      if (
        variable.overrideCeiling === 'none' &&
        variable.required &&
        variable.defaultValue === null
      ) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'overrideCeiling'],
          message:
            'Required, capped at "none" and no default: no profile or instance may supply it, so nothing could deploy.',
        });
      }

      // The rule is enforced from the moment the file is projected, so a mistake in the rule itself
      // is refused here rather than as a 422 on somebody's deployment twenty minutes later.
      if (variable.rule !== undefined) {
        ruleIssues(variable).forEach((message) => {
          ctx.addIssue({ code: 'custom', path: [...at, 'rule'], message });
        });
      }
    });
  });

export type EnvSchemaFile = z.infer<typeof EnvSchemaFileSchema>;

/** The resolved environment plan used by the deployment wizard. */
export const EnvPlanValueSchema = EnvSchemaVarSchema.extend({
  value: z.string().nullable(),
  source: z.enum(['default', 'profile', 'instance', 'secret']),
  masked: z.boolean(),
  error: z.string().nullish(),
  requiresRecreate: z.boolean().default(false),
});

/** Resolved environment for a catalog entry, profile and optional instance overrides. */
export const EnvPlanSchema = z.object({
  entryKey: EntryKeySchema,
  profileKey: z.string().min(1),
  values: z.array(EnvPlanValueSchema),
  fieldErrors: z.array(FieldErrorSchema),
  requiresRecreate: z.boolean(),
  resolvedAt: TimestampSchema,
});

export const DiagnosticsCheckSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  state: z.enum(['pass', 'warn', 'fail']),
  detail: z.string().min(1),
  remediation: z.string().nullish(),
});

export const ScaffoldDraftSchema = z.object({
  entryKey: EntryKeySchema,
  draftId: IdSchema,
  createdAt: TimestampSchema,
  approvedBy: z.string().nullable(),
  files: z.array(
    z.object({
      path: z.string().min(1),
      language: z.string().min(1),
      content: z.string().min(1),
    }),
  ),
  diagnostics: z.array(DiagnosticsCheckSchema),
});

/** FR-1.22: the operator confirms the generated draft; the entry becomes deployable. */
export const ScaffoldConfirmationSchema = ScaffoldDraftSchema.extend({
  approvedBy: z.string().min(1),
  createdAt: TimestampSchema,
});

export const EnvProfileSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  target: z.enum(['production', 'staging']),
  updatedBy: z.string().min(1),
  updatedAt: TimestampSchema,
  values: z.array(
    z.object({
      varName: z.string().min(1),
      value: z.string().nullable(),
      secretRef: z.string().nullable(),
    }),
  ),
});

/**
 * FR-1.26: profiles are "named, reusable overridable set[s] of values scoped to a deployment
 * target", managed by R1. The key is what an instance pins itself to (`instance.profile_key`), so it
 * is constrained here rather than by whatever an operator types.
 */
export const ENV_PROFILE_KEY_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;

export const EnvProfileCreateRequestSchema = z.object({
  key: z
    .string()
    .regex(
      ENV_PROFILE_KEY_PATTERN,
      'Use 2–32 characters: a lowercase letter followed by lowercase letters, digits, "-" or "_".',
    ),
  name: z.string().min(1),
  target: z.enum(['production', 'staging']),
});

/** At least one mutable field per request; an empty PATCH would re-sign the row without a change. */
export const EnvProfilePatchRequestSchema = z
  .object({
    name: z.string().min(1).optional(),
    target: z.enum(['production', 'staging']).optional(),
  })
  .refine((value) => value.name !== undefined || value.target !== undefined, {
    message: 'Specify a name or a target.',
  });

/**
 * One profile value. Exactly one source: a plaintext value for a non-secret variable, or a
 * `secret` reference for a secret-typed one — the database's
 * `env_profile_value_single_source` CHECK enforces the same rule, this refuses it with a field
 * error instead of a constraint violation.
 */
export const EnvProfileValueWriteSchema = z
  .object({
    varName: z.string().min(1),
    value: z.string().nullable().optional(),
    secretRef: z.string().min(1).nullable().optional(),
  })
  .superRefine((entry, ctx) => {
    const hasValue = typeof entry.value === 'string';
    const hasSecret = typeof entry.secretRef === 'string';
    if (hasValue === hasSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: hasValue
          ? 'Provide either a value or a secret reference, not both.'
          : 'Provide a value, or a secret reference for a secret variable.',
      });
    }
  });

/** The list replaces the profile's values wholesale, so a removal is expressible. */
export const EnvProfileValuesRequestSchema = z.object({
  values: z.array(EnvProfileValueWriteSchema),
});

export const EnvProfileDeleteResponseSchema = z.object({
  key: z.string().min(1),
  deleted: z.boolean(),
});

/** FR-1.30: import an existing `.env` or Compose environment into the declared schema. */
export const EnvImportRequestSchema = z.object({
  source: z.enum(['dotenv', 'compose']),
  content: z.string().min(1),
});

export const EnvImportMapSchema = z.object({
  name: z.string().min(1),
  /** Imported value. `null` when the variable is secret and must be entered by hand. */
  value: z.string().nullable(),
  secret: z.boolean(),
  accepted: z.boolean(),
  reason: z.string().nullable(),
});

export const EnvImportResultSchema = z.object({
  entryKey: EntryKeySchema,
  source: z.enum(['dotenv', 'compose']),
  parsed: z.number().int().nonnegative(),
  mapped: z.array(EnvImportMapSchema),
  unmapped: z.array(z.string().min(1)),
  fieldErrors: z.array(FieldErrorSchema),
  importedAt: TimestampSchema,
});

/**
 * A file that exists but could not be projected. Surfaced instead of swallowed: a rejected file is
 * not a deleted one, and reporting it is the only way the operator can tell the difference.
 */
export const ReloadInvalidArtefactSchema = z.object({
  path: z.string().min(1),
  scope: z.enum(['entry', 'environment']),
  /**
   * The identity the artefact would have projected: the filename stem when the document could not be
   * parsed, and the declared `key` when it parsed but was refused for another reason (a composed key
   * whose filename disagrees with it, ADR-BE-20 phase 1). That distinction matters because this value
   * is what protects an identity from removal in `removeMissing` — reporting the stem of a refused
   * `D1.json` that declares `D01-01` would delete the row the file was trying to declare.
   *
   * Deliberately **not** `EntryKeySchema`: a rejected file may be called anything at all
   * (`notes.json`, `D1.json.bak`), and reporting a stray file must not itself fail the contract.
   */
  key: z.string().min(1).nullable(),
  reason: z.string().min(1),
});

export type ReloadInvalidArtefact = z.infer<typeof ReloadInvalidArtefactSchema>;

/** Environment-schema reconciliation, reported separately from entries on purpose. */
export const ReloadEnvironmentResultSchema = z.object({
  added: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  /** Files that were skipped whole because applying them would break a running instance. */
  refused: z.array(
    z.object({
      key: EntryKeySchema,
      name: z.string().min(1).nullable(),
      reason: z.string().min(1),
    }),
  ),
  /** Per-entry counts, so the receipt can name what moved without listing every variable. */
  applied: z.array(
    z.object({
      key: EntryKeySchema,
      added: z.number().int().nonnegative(),
      changed: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
    }),
  ),
});

export type ReloadEnvironmentResult = z.infer<typeof ReloadEnvironmentResultSchema>;

/**
 * S-1 / S-2 / AC-01 — what the catalogue can prove about itself.
 *
 * `entries` and `deployments` are different denominators on purpose: D5 and D6 share one ERPNext
 * deployment, so an entry count credits that deployment twice and would overstate the native floor.
 * `refused` names a declaration that cannot be projected (no entry document), which is the state the
 * review found reported as a note instead of a refusal.
 */
export const CatalogCoverageSchema = z.object({
  entries: z.number().int().nonnegative(),
  deployments: z.number().int().nonnegative(),
  /** `catalog/env/*.json` files present in the tree. */
  declaredEnvironments: z.number().int().nonnegative(),
  /** Declarations that resolve to a projected entry. */
  documentedEnvironments: z.number().int().nonnegative(),
  refused: z.array(
    z.object({
      key: z.string().min(1),
      reason: z.string().min(1),
    }),
  ),
  byClass: z.object({
    native: z.number().int().nonnegative(),
    fa_header: z.number().int().nonnegative(),
    fa_delegated: z.number().int().nonnegative(),
    fa_gate: z.number().int().nonnegative(),
  }),
  nativeDeployments: z.number().int().nonnegative(),
  floor: z.number().int().nonnegative(),
  baseline: z.number().int().nonnegative(),
  floorMet: z.boolean(),
  shortfall: z.number().int().nonnegative(),
});

export type CatalogCoverage = z.infer<typeof CatalogCoverageSchema>;

/** FR-1.18 / DD-07: a repository reload reconciles the projection and reports the delta. */
export const CatalogReloadResultSchema = z.object({
  reloadedAt: TimestampSchema,
  revision: z.string().min(1),
  entries: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  reconciled: z.array(
    z.object({
      key: EntryKeySchema,
      change: z.enum(['unchanged', 'added', 'updated', 'removed']),
      detail: z.string().min(1),
    }),
  ),
  /** Optional so a stored or mocked result from before env schemas moved into the repository parses. */
  environment: ReloadEnvironmentResultSchema.optional(),
  invalid: z.array(ReloadInvalidArtefactSchema).optional(),
  /**
   * ADR-BE-20 phase 1: every legacy key the tree still declares, reported rather than refused.
   *
   * Optional for the same reason `environment` is — a stored or mocked result from before the field
   * existed must still parse. Emitted as `[]` when the tree is composed-only, so a receipt always
   * answers "is this tree mid-migration?" without a second call.
   */
  deprecated: z.array(EntryKeySchema).optional(),
  /**
   * S-1 / S-2 / AC-01 — coverage and the native floor from the tree that was just projected, so the
   * operator reads the verdict from the reload instead of a screen that hard-codes the target.
   * Optional for the same back-compatibility reason as `environment`.
   */
  coverage: CatalogCoverageSchema.optional(),
});

export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;
export type UpstreamStatus = z.infer<typeof UpstreamStatusSchema>;
export type EnvImportResult = z.infer<typeof EnvImportResultSchema>;
export type CatalogReloadResult = z.infer<typeof CatalogReloadResultSchema>;
export type IntegrationMetadata = z.infer<typeof IntegrationMetadataSchema>;
export type Operation = z.infer<typeof OperationSchema>;
export type WriteField = z.infer<typeof WriteFieldSchema>;
export type NaturalKey = z.infer<typeof NaturalKeySchema>;
export type OperationWrite = z.infer<typeof OperationWriteSchema>;
export type EventMode = z.infer<typeof EventModeSchema>;
export type EnvSchemaVar = z.infer<typeof EnvSchemaVarSchema>;
export type EnvPlanValue = z.infer<typeof EnvPlanValueSchema>;
export type EnvPlan = z.infer<typeof EnvPlanSchema>;
export type EnvProfile = z.infer<typeof EnvProfileSchema>;
export type DiagnosticsCheck = z.infer<typeof DiagnosticsCheckSchema>;
export type ScaffoldDraft = z.infer<typeof ScaffoldDraftSchema>;
export type ScaffoldConfirmation = z.infer<typeof ScaffoldConfirmationSchema>;
