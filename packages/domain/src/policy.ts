import type { Capability } from './capabilities';

/**
 * ADR-BE-05: one matrix, two consumers.
 *
 * Every declared operation names the capability the PDP evaluates. The mapping lives here, next
 * to the capability list, so a route cannot be mounted without a decision key: `contract.ts`
 * resolves each operation through this table at module load and throws when one is missing
 * (`scripts/check-route-policy.ts` turns the same check into a CI gate).
 *
 * `auth.sign_in`, `auth.session.read` and `trigger.delivery` are reserved keys rather than
 * capabilities: they describe the operations that establish a session or admit a machine delivery,
 * none of which a role matrix can grant. A delivery is authenticated by the endpoint's HMAC, not by
 * a role — no human holds it and no role may be given it.
 */
export type ReservedPolicyKey = 'auth.sign_in' | 'auth.session.read' | 'trigger.delivery';

export type PolicyKey = Capability | ReservedPolicyKey;

export const RESERVED_POLICY_KEYS: readonly ReservedPolicyKey[] = [
  'auth.sign_in',
  'auth.session.read',
  'trigger.delivery',
];

export function isReservedPolicyKey(key: PolicyKey): key is ReservedPolicyKey {
  return (RESERVED_POLICY_KEYS as readonly string[]).includes(key);
}

/**
 * The only operations that may be reached without a session. The route-policy check asserts this
 * list is exactly the set of `anonymous` operations, so it cannot grow silently.
 *
 * `POST /trigger/:token` belongs here for the same reason as sign-in: the caller has no session to
 * present. Its authentication is the per-endpoint HMAC over the raw body, verified before anything
 * is written, and a refusal is a single indistinguishable 401.
 */
export const ANONYMOUS_OPERATIONS: readonly string[] = [
  'POST /auth/session',
  'GET /auth/session',
  'POST /trigger/:token',
];

/**
 * Resources a scoped grant may be resolved against. `self` covers a member acting on their own
 * entitlements; `request` covers operations that exist only to open an approval flow.
 */
export type ScopeRule = 'platform' | 'self' | 'domain' | 'instance' | 'request';

/**
 * Which scope a capability is resolved against when the matrix says `scoped`.
 *
 * Exported as data because the compiled policy fingerprint covers it (ADR-BE-44): a change to how
 * a scope resolves changes what a version means, and a denial must stay attributable to the rules
 * that produced it.
 */
export const SCOPE_RULES: Partial<Record<Capability, ScopeRule>> = {
  'catalog.browse': 'self',
  'catalog.read_metadata': 'self',
  'instance.configure': 'instance',
  'instance.env': 'instance',
  'instance.backup': 'instance',
  'instance.view_logs': 'instance',
  'identity.manage_users': 'domain',
  'identity.manage_groups': 'domain',
  'entitlement.grant': 'domain',
  'product.assign_roles': 'domain',
  'audit.view': 'domain',
  'capacity.view': 'domain',
  'metadata.manage': 'domain',
  'profile.manage': 'platform',
  'profile.request': 'request',
  'workflow.author': 'instance',
  'workflow.run': 'instance',
  'workflow.view_runs': 'instance',
  'workflow.credentials': 'instance',
  'workflow.approve': 'request',
  'breakglass.request': 'request',
  'exception.request': 'request',
  /*
   * Role-level only. Whether *this* approver may decide *this* request depends on the elevation's
   * access mode and target domain, which are row facts a policy decision never sees (every
   * `/break-glass-sessions*` path resolves to `{type:'request'}`). FR-4.11's eligibility rule lives
   * in `break-glass-approval.ts` and is enforced by m18 on the row it locks for the decision.
   */
  'breakglass.approve': 'self',
  'recovery.view': 'domain',
  'license.manage': 'instance',
  'patch.view': 'domain',
  'posture.view': 'domain',
  'portal.sign_in': 'self',
  /*
   * The launch routes are addressable (`:instanceId`), so the rule stays `instance`. The launcher and
   * the product deep link resolve to `self` instead: they are the caller's own surface, and the PDP
   * resolves a `self` resource from an instance-bound session (R6) to that session's instance. That
   * keeps §5.2's "one product" a *scoped* grant rather than a weaker yes.
   */
  'portal.launch': 'instance',
  'portal.view_status': 'self',
  'access.request': 'self',
};

