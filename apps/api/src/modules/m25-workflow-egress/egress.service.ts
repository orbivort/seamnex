import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/config';
import { PG_POOL } from '../../database/database.module';
import { REDIS } from '../../redis/redis.module';
import { DockerEngineClient } from '../../common/docker/docker.client';
import {
  createRateLimiter,
  type RateLimitDecision,
  type RateLimiter,
} from '../../common/http/rate-limit';
import { AppError } from '../../common/problem/app-error';
import { EGRESS_AUTH, egressAuthKind } from '../../common/workflow/egress-auth';
import {
  parseWriteDescriptor,
  writeDescriptorDigest,
} from '../../common/workflow/write-descriptor';
import { AUDIT_SERVICE, type AuditService } from '../m17-audit/audit.contract';
import { SECRETS_SERVICE, type SecretsService } from '../m15-secrets/secrets.contract';
import {
  CREDENTIAL_BROKER_SERVICE,
  type CredentialBrokerService,
} from '../m14-credential-broker/credential-broker.contract';
import { bodyDigest, resolveFoundPath, substituteLookup, validateWriteBody } from './bounded-write';
import { orangeHrmLogin } from '../m24-sign-in-relay/adapters/orangehrm-login';
import { productFetch } from '../m24-sign-in-relay/product-http';
import {
  ensureInstanceJoined,
  internalOriginFor,
  publicOriginFor,
} from '../m24-sign-in-relay/relay-origin';
import type {
  EgressRequest,
  EgressResponse,
  FieldDiscoveryRequest,
  FieldDiscoveryResult,
  WorkflowEgressService,
} from './egress.contract';
import { adapterFor } from './field-adapters';

/** The product's own description of one operation, as the registry projects it. */
type OperationSpec = {
  readonly id?: unknown;
  readonly mode?: unknown;
  readonly path?: unknown;
  readonly method?: unknown;
  /** The bounded-write descriptor, present only on an operation the platform may bound. */
  readonly write?: unknown;
};

type Target = {
  readonly instanceId: string;
  readonly entryKey: string;
  readonly slug: string;
  readonly origin: string;
  readonly publicHost: string;
  /**
   * The scheme a browser uses (`SEAMNEX_PRODUCT_URL_SCHEME`).
   *
   * The edge terminates TLS, so this never appears on the wire by itself; it travels as
   * `X-Forwarded-Proto` on every call. A product can derive its session cookie *name* from it
   * (OrangeHRM: `orangehrm` over HTTPS, `_orangehrm` otherwise), and the session this broker holds
   * was minted through the same view — a request that omits the header is answered as anonymous.
   */
  readonly forwardedProto: string;
  readonly operations: readonly OperationSpec[];
};

/**
 * The request-scoping guards for an `account` write (ADR-BE-45 guards 1–6).
 *
 * `EGRESS_AUTH` itself lives in `common/workflow/egress-auth.ts`, because authoring has to refuse a
 * bounded write against a product whose only credential is a session before a scope is ever minted.
 */

/** How long an administrator session is reused before the broker signs in again. */
const SESSION_TTL_MS = 10 * 60 * 1_000;

/** Headers that belong to one hop and must not be relayed. */
const HOP_HEADERS = new Set(['connection', 'transfer-encoding', 'content-length', 'set-cookie']);