export function scopeRuleFor(key: PolicyKey): ScopeRule {
  if (isReservedPolicyKey(key)) return 'self';
  return SCOPE_RULES[key] ?? 'platform';
}

/**
 * Machine clients hold capabilities, not roles. A scope grants exactly the keys listed here and
 * nothing else; the PDP treats an unknown scope as an empty capability set.
 */
export const SERVICE_SCOPES = {
  'registry.read': ['registry.view'],
  'audit.read': ['audit.view', 'audit.verify', 'audit.export'],
} as const satisfies Record<string, readonly Capability[]>;

export type ServiceScope = keyof typeof SERVICE_SCOPES;

export function isServiceScope(value: string): value is ServiceScope {
  return Object.hasOwn(SERVICE_SCOPES, value);
}

/**
 * `METHOD /path` → capability. Every operation in `API_OPERATIONS` must appear exactly once;
 * a missing entry fails route-policy validation before the server can listen.
 */
export const POLICY_KEYS: Readonly<Record<string, PolicyKey>> = {
  // Portal and own session
  'GET /me': 'auth.session.read',
  'GET /me/entitlements': 'portal.view_entitlements',
  /*
   * §5.2 gives "view own entitlements" to R1–R5 only (`➖` for R6) and "launch entitled products" to
   * R6 as one product. The launcher is the launch surface: binding it to `portal.view_entitlements`
   * locked the guest — the one role whose only surface this is — out of it in live mode. What stays
   * closed is the entitlement *inventory* (`/me/entitlements`), which is the row the matrix denies.
   */
  'GET /me/launcher': 'portal.launch',
  'POST /me/logout': 'auth.session.read',
  'GET /portal/status-banner': 'portal.view_status',
  'GET /portal/launch-targets/:instanceId': 'portal.launch',
  'POST /portal/launch-tickets/:instanceId': 'portal.launch',
  'POST /portal/launch-events/:instanceId': 'portal.launch',
  'GET /portal/requestable': 'access.request',
  /*
   * One tile, resolved from the caller's own entitlement — `portal.product` answers not-found for a
   * slug the caller does not hold. It is the same surface as the launcher, so it carries the same
   * key; `portal.view_entitlements` would again deny the guest its single product.
   */
  'GET /portal/products/:slug': 'portal.launch',

  // Catalog
  'GET /catalog': 'catalog.browse',
  /*
   * ADR-BE-42: reading the checkout's state is the same reach as browsing its projection, and
   * fetching a new revision is the same reach the reload already takes. A dedicated capability would
   * split one operator's job in two with no separation-of-duties argument: the write is to the
   * catalogue tree, which `metadata.manage` already owns.
   */
  'GET /catalog/repository': 'catalog.browse',
  'POST /catalog/sync': 'metadata.manage',
  'POST /catalog/reload': 'metadata.manage',
  'GET /catalog/:key': 'catalog.read_metadata',
  'GET /catalog/:key/env-schema': 'catalog.read_metadata',
  'GET /catalog/:key/env-plan': 'catalog.read_metadata',
  'POST /catalog/:key/env-import': 'catalog.read_metadata',
  'GET /env-profiles': 'catalog.browse',
  'POST /env-profiles': 'profile.manage',
  'PATCH /env-profiles/:key': 'profile.manage',
  'PUT /env-profiles/:key/values': 'profile.manage',
  'DELETE /env-profiles/:key': 'profile.manage',
  'POST /env-profiles/:key/requests': 'profile.request',
  'PATCH /catalog/:key/integration-metadata': 'metadata.manage',
  'GET /catalog/:key/scaffold': 'catalog.read_metadata',
  'POST /catalog/:key/scaffold/:draftId/confirm': 'metadata.manage',
  'POST /catalog/:key/prefetch': 'metadata.manage',

  // Instances
  'GET /instances': 'instance.view_logs',
  'GET /instances/:id': 'instance.view_logs',
  'GET /instances/:id/status': 'instance.view_logs',
  'GET /instances/:id/containers': 'instance.view_logs',
  'GET /instances/:id/env': 'instance.env',
  'PUT /instances/:id/env': 'instance.env',
  /*
   * The token lives in the same store, under the same ceiling and the same role matrix as a declared
   * secret variable: anyone who may write `instance.env` may already overwrite a database root
   * password there, so a dedicated capability would narrow nothing. The route itself is narrower —
   * one fixed name, only for an entry whose provisioning needs a bearer token.
   */
  'GET /instances/:id/admin-credential': 'instance.env',
  'PUT /instances/:id/admin-credential': 'instance.env',
  /*
   * Provisioning writes a product account for other people on this instance, which is the reach
   * `instance.env` already grants: anyone who may write a variable there can point the product at a
   * different database. It creates no access of its own — a mapping exists only for an entitled
   * subject — so a narrower capability would narrow nothing.
   */
  'POST /instances/:id/relay/provision': 'instance.env',
  'GET /instances/:id/drift': 'instance.configure',
  'GET /instances/:id/backups': 'instance.backup',
  /*
   * FR-1.13: an export is a plaintext copy of *everything* the product holds, so it is readable only
   * by the role that may produce one — `instance.lifecycle` is R1-only (capabilities §5.2). Using
   * `instance.backup` here would hand R3, who may take a scoped backup, the whole dataset instead.
   */
  'GET /instances/:id/exports': 'instance.lifecycle',
  'GET /instances/:id/exports/:exportId/archive': 'instance.lifecycle',
  'GET /instances/:id/containers/:cid/logs': 'instance.view_logs',
  /*
   * FR-2.6 / FR-4.6: reading what the platform observes about an instance is the same reach as
   * reading its logs — an operator who may see the log lines may see the profile that describes
   * them. No new matrix row, so §5.2 is untouched.
   */
  'GET /instances/:id/observability': 'instance.view_logs',
  'GET /instances/:id/logs': 'instance.view_logs',
  'POST /instances/:id/backups': 'instance.backup',
  'PUT /instances/:id/backup-schedule': 'instance.backup',
  'POST /backups/:id/verify': 'instance.backup',
  'POST /backups/:id/restore': 'instance.backup',
  'GET /instances/:id/images': 'instance.view_logs',
  'GET /instances/:id/image-scan': 'instance.view_logs',
  'GET /instances/:id/plan': 'instance.lifecycle',
  'POST /instances': 'instance.deploy',
  'POST /instances/:id/:action': 'instance.lifecycle',
  'POST /instances/preview': 'instance.deploy',
  'GET /instances/:id/triggers': 'workflow.credentials',
  'POST /instances/:id/triggers': 'workflow.credentials',
  'DELETE /instances/:id/triggers/:triggerId': 'workflow.credentials',
  'POST /instances/:id/credential-scopes': 'workflow.credentials',
  'DELETE /credential-scopes/:id': 'workflow.credentials',
  // ADR-BE-45: reading, taking and revoking a write grant is the same permission as minting the
  // scope the granted operation will use.
  'GET /instances/:id/write-grants': 'workflow.credentials',
  'POST /instances/:id/write-grants': 'workflow.credentials',
  'DELETE /instances/:id/write-grants/:operation': 'workflow.credentials',

  // Jobs
  'GET /jobs': 'instance.view_logs',
  'GET /jobs/:id': 'instance.view_logs',
  'GET /jobs/:id/logs': 'instance.view_logs',
  'GET /jobs/:id/stream': 'instance.view_logs',
  'POST /jobs/:id/cancel': 'instance.lifecycle',
  'POST /jobs/:id/retry': 'instance.lifecycle',

  // Workflows
  'GET /workflows': 'workflow.view_runs',
  'GET /workflows/:id': 'workflow.view_runs',
  'POST /workflows': 'workflow.author',
  'DELETE /workflows/:id': 'workflow.author',
  'POST /workflows/:id/:action': 'workflow.run',
  'PATCH /workflows/:id': 'workflow.author',
  'POST /workflows/import': 'workflow.author',
  'GET /workflows/:id/runs': 'workflow.view_runs',
  'GET /workflow-runs/:runId': 'workflow.view_runs',
  'POST /workflow-runs/:runId/replay': 'workflow.run',
  'GET /workflows/:id/export': 'workflow.view_runs',
  'POST /workflows/:id/nodes': 'workflow.author',
  'PATCH /workflows/:id/nodes/:nodeId': 'workflow.author',
  'DELETE /workflows/:id/nodes/:nodeId': 'workflow.author',
  'PUT /workflows/:id/nodes/:nodeId/mappings': 'workflow.author',
  /*
   * Reading the product's field list and the node's last sample are both authoring aids: they only
   * make sense next to the mapper, and the sample may carry production data.
   */
  'GET /workflows/:id/nodes/:nodeId/fields': 'workflow.author',
  'GET /workflows/:id/nodes/:nodeId/sample': 'workflow.author',
  'PUT /workflows/:id/trigger': 'workflow.author',
  'POST /workflow-approvals/:token/decision': 'workflow.approve',

  // Governance
  'GET /audit-events': 'audit.view',
  'GET /audit-events/:seq/proof': 'audit.verify',
  'POST /audit-events/export': 'audit.export',
  'POST /audit-events/verify': 'audit.verify',
  'GET /licenses': 'license.view',
  /**
   * The register is a release gate: reading it is `license.view`, changing the configuration it
   * certifies is `license.manage`. Sharing one key let an auditor (R2, read-only) enable
   * hosted-service mode.
   */
  'PUT /licenses/:instanceId/hosted-service': 'license.manage',
  /**
   * ADR-BE-25: recording the review is the auditor's act, not the operator's. R2 attests the
   * terms; R1 decides whether the reviewed configuration may be offered. Sharing one key would
   * let a single person both justify and grant hosted-service mode.
   */
  'PUT /licenses/:instanceId/review': 'license.review',
  'GET /patch-register': 'patch.view',
  /*
   * FR-2.12: observing upstream is a platform-owner action (it prompts outbound calls and writes
   * `patch_record`), so it takes the R1-only settings capability rather than the register's read key.
   */
  'POST /patch-register/observe': 'settings.manage',
  'GET /posture': 'posture.view',
  /* S-2: lowering the floor is an owner decision, recorded and audited; R1 only. */
  'POST /posture/native-floor/decision': 'settings.manage',
  /*
   * The register is read by all three parties to an elevation: the requester (R1), the auditor who
   * approves read-only grants (R2) and the domain owner who approves read-write grants (R3). No
   * single capability is shared by all three, so the read declares an any-of set below; the PDP
   * evaluates it as one decision and audits one refusal, not three.
   */
  'GET /break-glass-sessions': 'breakglass.request',
  'POST /break-glass-sessions': 'breakglass.request',
  'POST /break-glass-sessions/:id/reveal': 'breakglass.request',
  /*
   * The dynamic action segment cannot carry a per-action capability in a single key, so the route
   * admits the deciding roles and the handler enforces the action: `revoke`/`expire` need
   * `breakglass.revoke` (R1 only), `approve`/`reject` need `breakglass.approve` (R2/R3).
   */
  'POST /break-glass-sessions/:id/:action': 'breakglass.approve',
  'GET /capacity': 'capacity.view',
  'GET /capacity/forecast': 'capacity.view',

  // Administration
  'GET /admin/users': 'identity.view_users',
  'GET /admin/users/:id': 'identity.view_users',
  'GET /admin/users/:id/entitlements': 'identity.view_users',
  'POST /admin/users/:id/disable': 'identity.manage_users',
  'GET /admin/groups': 'identity.manage_groups',
  'PUT /admin/groups/:id/mapping': 'identity.manage_groups',
  'GET /admin/identity-sync': 'identity.manage_users',
  'POST /admin/identity-sync/run': 'identity.manage_users',
  'GET /admin/settings': 'settings.view',
  'PUT /admin/settings': 'settings.manage',
  'GET /admin/settings/alerts': 'settings.view',
  'PUT /admin/settings/alerts': 'alert.configure',
  'POST /admin/settings/alerts/:id/test': 'alert.configure',
  /* NFR-4.16: the allow-list is platform-owner configuration; R2 reads it, only R1 changes it. */
  'GET /security/trusted-registries': 'settings.view',
  'POST /security/trusted-registries': 'settings.manage',
  'GET /admin/access-requests': 'entitlement.grant',
  'POST /admin/access-requests': 'access.request',
  'POST /admin/access-requests/:id/:decision': 'entitlement.grant',
  'GET /admin/maintenance-windows': 'settings.view',
  'POST /admin/maintenance-windows': 'maintenance.configure',
  'PATCH /admin/maintenance-windows/:id': 'maintenance.configure',
  'DELETE /admin/maintenance-windows/:id': 'maintenance.configure',
  'GET /admin/policy-exceptions': 'exception.decide',
  'POST /admin/policy-exceptions': 'exception.request',
  'POST /admin/policy-exceptions/:id/:decision': 'exception.decide',
  'GET /admin/dsar': 'privacy.view',

  // Recovery
  'GET /recovery': 'recovery.view',
  'GET /platform/restore-status': 'recovery.view',
  'POST /recovery/backups': 'recovery.manage',
  'POST /recovery/restores': 'recovery.manage',
  'POST /restore-drills': 'recovery.manage',

  // Privacy
  'GET /privacy/requests': 'privacy.view',
  'POST /privacy/requests': 'privacy.manage',
  'POST /privacy/requests/:id/advance': 'privacy.manage',

  // Integration registry
  'GET /registry/instances': 'registry.view',
  'GET /registry/instances/:slug': 'registry.view',
  'GET /registry/stale': 'registry.view',
  'GET /registry/operations': 'registry.view',

  // Session surface (anonymous by declaration; the reserved keys never resolve through the matrix)
  'GET /auth/session': 'auth.session.read',
  'POST /auth/session': 'auth.sign_in',
  // Machine surface: authenticated by the endpoint's HMAC, admitted by `ANONYMOUS_OPERATIONS`.
  'POST /trigger/:token': 'trigger.delivery',
};

/**
 * Operations a role may reach with **any** of several capabilities.
 *
 * `POLICY_KEYS` binds an operation to exactly one key, which is the right default: it makes a route
 * unable to exist without a decision. It cannot express "any party to this workflow may read it",
 * and the elevation register is exactly that — R1 requests, R2/R3 approve, and none of them shares
 * a capability with the others. Listing `GET /break-glass-sessions` here is the smallest way to say
 * so without inventing a capability the requirements matrix does not grant.
 *
 * The PDP still takes **one** decision: the first key that allows wins, and a refusal is audited
 * once. MFA matters more than the list, so a step-up refusal on any key is returned as such.
 */
export const ANY_OF_POLICY_KEYS: Readonly<Record<string, readonly PolicyKey[]>> = {
  'GET /break-glass-sessions': ['breakglass.request', 'breakglass.approve', 'breakglass.revoke'],
  /*
   * One route, two authorities: an approver decides a request and a platform administrator ends a
   * live grant. Gating both on `breakglass.approve` denied R1 — the only role holding
   * `breakglass.revoke` — while admitting R2/R3 to a capability they do not hold. The route now
   * admits either, and the handler refuses the action the caller's role cannot take.
   */
  'POST /break-glass-sessions/:id/:action': ['breakglass.approve', 'breakglass.revoke'],
};