@Injectable()
export class BrokerEgressService implements WorkflowEgressService {
  private readonly logger = new Logger('m25-workflow-egress');
  /** Instance networks this process joined, and when Docker last confirmed it; the TTL is shared. */
  private readonly joined = new Map<string, number>();
  /** Keyed by internal origin: one product's administrator session never answers for another. */
  private readonly sessions = new Map<string, { cookie: string; expiresAt: number }>();
  /** Metabase's session tokens, kept apart because they travel in their own header, not a cookie. */
  private readonly metabaseSessions = new Map<string, { id: string; expiresAt: number }>();
  /** Built once per process: the limiter owns no state, the Redis key does. */
  private writeBudget: RateLimiter | null = null;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AUDIT_SERVICE) private readonly audit: AuditService,
    @Inject(SECRETS_SERVICE) private readonly secrets: SecretsService,
    @Inject(CREDENTIAL_BROKER_SERVICE) private readonly broker: CredentialBrokerService,
    @Inject(DockerEngineClient) private readonly docker: DockerEngineClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async forward(input: EgressRequest): Promise<EgressResponse> {
    const started = Date.now();
    const refuse = async (
      status: number,
      code: string,
      detail: string,
      remediation?: string,
    ): Promise<EgressResponse> => {
      await this.record(input, status, code, Date.now() - started);
      return problem(status, code, detail, remediation);
    };

    if (input.token === null || input.token.length === 0) {
      return refuse(
        401,
        'UNAUTHORIZED',
        'The broker call carried no token.',
        'Re-activate the workflow: activation creates the n8n credential the nodes send.',
      );
    }
    const scope = await this.broker.verifyToken(input.token);
    if (scope === null) {
      return refuse(
        401,
        'UNAUTHORIZED',
        'The broker token is unknown, expired, revoked, or belongs to a version the workflow has moved past.',
        'Re-activate the workflow to issue a token for the current version.',
      );
    }
    if (!scope.operations.includes(input.operation)) {
      return refuse(
        403,
        'FORBIDDEN',
        `The token does not cover operation "${input.operation}" on this product.`,
        'Re-activate the workflow: the scope is minted from the operations its nodes declare.',
      );
    }

    const target = await this.target(scope.instanceId);
    if (target === null) {
      return refuse(
        404,
        'NOT_FOUND',
        'The product this token was minted for is gone.',
        'Rebuild the registry and re-activate the workflow.',
      );
    }
    if (target.entryKey !== input.entryKey) {
      return refuse(
        403,
        'FORBIDDEN',
        `The token authorises ${target.entryKey}, not "${input.entryKey}".`,
      );
    }

    const operation = target.operations.find((entry) => entry.id === input.operation);
    const path = typeof operation?.path === 'string' ? operation.path : null;
    const method = typeof operation?.method === 'string' ? operation.method : null;
    if (operation === undefined || path === null || method === null) {
      return refuse(
        409,
        'OPERATION_NOT_CALLABLE',
        `${target.entryKey} "${input.operation}" declares no path and method.`,
        'Record the endpoint in the catalog entry (integration.operationInventory), then rebuild the registry.',
      );
    }
    if (method !== input.method.toUpperCase()) {
      return refuse(
        405,
        'METHOD_NOT_ALLOWED',
        `${input.operation} is called with ${method}, not ${input.method.toUpperCase()}.`,
        'Re-activate the workflow so the compiled verb matches the catalog.',
      );
    }
    // C-11 restated at the wire: a read scope can never carry a write, whatever the compile did.
    if (operation.mode === 'write' && scope.mode !== 'write') {
      return refuse(
        403,
        'FORBIDDEN',
        `${target.entryKey} "${input.operation}" writes, and this token is read-only.`,
        'Re-activate the workflow: a write operation mints a write scope only for a scoped product.',
      );
    }

    /*
     * ADR-BE-45 — a write to an `account` product is a **bounded** write. The product cannot narrow
     * its credential, so the platform narrows everything the credential may be used for: the
     * operation (already pinned by the path), the body (declared fields), the natural key (so a retry
     * returns the record it created), the grant (a recorded owner decision bound by digest) and the
     * hourly budget. All of it is decided before the product is called.
     */
    let bounded: {
      readonly write: NonNullable<ReturnType<typeof parseWriteDescriptor>>;
      readonly maxPerHour: number;
      readonly body: Buffer;
    } | null = null;

    if (operation.mode === 'write' && scope.mode === 'write') {
      const granularity = await this.granularity(scope.instanceId);
      if (granularity === 'account') {
        if (egressAuthKind(target.entryKey) === 'session') {
          return refuse(
            403,
            'WRITE_NOT_GRANTED',
            `${target.entryKey} is authenticated by an interactive session, which is not a machine credential (ADR-BE-45 guard 5).`,
            'Read-only operations remain available. A write needs a product-issued token.',
          );
        }

        const write = parseWriteDescriptor(operation.write);
        const grant = await this.broker.findWriteGrant(scope.instanceId, input.operation);
        if (write === null || grant === null) {
          return refuse(
            403,
            'WRITE_NOT_GRANTED',
            `${target.entryKey} "${input.operation}" has no live write grant or no declared write descriptor.`,
            'Ask the domain owner to grant this operation for the deployment (ADR-BE-45).',
          );
        }
        /*
         * A catalogue change re-computes the digest, so the stored one stops matching and the write
         * fails closed until somebody re-verifies the grant. That is the intended behaviour: the
         * owner approved a field schema, not an operation id.
         */
        if (writeDescriptorDigest(write) !== grant.fieldsDigest) {
          return refuse(
            403,
            'WRITE_NOT_GRANTED',
            `The catalogue descriptor for ${target.entryKey} "${input.operation}" changed after it was granted.`,
            'Re-verify the grant on the instance: the granted field schema no longer matches (ADR-BE-45).',
          );
        }

        const validated = validateWriteBody(write, input.body);
        if (!validated.ok) {
          return refuse(
            422,
            validated.problem.code,
            validated.problem.detail,
            validated.problem.remediation,
          );
        }
        bounded = {
          write,
          maxPerHour: grant.maxPerHour,
          // Re-serialised from the declared fields, so the product receives exactly the granted
          // shape: an undeclared key is refused above, never forwarded.
          body: Buffer.from(JSON.stringify(validated.body), 'utf8'),
        };
      }
    }

    await ensureInstanceJoined(this.docker, this.config, this.logger, this.joined, target.slug);

    let auth: Record<string, string>;
    try {
      auth = await this.authHeaders(target);
    } catch (error) {
      const detail = error instanceof AppError ? error.detail : messageOf(error);
      return refuse(
        502,
        'PRODUCT_CREDENTIAL_UNAVAILABLE',
        detail,
        error instanceof AppError ? error.remediation : undefined,
      );
    }

    if (bounded !== null) {
      const existing = await this.lookupExisting(target, bounded.write, bounded.body, auth);
      if (existing.kind === 'unavailable') {
        return refuse(
          502,
          'PRODUCT_UNREACHABLE',
          existing.detail,
          'The write is refused rather than created blind: without the lookup a retry could duplicate it.',
        );
      }
      if (existing.kind === 'found') {
        await this.record(input, 200, null, Date.now() - started, bodyDigest(bounded.body));
        await this.reused(input, target.entryKey, scope.instanceId, existing.id, bounded.body);
        return json(200, { id: existing.id, reused: true });
      }

      /*
       * Consumed after the lookup, not before: a retry that reuses a record is not a write, and
       * charging it would let a timeout storm exhaust a budget without creating anything.
       */
      const budget = await this.consumeWriteBudget(
        scope.workflowId,
        scope.instanceId,
        input.operation,
        bounded.maxPerHour,
      );
      if (!budget.allowed) {
        return refuse(
          budget.degraded ? 503 : 429,
          budget.degraded ? 'UNAVAILABLE' : 'WRITE_BUDGET_EXHAUSTED',
          budget.degraded
            ? 'The write budget cannot be checked, so the write is refused (ADR-BE-45 guard 6).'
            : `${target.entryKey} "${input.operation}" has spent its ${bounded.maxPerHour}-an-hour budget.`,
          budget.degraded
            ? 'The Redis store is unreachable; writes fail closed.'
            : `Retry in ${budget.retryAfterSeconds}s, or raise the budget on the grant.`,
        );
      }
    }

    let response: Response;
    try {
      const sent = bounded?.body ?? input.body;
      response = await productFetch(`${target.origin}${path}${input.query}`, {
        method,
        redirect: 'manual',
        headers: {
          host: target.publicHost,
          // The edge terminates TLS; the scheme only survives in this header, and a session
          // credential minted under it is ignored when a later call omits it.
          'x-forwarded-proto': target.forwardedProto,
          accept: input.accept ?? 'application/json',
          ...(input.contentType === null ? {} : { 'content-type': input.contentType }),
          ...auth,
        },
        ...(sent === null ? {} : { body: sent }),
        signal: AbortSignal.timeout(this.config.SEAMNEX_EGRESS_TIMEOUT_MS),
      });
    } catch (error) {
      return refuse(
        502,
        'PRODUCT_UNREACHABLE',
        `${target.entryKey} could not be called: ${messageOf(error)}`,
        'Check that the product is running and that the instance network is attached.',
      );
    }

    const body = Buffer.from(await response.arrayBuffer());
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (!HOP_HEADERS.has(name.toLowerCase())) headers[name] = value;
    });
    /*
     * The payload decides the label, not the product's header (FR-5.5).
     *
     * OpenProject answers `application/hal+json`, and n8n's HTTP node only auto-parses
     * `application/json`: the compiled workflow received `{ data: "<json string>" }` instead of the
     * collection, so every `$json.<path>` mapping resolved to nothing and the *target* product
     * refused the empty body — a failure that reads as the target's fault. The bytes are untouched;
     * only a label that a JSON-parsable body already deserves is corrected. Anything that does not
     * parse keeps the product's own content type, so text and binary answers stay as they were.
     */
    if (body.length > 0 && isJsonBody(body) && !isJsonLabel(headers['content-type'])) {
      headers['content-type'] = 'application/json; charset=utf-8';
    }

    await this.record(
      input,
      response.status,
      response.ok ? null : 'PRODUCT_REJECTED',
      Date.now() - started,
      bodyDigest(bounded?.body ?? input.body),
    );
    return { status: response.status, headers, body: body.length === 0 ? null : body };
  }

  /**
   * FR-5.5 — the fields one operation accepts, read from the product itself.
   *
   * This is the only place a product credential is combined with authoring: the caller is an
   * authenticated author in `m13`, the credential never leaves this process, and the answer is a list
   * of names and types — no raw payload, no headers, no product URL.
   *
   * A product that cannot describe its schema (`unsupported`) and a product that does not answer
   * (`unavailable`) are both ordinary answers. Turning them into errors would block authoring for a
   * reason the author cannot fix, so the caller caches the verdict and the console falls back to
   * manual entry.
   */
  async discoverFields(input: FieldDiscoveryRequest): Promise<FieldDiscoveryResult> {
    const target = await this.target(input.instanceId);
    if (target === null) {
      return {
        status: 'unavailable',
        detail: 'The product is not deployed, so its field list cannot be read.',
      };
    }
    if (target.entryKey !== input.entryKey) {
      return {
        status: 'unavailable',
        detail: 'The deployed product no longer matches the catalog entry this node names.',
      };
    }
    const adapter = adapterFor(target.entryKey);
    if (adapter === null) {
      return {
        status: 'unsupported',
        detail: `${target.entryKey} has no field-schema adapter, so field names are not validated.`,
      };
    }
    if (!adapter.supports(input.operation)) {
      return { status: 'unsupported', detail: adapter.unsupportedDetail };
    }

    await ensureInstanceJoined(this.docker, this.config, this.logger, this.joined, target.slug);

    let auth: Record<string, string>;
    try {
      auth = await this.authHeaders(target);
    } catch (error) {
      return {
        status: 'unavailable',
        detail: `The platform could not authenticate to ${target.entryKey}: ${messageOf(error)}`,
      };
    }

    let response: Response;
    try {
      response = await productFetch(`${target.origin}${adapter.path}`, {
        method: adapter.method,
        redirect: 'manual',
        headers: {
          host: target.publicHost,
          'x-forwarded-proto': target.forwardedProto,
          accept: 'application/json',
          ...(adapter.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...auth,
        },
        ...(adapter.method === 'POST' ? { body: '{}' } : {}),
        signal: AbortSignal.timeout(this.config.SEAMNEX_EGRESS_TIMEOUT_MS),
      });
    } catch (error) {
      return {
        status: 'unavailable',
        detail: `${target.entryKey} could not be reached to read its fields: ${messageOf(error)}`,
      };
    }
    if (!response.ok) {
      // The status only: a product body can echo a credential-free but still internal error.
      return {
        status: 'unavailable',
        detail: `${target.entryKey} answered ${response.status} when asked for its field schema.`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        status: 'unavailable',
        detail: `${target.entryKey} answered with a body that is not JSON.`,
      };
    }
    try {
      const fields = adapter.extract(payload, input.operation);
      if (fields.length === 0) {
        return { status: 'unsupported', detail: adapter.unsupportedDetail };
      }
      return { status: 'available', fields };
    } catch (error) {
      return {
        status: 'unavailable',
        detail: `The field schema of ${target.entryKey} could not be read: ${messageOf(error)}`,
      };
    }
  }

  /**
   * ADR-BE-45 guard 3 — ask the product whether this write already happened.
   *
   * Three answers, and the third is the one that matters: `unavailable` is a refusal, never a
   * fall-through. A lookup that cannot answer must not become a create, because the retry this guard
   * exists for would then duplicate the record it was meant to find.
   */
  private async lookupExisting(
    target: Target,
    write: NonNullable<ReturnType<typeof parseWriteDescriptor>>,
    body: Buffer,
    auth: Record<string, string>,
  ): Promise<
    | { readonly kind: 'absent' }
    | { readonly kind: 'found'; readonly id: string | number }
    | { readonly kind: 'unavailable'; readonly detail: string }
  > {
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    const query = substituteLookup(write.naturalKey, parsed);
    if (query === null) {
      return {
        kind: 'unavailable',
        detail: `${target.entryKey} declares a natural key that references a field this write does not carry.`,
      };
    }

    let response: Response;
    try {
      response = await productFetch(
        `${target.origin}${write.naturalKey.lookupPath}${query === '' ? '' : `?${query}`}`,
        {
          method: 'GET',
          redirect: 'manual',
          headers: {
            host: target.publicHost,
            'x-forwarded-proto': target.forwardedProto,
            accept: 'application/json',
            ...auth,
          },
          signal: AbortSignal.timeout(this.config.SEAMNEX_EGRESS_TIMEOUT_MS),
        },
      );
    } catch (error) {
      return {
        kind: 'unavailable',
        detail: `${target.entryKey} could not be asked whether the record exists: ${messageOf(error)}`,
      };
    }
    if (!response.ok) {
      return {
        kind: 'unavailable',
        detail: `${target.entryKey} answered ${response.status} to the natural-key lookup.`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        kind: 'unavailable',
        detail: `${target.entryKey} answered the natural-key lookup with a body that is not JSON.`,
      };
    }
    const found = resolveFoundPath(payload, write.naturalKey.foundPath);
    // A lookup that answers `null`/`[]` is an absence; anything non-scalar is a shape the descriptor
    // did not describe, and treating it as an id would write nonsense into the downstream item.
    if (typeof found === 'string' || typeof found === 'number') return { kind: 'found', id: found };
    return { kind: 'absent' };
  }

  /**
   * ADR-BE-45 guard 6 — the hourly ceiling, on the store that already holds every other counter.
   *
   * The identity is `workflow:instance:operation`, so one workflow cannot spend another's budget and
   * a loop bug becomes a bounded number of records rather than an outage. Fail closed: an unreadable
   * counter is not permission to write.
   */
  private async consumeWriteBudget(
    workflowId: string,
    instanceId: string,
    operation: string,
    limit: number,
  ): Promise<RateLimitDecision> {
    this.writeBudget ??= createRateLimiter(
      this.redis,
      (error) => this.logger.warn(`write budget counter failed: ${messageOf(error)}`),
      { failClosed: true },
    );
    return this.writeBudget.consume(
      'workflow-write',
      `${workflowId}:${instanceId}:${operation}`,
      limit,
      3_600,
    );
  }

  /** Why a create was not repeated: the product already held the record this workflow made. */
  private async reused(
    input: EgressRequest,
    entryKey: string,
    instanceId: string,
    id: string | number,
    body: Buffer,
  ): Promise<void> {
    try {
      await this.audit.append({
        action: 'workflow.write.reused',
        actorType: 'service',
        actorId: 'broker-proxy',
        targetType: 'instance',
        targetId: entryKey,
        outcome: 'success',
        detail: {
          operation: input.operation,
          entryKey,
          instanceId,
          id: String(id),
          bodyHash: bodyDigest(body),
        },
      });
    } catch (error) {
      // The write already settled; failing it now would report the audit as the product's answer.
      this.logger.warn(`workflow.write.reused could not be audited: ${messageOf(error)}`);
    }
  }

  /** The product's recorded granularity, from the same resolver invariant 4 uses. */
  private async granularity(instanceId: string): Promise<'scoped' | 'account' | 'none'> {
    const result = await this.pool.query<{ granularity: string | null }>(
      `SELECT seamnex_effective_granularity($1) AS granularity`,
      [instanceId],
    );
    const value = result.rows[0]?.granularity;
    return value === 'scoped' || value === 'account' ? value : 'none';
  }

  /**
   * The product behind a token's instance, by the address the broker can actually dial.
   *
   * `internalOriginFor` is the instance-network alias (`http://orangehrm:80`); the published route is
   * only used for `Host`, because the product builds its responses from the name a browser uses.
   */
  private async target(instanceId: string): Promise<Target | null> {
    const result = await this.pool.query<{
      instance_id: string;
      entry_key: string;
      slug: string;
      payload: Record<string, unknown>;
      host: string | null;
      operations: unknown;
    }>(
      `SELECT i.id AS instance_id, i.entry_key, i.slug, i.payload, r.host,
              s.payload->'operations' AS operations
         FROM instance i
         LEFT JOIN instance_route r ON r.instance_id = i.id AND r.published AND NOT r.gated
         LEFT JOIN registry_snapshot s ON s.instance_id = i.id
        WHERE i.id = $1 AND i.deleted_at IS NULL
        LIMIT 1`,
      [instanceId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    const origin = internalOriginFor(row.slug, row.payload);
    if (origin === null) return null;
    return {
      instanceId: row.instance_id,
      entryKey: row.entry_key,
      slug: row.slug,
      origin,
      publicHost:
        row.host === null ? row.slug : new URL(publicOriginFor(this.config, row.host)).host,
      forwardedProto: this.config.SEAMNEX_PRODUCT_URL_SCHEME,
      operations: Array.isArray(row.operations) ? (row.operations as OperationSpec[]) : [],
    };
  }

  /** The credential headers for one product, fetched at call time and never cached beyond a session. */
  private async authHeaders(target: Target): Promise<Record<string, string>> {
    const strategy = EGRESS_AUTH[target.entryKey];
    if (strategy === undefined) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: `${target.entryKey} declares no egress credential, so the broker will not call it.`,
        remediation:
          'Add the product to EGRESS_AUTH, or record that it exposes no machine credential.',
      });
    }
    switch (strategy.kind) {
      case 'bearer': {
        const token = await this.instanceSecret(target.instanceId, strategy.tokenSecret);
        return { authorization: `Bearer ${token}` };
      }
      case 'basic': {
        /*
         * A product whose administrator login name is fixed (`admin`, `Administrator`) declares it
         * here; one whose login name is per-instance configuration (Mautic) names the variable, so a
         * deployment that changed it does not fail with a bare `401` the run panel cannot explain.
         */
        const username =
          'username' in strategy
            ? strategy.username
            : await this.instanceVariable(target.instanceId, strategy.usernameVariable);
        const password = await this.instanceSecret(target.instanceId, strategy.passwordSecret);
        return {
          authorization: `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`,
        };
      }
      case 'session': {
        if (strategy.login === 'metabase') {
          return this.metabaseSession(target, strategy.usernameSecret, strategy.passwordSecret);
        }
        const username = await this.instanceVariable(target.instanceId, strategy.usernameVariable);
        const password = await this.instanceSecret(target.instanceId, strategy.passwordSecret);
        const cookie = await this.orangeHrmSession(
          target.origin,
          publicOriginFor(this.config, target.publicHost),
          username,
          password,
        );
        return { cookie };
      }
    }
  }

  /**
   * The administrator session OrangeHRM's API accepts, cached for `SESSION_TTL_MS`.
   *
   * The same login driver the sign-in relay uses drives it, so a changed form, a forced password
   * change or a refused credential is reported the same way it is to a person.
   */
  private async orangeHrmSession(
    origin: string,
    publicOrigin: string,
    username: string,
    password: string,
  ): Promise<string> {
    const cached = this.sessions.get(origin);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.cookie;

    const result = await orangeHrmLogin.signIn(
      { origin, publicOrigin, username, credential: password },
      { timeoutMs: this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS },
    );
    if (!result.ok) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: `OrangeHRM refused the platform's administrator sign-in (${result.reason}): ${result.detail}`,
        remediation: 'Check ORANGEHRM_ADMIN_USERNAME / ORANGEHRM_ADMIN_PASSWORD for this instance.',
      });
    }
    // The driver emits the product's full `Set-Cookie` values; a request carries `name=value` only.
    const cookie = result.cookies
      .map((value) => value.split(';')[0] ?? '')
      .filter((pair) => pair.length > 0)
      .join('; ');
    this.sessions.set(origin, { cookie, expiresAt: Date.now() + SESSION_TTL_MS });
    return cookie;
  }

  /**
   * The Metabase session the API accepts, minted from the administrator login pair.
   *
   * `POST /api/session` answers `{"id":"…"}` and that id travels in `X-Metabase-Session` on every
   * later call. The open-source edition issues no API keys — they are a Pro/Enterprise feature — so
   * a session is the only credential shape it has, and the administrator that mints it is created
   * through the product's `/setup` after the deployment, never by an environment variable.
   *
   * Cached for `SESSION_TTL_MS` like the OrangeHRM cookie: a restart or a password change
   * invalidates it, and the sign-in is retried on the next call rather than failing the run.
   */
  private async metabaseSession(
    target: Target,
    usernameSecret: string,
    passwordSecret: string,
  ): Promise<Record<string, string>> {
    const cached = this.metabaseSessions.get(target.origin);
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return { 'x-metabase-session': cached.id };
    }

    const username = await this.instanceSecret(target.instanceId, usernameSecret);
    const password = await this.instanceSecret(target.instanceId, passwordSecret);

    let response: Response;
    try {
      response = await productFetch(`${target.origin}/api/session`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          host: target.publicHost,
          'x-forwarded-proto': target.forwardedProto,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS),
      });
    } catch (error) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: `Metabase could not be reached to sign the platform in: ${messageOf(error)}`,
        remediation: 'Check that the product is running and that the instance network is attached.',
      });
    }
    if (!response.ok) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: `Metabase refused the platform's administrator sign-in (${response.status}).`,
        remediation: `Check ${usernameSecret} / ${passwordSecret} for this instance.`,
      });
    }

    const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
    const id = typeof body?.id === 'string' ? body.id : null;
    if (id === null) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: 'Metabase answered the sign-in without a session id.',
        remediation: 'Confirm the deployment finished its schema migration, then re-run.',
      });
    }
    this.metabaseSessions.set(target.origin, { id, expiresAt: Date.now() + SESSION_TTL_MS });
    return { 'x-metabase-session': id };
  }

  private async instanceSecret(instanceId: string, name: string): Promise<string> {
    const found = await this.secrets.find('instance', instanceId, name);
    if (found === null) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: `The instance has no ${name} secret, so the broker cannot authenticate.`,
        remediation: `Set ${name} on the instance, then re-run.`,
      });
    }
    return this.secrets.open(found.id, `workflow egress to ${instanceId}`, {
      scope: 'instance',
      ownerId: instanceId,
    });
  }

  private async instanceVariable(instanceId: string, name: string): Promise<string> {
    /*
     * `instance_env_value` holds `var_name` and `value_enc`, and a `secret`-sourced row keeps no
     * value there at all — that is what `secret_ref` is for. The previous query selected `name` and
     * `value`, columns this table has never had, so every product whose egress signs in with a
     * variable (`OrangeHRM`) failed at the driver with `42703` and surfaced as a 502 to the run panel.
     */
    const result = await this.pool.query<{ value_enc: Buffer | null }>(
      `SELECT value_enc FROM instance_env_value
        WHERE instance_id = $1 AND var_name = $2 AND source <> 'secret'
        LIMIT 1`,
      [instanceId, name],
    );
    const value = result.rows[0]?.value_enc?.toString('utf8');
    if (value === undefined || value.length === 0) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 502,
        detail: `The instance has no ${name} variable, so the broker cannot authenticate.`,
        remediation: `Set ${name} on the instance, then re-run.`,
      });
    }
    return value;
  }

  /**
   * One audit row per brokered call.
   *
   * The detail names the product, the operation and the outcome — never the token, the credential or
   * the payload. A refused call is audited too: "the run failed" without this row cannot say whether
   * the platform refused it or the product did.
   */
  private async record(
    input: EgressRequest,
    status: number,
    code: string | null,
    durationMs: number,
    bodyHash: string | null = bodyDigest(input.body),
  ): Promise<void> {
    try {
      await this.audit.append({
        action: 'workflow.egress',
        actorType: 'service',
        actorId: 'broker-proxy',
        targetType: 'instance',
        targetId: input.entryKey,
        outcome: code === null && status < 400 ? 'success' : 'failure',
        detail: {
          operation: input.operation,
          method: input.method.toUpperCase(),
          status,
          ...(code === null ? {} : { code }),
          ...(bodyHash === null ? {} : { bodyHash }),
          durationMs,
        },
      });
    } catch (error) {
      // The call already happened; failing it now would report the audit as the product's answer.
      this.logger.warn(`workflow.egress could not be audited: ${messageOf(error)}`);
    }
  }
}

function problem(
  status: number,
  code: string,
  detail: string,
  remediation?: string,
): EgressResponse {
  const body = Buffer.from(
    JSON.stringify({ code, detail, ...(remediation === undefined ? {} : { remediation }) }),
    'utf8',
  );
  return {
    status,
    headers: { 'content-type': 'application/problem+json' },
    body,
  };
}

/** A successful answer the platform produced itself, not one relayed from the product. */
function json(status: number, payload: unknown): EgressResponse {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: Buffer.from(JSON.stringify(payload), 'utf8'),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether the product already called this body what n8n parses; a charset parameter is kept as sent. */
function isJsonLabel(contentType: string | undefined): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

/** Whether these bytes are a JSON document — the only question the relay has to ask before relabelling. */
function isJsonBody(body: Buffer): boolean {
  try {
    JSON.parse(body.toString('utf8'));
    return true;
  } catch {
    return false;
  }
}