/**
 * The rows a collection read is confined to (ADR-BE-44).
 *
 * A collection has no id, so there is nothing for `domainOf` or the instance branch to resolve
 * against and a scoped grant used to be refused outright. The grant *is* the scope: a domain
 * binding reaches its domain's rows, an instance binding its instance, a platform binding
 * everything. The decision carries it so an allow can never be separated from the predicate it
 * implies — a collection allow with no scope is a leak, not a wider grant.
 */
export type CollectionScope =
  | { readonly kind: 'platform' }
  | {
      readonly kind: 'scoped';
      readonly domains: readonly string[];
      readonly instanceIds: readonly string[];
    };

/**
 * The unaddressed reads whose rows are confined to the caller's scope.
 *
 * Exact declared paths, checked before the prefix branches of `resourceForRequest`: `/instances/:id`
 * is an addressed read and keeps its own resolution. `/capacity/forecast` is listed beside
 * `/capacity` because one screen reads both — a fixed board next to a refused sparkline is worse
 * than either answer on its own.
 */
export const COLLECTION_PATHS: readonly string[] = [
  '/instances',
  '/jobs',
  '/capacity',
  '/capacity/forecast',
];

export function isCollectionPath(path: string): boolean {
  return COLLECTION_PATHS.includes(path);
}

/**
 * The narrower half of `CollectionScope` — what a list query must be confined to.
 *
 * A caller that resolves this to instance ids cannot do it for `platform`, and should not try: the
 * absence of a filter is expressed by not asking, not by asking for "everything".
 */
export type ScopedCollectionScope = Extract<CollectionScope, { readonly kind: 'scoped' }>;

/**
 * The scope in the shape a list query binds.
 *
 * `unrestricted` is a SQL parameter rather than a second statement shape, so one query serves both
 * answers and a scoped read cannot silently fall into the unfiltered branch of a `WHERE`.
 */
export type CollectionScopeArrays = {
  readonly unrestricted: boolean;
  readonly domains: readonly string[];
  readonly instanceIds: readonly string[];
};

export function collectionScopeArrays(scope: CollectionScope): CollectionScopeArrays {
  return scope.kind === 'platform'
    ? { unrestricted: true, domains: [], instanceIds: [] }
    : { unrestricted: false, domains: scope.domains, instanceIds: scope.instanceIds };
}

/**
 * Derives the resource a decision is about from the matched path and its parameters. The route
 * table passes this to the PDP; without a resolvable instance or domain the scope rules deny.
 */
export type PolicyResource = {
  type:
    | 'platform'
    | 'self'
    | 'instance'
    | 'domain'
    | 'user'
    | 'catalog'
    | 'workflow'
    | 'request'
    | 'collection';
  id: string;
};

export function resourceForRequest(path: string, params: Record<string, string>): PolicyResource {
  const id =
    params.id ?? params.instanceId ?? params.key ?? params.slug ?? params.runId ?? params.seq ?? '';
  /*
   * Before the prefix branches: a collection is not an instance with an empty id. Answering
   * `{type:'instance', id:''}` sent `scopeCovers` looking for a domain to join on and denied every
   * scoped grant; answering `collection` makes the grant itself the answer.
   */
  if (isCollectionPath(path)) return { type: 'collection', id: '' };
  if (path.includes('instanceId')) return { type: 'instance', id };
  if (path.startsWith('/instances') || path.startsWith('/backups')) return { type: 'instance', id };
  if (path.startsWith('/jobs')) return { type: 'instance', id };
  if (path.startsWith('/admin/users')) return { type: 'user', id };
  if (path.startsWith('/catalog')) return { type: 'catalog', id };
  if (path.startsWith('/workflows') || path.startsWith('/workflow-runs'))
    return { type: 'workflow', id };
  if (path.startsWith('/me')) return { type: 'self', id: '' };
  /*
   * A product deep link resolves one tile the caller already holds, so the question is about the
   * caller rather than about a platform resource. The default `platform` resource would refuse every
   * scoped grant — including the guest's, whose entitlement is exactly what the slug names.
   */
  if (path.startsWith('/portal/products/')) return { type: 'self', id: '' };
  if (path.startsWith('/break-glass-sessions') || path.startsWith('/admin/access-requests')) {
    return { type: 'request', id };
  }
  return { type: 'platform', id };
}
