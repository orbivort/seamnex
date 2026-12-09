import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  cronExpressionProblem,
  defaultValueProblem,
  isCredentialGranularity,
  isMappingTransform,
  mappedValueExpression,
  normaliseTransform,
  transformNames,
  resolvesPath,
  WORKFLOW_EXPORT_API_VERSION,
  workflowIneligibilityReason,
  writeIneligibilityReason,
} from '@seamnex/domain';
import type {
  CredentialGranularity,
  CredentialScope,
  FieldDescriptor,
  FieldMapping,
  NodeFields,
  NodeSample,
  ValidationIssue,
  Workflow,
  WorkflowExport,
  WorkflowImportRequest,
  WorkflowNode,
  WorkflowNodeCreateRequest,
  WorkflowNodePatchRequest,
  WorkflowRun,
  WorkflowTrigger,
  WorkflowTriggerUpdate,
} from '@seamnex/domain';
import type { Pool } from 'pg';
import { withTransaction } from '@seamnex/db';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/config';
import { PG_POOL } from '../../database/database.module';
import { AppError, isAppError } from '../../common/problem/app-error';
import { egressAuthMissing } from '../../common/workflow/egress-auth';
import {
  parseWriteDescriptor,
  writeDescriptorDigest,
} from '../../common/workflow/write-descriptor';
import { AUDIT_SERVICE, type AuditService } from '../m17-audit/audit.contract';
import {
  CREDENTIAL_BROKER_SERVICE,
  type CredentialBrokerService,
} from '../m14-credential-broker/credential-broker.contract';
import { N8nClient } from './n8n.client';
import { FieldDiscoveryService } from './field-discovery.service';
import { snapshotKey } from './field-snapshot.repository';
import { WorkflowSampleService } from './sample.service';
import {
  WORKFLOW_AUTHORITY,
  type WorkflowAuthority,
  type WorkflowAuthorityEvidence,
} from './workflow-authority.contract';
import { resolveEgressInstance } from './egress-instance';
import {
  formatIrHash,
  mappingsFor,
  normaliseDescription,
  ownerName,
} from './workflow.representation';

/** Matches the broker's own ceiling: an active version's credential lives 90 days. */
const NINETY_DAYS = 90 * 24 * 60 * 60;

/**
 * NFR-4.14 — how many workflows one rotation pass may re-issue.
 *
 * Each rotation is a mint, an n8n credential, a push and a commit, so the batch is small on purpose:
 * the pass runs hourly, the lead window is a week, and a bounded batch keeps one slow product from
 * turning a scheduler tick into a multi-minute operation.
 */
const ROTATION_BATCH = 10;

type Ir = {
  trigger: WorkflowTrigger;
  nodes: WorkflowNode[];
  edges: { id: string; source: string; target: string; mappings: FieldMapping[] }[];
};

type WorkflowRow = {
  id: string;
  name: string;
  description: string | null;
  owner_idp_id: string;
  owner_username: string | null;
  owner_display_name: string | null;
  state: Workflow['state'];
  current_version_id: string | null;
  write_targets: string[];
  created_at: Date;
  updated_at: Date;
};

type VersionRow = {
  id: string;
  workflow_id: string;
  version: number;
  ir: Ir;
  ir_hash: string;
  compiled_n8n_id: string | null;
  /** n8n credential id per entry key, created by the activation that compiled this version. */
  n8n_credentials: Record<string, string>;
  /** `null` means no validation pass has run against this version — not "zero issues". */
  validated_at: Date | null;
  validation_issues: ValidationIssue[] | null;
};

/** The outcome of one pass, as it is persisted and as `POST /workflows/:id/validate` answers it. */
type ValidationPass = { issues: ValidationIssue[]; checkedAt: Date };

/**
 * Who a run is attributed to. A run is started either by a person or by a signed delivery, and the
 * audit trail has to say which: an `actorType: 'user'` row naming `trigger:<endpoint>` would claim a
 * human did something no human did.
 */
type RunActor = { readonly type: 'user' | 'service'; readonly id: string };

/**
 * A discovered operation, reduced to what the draft needs: the id the IR stores and the label the
 * canvas shows. `mode` decides which node may take it — a read op cannot bind a write node.
 */
type DiscoveredOperation = { id: string; label: string; mode: 'read' | 'write' };

/**
 * One operation as the registry snapshot carries it.
 *
 * `write` is the descriptor a bounded write is validated against (ADR-BE-45); it is `unknown` here
 * because this module only hands it to the digest helper, which parses it.
 */
type PublishedOperation = {
  readonly path: string | null;
  readonly method: string | null;
  readonly mode: string | null;
  readonly write: unknown;
};

/** One product a version touches, and the scope the two sides agree on at activation. */
type EgressProduct = {
  readonly entryKey: string;
  readonly instanceId: string;
  readonly operations: string[];
  readonly mode: 'read' | 'write';
};

/**
 * 4E.1/4E.2 - authoring and validation over the versioned IR.
 *
 * The IR lives in `workflow_version.ir`; every authoring edit writes a **new version** rather than
 * mutating the live one, so an active workflow cannot be changed underneath a running execution
 * (FR-5.1). `ir_hash` is the content address and its unique constraint is what makes a duplicate
 * edit cheap instead of noisy.
 */
@Injectable()
export class WorkflowAuthoringService {
  private readonly logger = new Logger('workflow-credentials');

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(AUDIT_SERVICE) private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(N8nClient) private readonly n8n: N8nClient,
    @Inject(CREDENTIAL_BROKER_SERVICE) private readonly broker: CredentialBrokerService,
    /*
     * FR-5.9. Required, not optional: a deployment that forgets to provide it must fail to start
     * rather than serve a workflow authoring API with no write-target authority. The gate is called
     * from every mutating path below, and `mutate` is where node, mapping and trigger edits converge,
     * so there is one funnel rather than five.
     */
    @Inject(WORKFLOW_AUTHORITY) private readonly authority: WorkflowAuthority,
    /*
     * Both are optional so that a unit test can build the authoring service without a product or a
     * database behind the mapper. When absent, `fields()` refuses and validation simply skips the
     * unknown-target rule — it never reports an error it could not justify.
     */
    @Optional()
    @Inject(FieldDiscoveryService)
    private readonly discovery?: FieldDiscoveryService,
    @Optional()
    @Inject(WorkflowSampleService)
    private readonly samples?: WorkflowSampleService,
  ) {}

  async create(
    input: {
      name: string;
      description?: string;
      triggerType: WorkflowTrigger['type'];
      sourceInstanceId: string;
      targetInstanceId: string;
    },
    actorId: string,
  ): Promise<Workflow> {
    const source = await this.instanceLabel(input.sourceInstanceId);
    const target = await this.instanceLabel(input.targetInstanceId);
    /**
     * FR-5.3 / C-11 — the target refusal is decided **after** the operations are read, because
     * ADR-BE-45 makes the verdict a property of the operation rather than the product: an `account`
     * product with no granted write operation is refused for a different reason than one with a
     * grant, and the author needs the sentence that names the fix.
     *
     * The same rule for the source, which this path used to accept unconditionally: a product with
     * no credential at all cannot be read either, so the draft's first node could never be executed.
     * The console filters the picker by `workflowEligible`; the API has to refuse it as well, because
     * the picker is not the only caller.
     */
    const readRefusal = workflowIneligibilityReason(source.granularity);
    if (readRefusal !== null) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `${source.product} cannot be a source: ${readRefusal}`,
        fieldErrors: [
          { field: 'sourceInstanceId', code: 'workflow_ineligible', message: readRefusal },
        ],
        remediation: 'Choose a product the platform can obtain a brokered credential for.',
      });
    }
    /**
     * FR-5.2: the draft is composed from **discovered** operations, so the first read operation of
     * the source and the first write operation of the target are bound here.
     *
     * Leaving `operation` null (which this path used to do) made every draft authored from the
     * console structurally invalid: the validator answered `UNBOUND_NODE` for both nodes, and the
     * only endpoint that can bind an operation (`PATCH /workflows/:id/nodes/:nodeId`) has no screen.
     * A draft that cannot be repaired from the UI is not a draft, it is a dead end.
     *
     * An instance whose registry entry exposes no operation of the required mode keeps `null`, so the
     * validator still reports `UNBOUND_NODE` with its remediation instead of the platform inventing a
     * binding that the registry never published.
     */
    const [sourceOperations, targetOperations] = await Promise.all([
      this.discoveredOperations(input.sourceInstanceId),
      this.discoveredOperations(input.targetInstanceId),
    ]);
    /*
     * ADR-BE-45 — the draft can only bind an operation the platform may actually write. For `scoped`
     * that is any write operation (the product bounds it); for `account` it is only an operation the
     * domain owner has granted. Deciding it here is what stops an author building a workflow that is
     * guaranteed to be refused at validation, with an error that points at the credential instead of
     * the choice that made it impossible.
     */
    const writeCandidates = this.writableWriteOperations(
      targetOperations,
      target.granularity,
      target.granted,
    );
    if (writeCandidates.length === 0) {
      const detail =
        target.granularity === 'none'
          ? (writeIneligibilityReason('none') ?? 'No write credential can be brokered.')
          : target.granularity === 'account' && target.granted.length === 0
            ? (writeIneligibilityReason('account') ?? 'No write operation has been granted.')
            : `${target.product} publishes no write operation the platform may perform.`;
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `${target.product} cannot be a write target: ${detail}`,
        fieldErrors: [{ field: 'targetInstanceId', code: 'write_ineligible', message: detail }],
        remediation:
          'Choose a write-eligible target, ask the domain owner to grant the operation (ADR-BE-45), or make the node read-only.',
      });
    }
    const ir: Ir = {
      trigger: triggerFor(input.triggerType),
      nodes: [
        node({
          instanceId: input.sourceInstanceId,
          kind: 'trigger',
          product: source.product,
          entryKey: source.entryKey,
          mode: 'read',
          operation: sourceOperations.find((operation) => operation.mode === 'read') ?? null,
        }),
        node({
          instanceId: input.targetInstanceId,
          kind: 'action',
          product: target.product,
          entryKey: target.entryKey,
          mode: 'write',
          operation: writeCandidates[0] ?? null,
        }),
      ],
      edges: [],
    };
    ir.edges.push({
      id: randomUUID(),
      source: ir.nodes[0]?.id ?? '',
      target: ir.nodes[1]?.id ?? '',
      mappings: [],
    });

    /**
     * FR-5.9 / AC-26 — authority is decided by the **write** target, and before the row exists: an
     * R3 naming another domain's product gets a refusal that says which target and which authority,
     * not a draft they can never activate.
     */
    const authority = await this.authority.assertPermitted({
      actorId,
      action: 'create',
      policyKey: 'workflow.author',
      instanceIds: [input.targetInstanceId],
    });

    const workflowId = await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const created = await tx.query<{ id: string }>(
        // `NULL`, never `''`: an empty string is not a description, and storing one made every later
        // read fail the `min(1)` rule of the shared schema (a `500` on the whole workflow list).
        `INSERT INTO workflow (name, description, owner_idp_id, state, write_targets)
         VALUES ($1, $2, $3, 'draft', $4) RETURNING id`,
        [input.name, emptyToNull(input.description), actorId, [target.entryKey]],
      );
      const id = created.rows[0]?.id;
      if (id === undefined) throw internal('The workflow row was not created.');
      await this.insertVersion(tx, id, ir, actorId);
      await this.audit.append(
        {
          action: 'workflow.created',
          actorType: 'user',
          actorId,
          targetType: 'workflow',
          targetId: id,
          outcome: 'success',
          detail: { name: input.name, ...authorityDetail(authority) },
        },
        tx,
      );
      return id;
    });
    return this.load(workflowId);
  }

  async importDocument(request: WorkflowImportRequest, actorId: string): Promise<Workflow> {
    const document = request.document as WorkflowExport;
    /**
     * The document version is checked here, not only in the consuming screen: `export` writes
     * `seamnex.workflow/v1`, and an older/newer document must be refused with a field error rather than
     * imported on the assumption that its node shape still parses.
     */
    if (document.apiVersion !== WORKFLOW_EXPORT_API_VERSION) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `Expected apiVersion ${WORKFLOW_EXPORT_API_VERSION}, received ${String(document.apiVersion)}.`,
        fieldErrors: [
          {
            field: 'document.apiVersion',
            code: 'unsupported',
            message: `Only ${WORKFLOW_EXPORT_API_VERSION} is accepted.`,
          },
        ],
        remediation:
          'Re-export the workflow from a platform build that supports this document version.',
      });
    }
    const source = document.workflow;
    const ir: Ir = { trigger: source.trigger, nodes: source.nodes, edges: source.edges };
    /**
     * FR-5.9: an import is a create with the targets already written down, so the same rule applies
     * to the document's own list before the row exists. Otherwise the way to get a cross-domain
     * definition into the platform would be to export it elsewhere and import it here.
     */
    const authority = await this.authority.assertPermitted({
      actorId,
      action: 'import',
      policyKey: 'workflow.author',
      entryKeys: source.writeTargets.map((target) => target.entryKey),
    });
    const workflowId = await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const created = await tx.query<{ id: string }>(
        `INSERT INTO workflow (name, description, owner_idp_id, state, write_targets)
         VALUES ($1, $2, $3, 'disabled', $4) RETURNING id`,
        [
          `${source.name} (imported)`,
          emptyToNull(source.description),
          actorId,
          source.writeTargets.map((target) => target.entryKey),
        ],
      );
      const id = created.rows[0]?.id;
      if (id === undefined) throw internal('The imported workflow was not created.');
      await this.insertVersion(tx, id, ir, actorId);
      await this.audit.append(
        {
          action: 'workflow.imported',
          actorType: 'user',
          actorId,
          targetType: 'workflow',
          targetId: id,
          outcome: 'success',
          detail: { irHash: document.irHash, ...authorityDetail(authority) },
        },
        tx,
      );
      return id;
    });
    return this.load(workflowId);
  }

  async addNode(
    workflowId: string,
    request: WorkflowNodeCreateRequest,
    actorId: string,
  ): Promise<Workflow> {
    return this.mutate(workflowId, actorId, 'workflow.node.added', (ir) => {
      const existing = ir.nodes.some((entry) => entry.id === request.node.id);
      if (existing) {
        throw new AppError({
          code: 'CONFLICT',
          status: 409,
          detail: `Node ${request.node.id} already exists.`,
        });
      }
      ir.nodes.push(request.node);
      if (request.connectFrom !== null && request.connectFrom !== undefined) {
        if (!ir.nodes.some((entry) => entry.id === request.connectFrom)) {
          throw new AppError({
            code: 'VALIDATION_FAILED',
            status: 422,
            detail: `Node ${request.connectFrom} does not exist.`,
          });
        }
        ir.edges.push({
          id: randomUUID(),
          source: request.connectFrom,
          target: request.node.id,
          mappings: [],
        });
      }
    });
  }

  async patchNode(
    workflowId: string,
    nodeId: string,
    patch: WorkflowNodePatchRequest,
    actorId: string,
  ): Promise<Workflow> {
    return this.mutate(workflowId, actorId, 'workflow.node.updated', (ir) => {
      const target = ir.nodes.find((entry) => entry.id === nodeId);
      if (target === undefined) throw nodeNotFound(nodeId);
      Object.assign(target, compact(patch));
    });
  }

  async removeNode(workflowId: string, nodeId: string, actorId: string): Promise<Workflow> {
    return this.mutate(workflowId, actorId, 'workflow.node.removed', (ir) => {
      const before = ir.nodes.length;
      ir.nodes = ir.nodes.filter((entry) => entry.id !== nodeId);
      if (ir.nodes.length === before) throw nodeNotFound(nodeId);
      // Edges that referenced the node cannot survive it: an edge to nothing is not a graph.
      ir.edges = ir.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId);
    });
  }

  async setMappings(
    workflowId: string,
    nodeId: string,
    mappings: FieldMapping[],
    actorId: string,
  ): Promise<Workflow> {
    return this.mutate(workflowId, actorId, 'workflow.mappings.updated', (ir) => {
      if (!ir.nodes.some((entry) => entry.id === nodeId)) throw nodeNotFound(nodeId);
      /*
       * A mapping describes what one node receives, so a node with an inbound edge files it there
       * — that is the edge `mappingsFor` reads. Only a source node, which has no inbound edge,
       * keeps them on itself. Falling back to the *outbound* edge made a source node's edit
       * overwrite the fields of the node downstream of it, silently, because both landed on the
       * same edge.
       */
      const inbound = ir.edges.find((entry) => entry.target === nodeId);
      if (inbound !== undefined) {
        inbound.mappings = mappings;
        return;
      }
      const nodeEntry = ir.nodes.find((entry) => entry.id === nodeId);
      if (nodeEntry !== undefined) nodeEntry.mappings = mappings;
    });
  }

  /**
   * FR-5.5 — the fields the node's operation accepts.
   *
   * The node does not carry an instance id, and it never needed one: the instance is resolved from
   * the entry key and the node's mode, exactly as the egress plan does at compile time. That keeps
   * the IR unchanged and means discovery answers for the product the run will actually call.
   */
  async fields(
    workflowId: string,
    nodeId: string,
    options: { refresh: boolean },
    actorId: string,
  ): Promise<NodeFields> {
    const version = await this.currentVersion(workflowId);
    const node = version.ir.nodes.find((entry) => entry.id === nodeId);
    if (node === undefined) throw nodeNotFound(nodeId);
    if (this.discovery === undefined) {
      throw internal('Field discovery is not configured in this process.');
    }
    if (node.operation === null || node.entryKey === null) {
      return {
        nodeId,
        entryKey: node.entryKey,
        operation: node.operation,
        status: 'unsupported',
        fields: [],
        fetchedAt: null,
        detail: 'Bind an operation to this node before its fields can be read.',
      };
    }

    /*
     * A node whose product is not deployed (or whose credential cannot be brokered) is the ordinary
     * state of an imported or legacy definition, and the mapper still has to open: manual entry is
     * the documented fallback. Throwing here answered `422` where the drawer expected a field list,
     * so the one screen built to explain the degradation was the screen that could not load.
     */
    let instanceId: string;
    try {
      instanceId = await this.egressInstance(node.entryKey, node.mode);
    } catch (error) {
      return {
        nodeId,
        entryKey: node.entryKey,
        operation: node.operation,
        status: 'unavailable',
        fields: [],
        fetchedAt: null,
        detail: isAppError(error)
          ? [error.detail, error.remediation].filter((part) => part !== undefined).join(' ')
          : errorMessage(error),
      };
    }
    /*
     * `snapshot` re-reads the product once the answer is older than the TTL, so an `available` row
     * that comes back from here was just produced or is still inside the window. That is why the
     * answer carries no "stale" verdict: the alternative — serving yesterday's list and marking it —
     * would make validation refuse a field the product added this morning.
     */
    const row = await this.discovery.snapshot(
      { instanceId, entryKey: node.entryKey, operation: node.operation },
      { refresh: options.refresh, actorId },
    );
    return {
      nodeId,
      entryKey: node.entryKey,
      operation: node.operation,
      status: row.status,
      fields: fieldsOf(row.fields),
      fetchedAt: row.fetched_at.toISOString(),
      detail: row.detail,
    };
  }

  /** FR-5.5 — the redacted item this node last received, resolved to its inbound source. */
  async sample(workflowId: string, nodeId: string, actorId: string): Promise<NodeSample> {
    if (this.samples === undefined) {
      throw internal('Run samples are not configured in this process.');
    }
    return this.samples.latest(workflowId, nodeId, actorId);
  }

  async setTrigger(
    workflowId: string,
    update: WorkflowTriggerUpdate,
    actorId: string,
  ): Promise<Workflow> {
    return this.mutate(workflowId, actorId, 'workflow.trigger.updated', (ir) => {
      ir.trigger = {
        type: update.type,
        label: triggerLabel(update),
        config: triggerConfig(update),
        timezone: update.timezone ?? null,
        ...(update.cron === undefined ? {} : { cron: update.cron }),
        ...(update.minimumIntervalMinutes === undefined
          ? {}
          : { minimumIntervalMinutes: update.minimumIntervalMinutes }),
      };
    });
  }

  /** `POST /workflows/:id/:action` - validate, activate, disable, duplicate or run now. */
  async action(
    workflowId: string,
    action: string,
    actorId: string,
    /** The caller's `Idempotency-Key`; a run started twice with one key executes once. */
    idempotencyKey?: string,
  ): Promise<
    | { kind: 'validation'; value: ReturnType<typeof validationResult> }
    | { kind: 'workflow'; value: Workflow }
    | { kind: 'run'; value: WorkflowRun }
  > {
    const workflow = await this.load(workflowId);
    const version = await this.currentVersion(workflowId);

    if (action === 'validate') {
      const pass = await this.validate(workflow, version);
      return { kind: 'validation', value: validationResult(pass) };
    }

    if (action === 'activate') {
      const { issues } = await this.validate(workflow, version);
      const blocking = issues.filter((issue) => issue.severity === 'error');
      if (blocking.length > 0) {
        /*
         * FR-5.6: activation is blocked with actionable node errors, never silently downgraded.
         * The issues travel with the refusal: a count alone would name nothing, and the operator
         * reading the response — not the screen — has to be able to act on it.
         */
        throw new AppError({
          code: 'VALIDATION_FAILED',
          status: 422,
          detail: `The workflow has ${blocking.length} blocking issue(s).`,
          fieldErrors: blocking.map((issue) => ({
            field: issue.nodeId ?? 'workflow',
            code: issue.code,
            message: issue.message,
          })),
          remediation: 'Fix the node issues reported by validate, then activate again.',
        });
      }
      /**
       * Design §10.4 puts the mint between compile and push, and that order matters in both
       * directions: a credential without an n8n workflow is an orphan row, an activated n8n
       * workflow without a credential is a live definition that fails on its first egress.
       *
       * The adapter is checked first for the same reason. A missing key is the one failure we can
       * see before writing anything, and the refusal tells the operator nothing changed.
       */
      this.n8n.assertReady();
      /**
       * FR-5.9 — activation is where a definition starts acting, so authority is re-decided here
       * even though the authoring edits were gated: the grant that allowed the edit may have been
       * revoked since, and an imported definition arrives `disabled` precisely so that activating it
       * is a second, attributable act.
       */
      const authority = await this.authority.assertPermitted({
        actorId,
        action: 'activate',
        policyKey: 'workflow.author',
        workflowId,
        entryKeys: writeTargetsOf(version.ir),
      });
      /**
       * Resolved first, for the reason readiness is checked first: a node whose product publishes no
       * callable endpoint cannot run, and finding that out after minting would leave a live
       * credential behind for a definition that never went live. Each node's address is the broker,
       * built from its entry key and operation — never a product host and never a URL the author
       * typed (FR-5.2).
       */
      const plan = await this.egressPlan(version.ir);
      const tokens = await this.mintEgress(workflow, plan.products, version.id);
      const credentials = await this.issueCredentials(workflow, version, plan.products, tokens);
      const document = compile(
        workflow,
        version.ir,
        plan.addresses,
        credentials,
        this.retryPolicy(),
      );
      // The recorded id, when there is one, is what makes a re-activation an update rather than a
      // second n8n workflow; the name search only covers a definition that has never been pushed.
      const compiledId = await this.n8n.upsert(
        workflow.id,
        document,
        true,
        version.compiled_n8n_id,
      );
      /*
       * Two statements, one transaction. They used to be one parameterised string: `pool.query`
       * switches to the extended protocol whenever `values` is passed, and that protocol accepts
       * exactly one command per message — PostgreSQL rejected it with `42601`, so activation could
       * never succeed. Splitting them also lets the audit row join the same commit, which is what
       * keeps "compiled id recorded", "workflow active" and "it was recorded" from diverging.
       */
      await withTransaction(this.pool, async (tx) => {
        await this.audit.lockChain(tx);
        await tx.query(
          `UPDATE workflow_version SET compiled_n8n_id = $2, n8n_credentials = $3 WHERE id = $1`,
          [version.id, compiledId, JSON.stringify(Object.fromEntries(credentials))],
        );
        await tx.query(
          `UPDATE workflow SET state = 'active', updated_at = now(),
                  write_targets = $2 WHERE id = $1`,
          [workflowId, writeTargetsOf(version.ir)],
        );
        await this.audit.append(
          {
            action: 'workflow.activated',
            actorType: 'user',
            actorId,
            targetType: 'workflow',
            targetId: workflowId,
            outcome: 'success',
            detail: { version: version.version, ...authorityDetail(authority) },
          },
          tx,
        );
      });
      /*
       * Rotation: n8n exposes create and delete but never a mutation of a credential's value, so the
       * old rows are removed only now — after the push and the commit that repointed the definition.
       * A failure here leaves an orphan in n8n's store, which is harmless; it must not be reported as
       * a failed activation, because the workflow is live and its credential is the new one.
       */
      const live = new Set(credentials.values());
      for (const credentialId of Object.values(version.n8n_credentials ?? {})) {
        if (live.has(credentialId)) continue;
        await this.n8n.removeCredential(credentialId).catch(() => undefined);
      }
      return { kind: 'workflow', value: await this.load(workflowId) };
    }

    if (action === 'disable') {
      /*
       * Ending a schedule is a safety action: it must not be refused because n8n is unreachable.
       * But the local state must not then be reported as the whole truth either — the failure is
       * captured and written into the audit row, so "disabled" here means "disabled locally, n8n
       * unreachable" rather than a claim an operator cannot check.
       */
      /*
       * Requirements §5.2 lists enable/disable in the same row as run and replay, so it is gated
       * too — but note the asymmetry this is *not*: an unauthorised caller is refused, never
       * "allowed because stopping is safe". The safety action is `activate`'s opposite, and a
       * definition stopped by someone who does not own it is still an outage.
       */
      const authority = await this.authority.assertPermitted({
        actorId,
        action: 'disable',
        policyKey: 'workflow.author',
        workflowId,
        entryKeys: writeTargetsOf(version.ir),
      });
      const deactivation = await this.n8n
        .deactivate(workflow.id, version.compiled_n8n_id)
        .then(() => undefined)
        .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      await withTransaction(this.pool, async (tx) => {
        await this.audit.lockChain(tx);
        await tx.query(`UPDATE workflow SET state = 'disabled', updated_at = now() WHERE id = $1`, [
          workflowId,
        ]);
        await this.audit.append(
          {
            action: 'workflow.disabled',
            actorType: 'user',
            actorId,
            targetType: 'workflow',
            targetId: workflowId,
            outcome: deactivation === undefined ? 'success' : 'failure',
            detail:
              deactivation === undefined
                ? authorityDetail(authority)
                : {
                    n8nDeactivationFailed: deactivation,
                    localStateOnly: true,
                    ...authorityDetail(authority),
                  },
          },
          tx,
        );
      });
      return { kind: 'workflow', value: await this.load(workflowId) };
    }

    if (action === 'duplicate') {
      // A copy is a create with a definition attached, so it is gated like one: the write targets
      // travel with the IR, and the caller is about to own a second definition that writes to them.
      const authority = await this.authority.assertPermitted({
        actorId,
        action: 'duplicate',
        policyKey: 'workflow.author',
        workflowId,
        entryKeys: writeTargetsOf(version.ir),
      });
      const copy = await withTransaction(this.pool, async (tx) => {
        await this.audit.lockChain(tx);
        const created = await tx.query<{ id: string }>(
          `INSERT INTO workflow (name, description, owner_idp_id, state, write_targets)
           VALUES ($1, $2, $3, 'draft', $4) RETURNING id`,
          [`${workflow.name} (copy)`, workflow.description, actorId, writeTargetsOf(version.ir)],
        );
        const id = created.rows[0]?.id;
        if (id === undefined) throw internal('The copy was not created.');
        await this.insertVersion(tx, id, version.ir, actorId);
        // FR-5.9 — a duplicate is a change, and it left no audit row at all before this: the copy
        // existed with nothing recording who made it, from what, or under which elevation.
        await this.audit.append(
          {
            action: 'workflow.duplicated',
            actorType: 'user',
            actorId,
            targetType: 'workflow',
            targetId: id,
            outcome: 'success',
            detail: {
              sourceId: workflowId,
              version: version.version,
              ...authorityDetail(authority),
            },
          },
          tx,
        );
        return id;
      });
      return { kind: 'workflow', value: await this.load(copy) };
    }

    if (action === 'run') {
      if (workflow.state !== 'active' && workflow.state !== 'validated') {
        throw new AppError({
          code: 'STATE_CONFLICT',
          detail: `Workflow ${workflow.name} is ${workflow.state}; a run needs an active workflow.`,
          remediation: 'Activate the workflow, then run it.',
        });
      }
      /**
       * A run is an n8n execution, so both preconditions are checked **before** anything is
       * written. The previous version created the run unconditionally and answered `200` with
       * `state: "running"`, while nothing had been asked to execute: the run never finished, no
       * record moved between the products, and the one refusal that explained why — the missing
       * API key — was only ever reported by `activate`.
       */
      this.n8n.assertReady();
      if (version.compiled_n8n_id === null) {
        throw new AppError({
          code: 'STATE_CONFLICT',
          detail: `Workflow ${workflow.name} has no compiled n8n definition, so there is nothing to execute.`,
          remediation: 'Activate the workflow (which compiles and pushes it), then run it.',
        });
      }
      // FR-5.9: a manual run writes through the definition's targets, so it needs the authority a
      // change does. Checked before the run row exists, so a refused run leaves nothing behind.
      const authority = await this.authority.assertPermitted({
        actorId,
        action: 'run',
        policyKey: 'workflow.run',
        workflowId,
        entryKeys: writeTargetsOf(version.ir),
      });
      const run = await this.startRun(
        workflow,
        version,
        'manual',
        { type: 'user', id: actorId },
        null,
        idempotencyKey,
        authority.elevations,
      );
      return { kind: 'run', value: run };
    }

    throw new AppError({
      code: 'VALIDATION_FAILED',
      status: 422,
      detail: `Unknown workflow action "${action}".`,
      remediation: 'Use validate, activate, disable, duplicate or run.',
    });
  }

  /**
   * FR-5.4 / NFR-2.8: a signed delivery starts the workflow it is bound to.
   *
   * Two independent de-duplications protect this path. The delivery row is unique on
   * `(endpoint, delivery_id)`, so a retrying sender never gets past `accept()`; and the run's
   * idempotency key is derived from the same delivery id, so a process that dies between the two
   * steps produces one execution, not two. Neither can be substituted for the other: the first is
   * the sender's contract, the second is the platform's own crash safety.
   *
   * Deliberately **not** routed through `assertPermitted`: there is no human on this request, and
   * the authority to write through these targets was asserted when the definition was created,
   * modified and activated. The remaining FR-5.9 gap (write targets are not re-checked against the
   * current holder of the role at run time) is ISSUE-04's scope; this method must not appear to
   * close it, which is why the run is attributed to the endpoint and not to a person.
   */
  async dispatchTriggerRun(input: {
    workflowId: string;
    endpointId: string;
    deliveryId: string;
  }): Promise<WorkflowRun> {
    const workflow = await this.load(input.workflowId);
    if (workflow.state !== 'active') {
      throw new AppError({
        code: 'STATE_CONFLICT',
        detail: `Workflow ${workflow.name} is ${workflow.state}; a delivery only starts an active workflow.`,
        remediation: 'Activate the workflow, or revoke the endpoint that points at it.',
      });
    }

    const version = await this.currentVersion(input.workflowId);
    // Checked before the run row exists: a run that cannot be handed to n8n is not evidence, it is
    // a row the operator has to clean up.
    this.n8n.assertReady();
    if (version.compiled_n8n_id === null) {
      throw new AppError({
        code: 'STATE_CONFLICT',
        detail: `Workflow ${workflow.name} has no compiled n8n definition, so the delivery cannot execute.`,
        remediation: 'Activate the workflow (which compiles and pushes it), then deliver again.',
      });
    }

    return this.startRun(
      workflow,
      version,
      'webhook',
      { type: 'service', id: `trigger:${input.endpointId}` },
      null,
      // Prefixed so a sender-chosen id can never collide with a caller's `Idempotency-Key`.
      `trigger:${input.deliveryId}`,
    );
  }

  /** FR-5.7: replay keyed on (COALESCE(replay_of, run_id), node_id, operation) so a retry cannot duplicate. */
  async replay(runId: string, actorId: string): Promise<WorkflowRun> {
    const run = await this.runRow(runId);
    if (run.state !== 'failed') {
      throw new AppError({
        code: 'STATE_CONFLICT',
        detail: `Run ${runId} is ${run.state}; only a failed run can be replayed.`,
        remediation: 'Replay exists to retry a failure, not to re-execute a success.',
      });
    }
    const workflow = await this.load(run.workflow_id);
    const version = await this.versionById(run.version_id);
    // FR-5.9: a replay re-writes through the same targets as the run it retries, and §5.2 gates it
    // with `workflow.run`. The elevation a replay leans on lands on its own `workflow.run.replayed`
    // row rather than on the original run's.
    const authority = await this.authority.assertPermitted({
      actorId,
      action: 'replay',
      policyKey: 'workflow.run',
      workflowId: run.workflow_id,
      entryKeys: writeTargetsOf(version.ir),
    });
    return this.startRun(
      workflow,
      version,
      run.trigger as WorkflowRun['trigger'],
      { type: 'user', id: actorId },
      runId,
      undefined,
      authority.elevations,
    );
  }

  async decideApproval(
    token: string,
    decision: 'approve' | 'reject',
    actorId: string,
  ): Promise<{ runId: string; nodeId: string; state: WorkflowRun['state']; decidedAt: string }> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = await this.pool.query<{
      id: string;
      run_id: string;
      node_id: string;
      state: string;
      expires_at: Date;
    }>(
      `SELECT id, run_id, node_id, state, expires_at FROM workflow_approval WHERE token_hash = $1`,
      [tokenHash],
    );
    const approval = row.rows[0];
    if (approval === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        detail: 'The approval token is not recognised.',
        remediation: 'Use the link from the approval notification.',
      });
    }
    if (approval.state !== 'waiting_approval') {
      throw new AppError({
        code: 'STATE_CONFLICT',
        detail: `This approval is already ${approval.state}.`,
        remediation: 'A token is single-use.',
      });
    }
    if (approval.expires_at.getTime() < Date.now()) {
      await this.pool.query(`UPDATE workflow_approval SET state = 'expired' WHERE id = $1`, [
        approval.id,
      ]);
      throw new AppError({
        code: 'STATE_CONFLICT',
        detail: 'The approval window has closed.',
        remediation: 'Ask the operator to re-run the workflow.',
      });
    }

    const nextState: WorkflowRun['state'] = decision === 'approve' ? 'running' : 'failed';
    const decidedAt = new Date().toISOString();
    await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      await tx.query(
        `UPDATE workflow_approval SET state = $2, decided_by = $3, decided_at = now() WHERE id = $1`,
        [approval.id, decision === 'approve' ? 'approved' : 'rejected', actorId],
      );
      await tx.query(`UPDATE workflow_run_node SET state = $2 WHERE run_id = $1 AND node_id = $3`, [
        approval.run_id,
        decision === 'approve' ? 'succeeded' : 'failed',
        approval.node_id,
      ]);
      await tx.query(
        `UPDATE workflow_run SET state = $2, finished_at = CASE WHEN $2 = 'failed' THEN now() ELSE NULL END WHERE id = $1`,
        [approval.run_id, nextState],
      );
      await this.audit.append(
        {
          action: `workflow.approval.${decision}`,
          actorType: 'user',
          actorId,
          targetType: 'workflow_run',
          targetId: approval.run_id,
          outcome: 'success',
          detail: { nodeId: approval.node_id },
        },
        tx,
      );
    });
    return { runId: approval.run_id, nodeId: approval.node_id, state: nextState, decidedAt };
  }

  // ---- validation ----------------------------------------------------------------------------

  /**
   * FR-5.6 rules, each reported per node with a remediation: reachability, unbound node, mapping
   * completeness and credential sufficiency. A warning is advice; an error blocks activation.
   *
   * The pass is **persisted on the version it checked** before it is returned. Without that, the
   * issues existed only in this response: `GET /workflows/:id` could not repeat them, so the
   * workspace had nothing to list under "activation blocked" and the list fell back to reading the
   * state (`disabled` ⇒ "valid"), which is how the screen came to offer Activate on a definition the
   * API then refused with `422`.
   */
  private async validate(workflow: Workflow, version: VersionRow): Promise<ValidationPass> {
    const issues: ValidationIssue[] = [];
    const ir = version.ir;
    const nodeIds = new Set(ir.nodes.map((entry) => entry.id));

    if (ir.nodes.length < 2) {
      issues.push(
        issue(
          null,
          'error',
          'NODE_COUNT',
          'A workflow needs at least a source and a target node.',
          'Add the missing node.',
        ),
      );
    }

    for (const entry of ir.nodes) {
      if (entry.operation === null || entry.operation === undefined) {
        issues.push(
          issue(
            entry.id,
            'error',
            'UNBOUND_NODE',
            `Node "${entry.label}" has no operation bound.`,
            'Choose an operation from the registry for this node.',
          ),
        );
      }
      /*
       * The entry point never takes a mapping. It receives the payload and passes it on, its
       * mappings are read by nobody (`setMappings` files a source node's rows on the node, and
       * compile ignores them), and the canvas tells the author to "map fields on the nodes it
       * feeds". Warning here was permanent noise: every definition carried at least one warning
       * from the moment it was drafted, so "passed with 1 warning" was the best a workflow could
       * ever report and the warning stopped meaning anything.
       */
      if (entry.kind !== 'trigger' && mappingsFor(ir, entry).length === 0) {
        /*
         * A write node with no mappings compiles to `sendBody: false`, so the request reaches the
         * product with no body and is refused there — after activation succeeded. The warning has to
         * name that consequence, because the alternative is a definition that looks ready and fails
         * on its first run with the product's own validation error.
         */
        issues.push(
          issue(
            entry.id,
            'warning',
            'EMPTY_MAPPINGS',
            entry.mode === 'write'
              ? `Node "${entry.label}" maps no fields, so it posts an empty body to ${entry.entryKey ?? 'the product'}.`
              : `Node "${entry.label}" maps no fields.`,
            entry.mode === 'write'
              ? 'Map at least one field before running: a product that requires any field refuses the write, and the run fails after activation.'
              : 'Map at least one field, or confirm the product needs none.',
          ),
        );
      }
      for (const edge of ir.edges.filter((candidate) => candidate.target === entry.id)) {
        if (!nodeIds.has(edge.source)) {
          issues.push(
            issue(
              entry.id,
              'error',
              'DANGLING_EDGE',
              `Node "${entry.label}" has an edge from a deleted node.`,
              'Remove the edge or re-add the source node.',
            ),
          );
        }
      }
    }

    const reachable = reachableFrom(ir);
    for (const entry of ir.nodes) {
      if (!reachable.has(entry.id)) {
        issues.push(
          issue(
            entry.id,
            'error',
            'UNREACHABLE_NODE',
            `Node "${entry.label}" is not connected to the trigger path.`,
            'Connect it to a source node.',
          ),
        );
      }
    }

    /**
     * FR-5.9 / C-11 with ADR-BE-45's amendment: a write node needs an operation the platform can
     * bound — either the product's own scoped credential (W1) or a live grant on this deployment
     * (W2). The verdict is read per node and per operation, because an `account` product can have
     * one granted operation and three ungranted ones.
     *
     * This used to require a *row* in `credential_scope` that already existed. Only `activate`
     * mints one, so the check could never pass for a definition nobody had activated: every newly
     * authored workflow answered `CREDENTIAL_MISSING`, `Activate` stayed disabled, and activation
     * was unreachable by construction. The row is now minted by activation, and the verdict here is
     * eligibility — the same predicate the write-target picker, the broker and invariant 4 use.
     */
    for (const entry of ir.nodes.filter((candidate) => candidate.mode === 'write')) {
      const capability = await this.writeCapability(entry.entryKey, entry.operation);
      if (capability === 'unresolved') {
        issues.push(
          issue(
            entry.id,
            'error',
            'CREDENTIAL_MISSING',
            `Node "${entry.label}" writes but no deployed product is bound to the node.`,
            'Bind the node to a catalog entry that publishes write operations.',
          ),
        );
        continue;
      }
      if (capability === 'ineligible') {
        issues.push(
          issue(
            entry.id,
            'error',
            'CREDENTIAL_MISSING',
            `Node "${entry.label}" writes but ${entry.entryKey ?? 'its product'} cannot issue a credential bounded to the operation.`,
            'Grant the operation for this deployment (ADR-BE-45), or use a read-only operation (C-11).',
          ),
        );
        continue;
      }
      /*
       * A grant outliving its descriptor is the failure a catalogue edit creates, and the broker
       * refuses it. Reported here so activation fails with the operation's name and the repair,
       * instead of every run failing `403` after a scope was minted.
       */
      if (capability === 'undeclared') {
        issues.push(
          issue(
            entry.id,
            'error',
            'WRITE_DESCRIPTOR_MISSING',
            `Node "${entry.label}" writes but ${entry.entryKey ?? 'its product'} declares no write descriptor for "${entry.operation}".`,
            'Declare integration.operationInventory[].write for the operation, sync the catalogue, rebuild the registry, then grant it again.',
          ),
        );
        continue;
      }
      if (capability === 'stale') {
        issues.push(
          issue(
            entry.id,
            'error',
            'WRITE_GRANT_STALE',
            `Node "${entry.label}" writes but the grant for "${entry.operation}" was taken for a different descriptor.`,
            'Re-verify the grant on the instance screen: a catalogue change invalidated it (ADR-BE-45).',
          ),
        );
        continue;
      }
      /*
       * A product with no egress credential registered cannot be called at all, so a write to it is
       * refused here rather than on the first run. It used to surface as a `502` from the broker,
       * which reads as a product outage instead of a registration gap.
       */
      if (entry.entryKey !== null && egressAuthMissing(entry.entryKey)) {
        issues.push(
          issue(
            entry.id,
            'error',
            'EGRESS_CREDENTIAL_UNDECLARED',
            `Node "${entry.label}" writes but ${entry.entryKey} has no egress credential registered.`,
            'Register the product in apps/api/src/common/workflow/egress-auth.ts, then activate again.',
          ),
        );
        continue;
      }
      if (capability === 'bounded') {
        issues.push(
          issue(
            entry.id,
            'warning',
            'BOUNDED_WRITE',
            `Node "${entry.label}" is a bounded write: ${entry.entryKey} issues account-wide credentials, so the platform validates the body, keys the create and budgets it.`,
            'The grant and its digest are on the instance screen. Updates to a record are not supported for a bounded target (ADR-BE-45 §2).',
          ),
        );
      }
    }

    /**
     * FR-5.6 parity with activation: an operation the registry publishes without `path`/`method`
     * cannot be compiled, and `egressPlan` refuses it before a scope is minted. Reported only there,
     * the preflight said "activation is available" and the next click answered `422` for a fact
     * validation could have known — the operator had no way to trust either answer.
     */
    await this.checkCallableOperations(ir, issues);

    /**
     * FR-5.5: a mapping to a field the product does not publish is reported here, from the cached
     * snapshot only. No product call happens during validation — a schema read that timed out would
     * otherwise turn every validation into a slow, flaky operation.
     */
    issues.push(...mappingSemanticsIssues(ir));
    await this.checkMappingFields(ir, issues);
    await this.checkSourcePaths(workflow, ir, issues);

    /**
     * FR-5.4: the two trigger modes that need a stated parameter now refuse to activate without one.
     *
     * A `poll` trigger with no interval used to compile to a webhook node — a workflow that claimed
     * to poll and never did. The compiler can only honour an interval that exists, so the missing
     * value is an error here, where it can be fixed with a field, rather than a default invented at
     * compile time that nobody chose and no screen shows.
     */
    if (ir.trigger.type === 'poll' && (ir.trigger.minimumIntervalMinutes ?? 0) < 1) {
      issues.push(
        issue(
          null,
          'error',
          'TRIGGER_INTERVAL_MISSING',
          'This workflow polls a product but states no minimum interval.',
          'Set the polling interval in minutes on the Trigger tab; a product without an event mechanism cannot start the workflow otherwise.',
        ),
      );
    }
    if (ir.trigger.type === 'schedule') {
      const cron = (ir.trigger.cron ?? '').trim();
      if (cron.length === 0) {
        issues.push(
          issue(
            null,
            'error',
            'TRIGGER_CRON_MISSING',
            'This workflow is scheduled but states no cron expression.',
            'Set the cron expression (and its timezone) on the Trigger tab.',
          ),
        );
      } else {
        /*
         * FR-5.4: a schedule the engine cannot compile is refused here, before activation.
         *
         * Reported only at activation, `61 * * * *` passed validate clean and then came back as n8n's
         * bare `400`, which surfaces as "a platform adapter is not configured" — a message that sends
         * the operator to inspect a working credential. The grammar is a property of the definition,
         * so it is checked with the rest of the definition, and the rule names the offending field.
         */
        const problem = cronExpressionProblem(cron);
        if (problem !== null) {
          issues.push(
            issue(
              null,
              'error',
              'TRIGGER_CRON_INVALID',
              `The cron expression "${cron}" cannot be compiled. ${problem}`,
              'Correct the expression on the Trigger tab; five fields, for example "0 2 * * *" for 02:00 daily.',
            ),
          );
        }
      }
    }

    const checkedAt = new Date();
    const valid = issues.every((entry) => entry.severity !== 'error');
    await this.pool.query(
      `UPDATE workflow_version SET validated_at = $2, validation_issues = $3::jsonb WHERE id = $1`,
      [version.id, checkedAt, JSON.stringify(issues)],
    );
    // The state is a coarse projection of the same fact: `draft` becomes `validated` only on a clean
    // pass, and an active workflow is never demoted by a check (that is what `disable` is for).
    await this.pool.query(
      `UPDATE workflow SET state = CASE WHEN state = 'active' THEN state WHEN $2 THEN 'validated' ELSE state END, updated_at = now() WHERE id = $1`,
      [workflow.id, valid],
    );
    return { issues, checkedAt };
  }

  /**
   * Every operation a node asks for must have an address in the registry.
   *
   * `OperationSchema.path` and `.method` are optional on purpose: an inventory may describe an
   * operation before anyone measured its endpoint, and "discovered but not callable" is a stated
   * state rather than a guessed URL. `egressPlan` is therefore the authority that refuses such a
   * definition, and this pass asks the same question from the same rows so `validate` and `activate`
   * cannot answer differently about it.
   *
   * Nodes are grouped per entry key exactly as `egressPlan` groups them — one product resolves to one
   * instance, in `write` mode as soon as any of its nodes writes — so the two cannot disagree about
   * which instance's inventory they are reading.
   */
  private async checkCallableOperations(ir: Ir, issues: ValidationIssue[]): Promise<void> {
    const byEntry = new Map<string, { operations: string[]; mode: 'read' | 'write' }>();
    for (const entry of ir.nodes) {
      // An unbound node is `UNBOUND_NODE`; there is no operation to look up.
      if (entry.entryKey === null || entry.operation === null) continue;
      const current = byEntry.get(entry.entryKey) ?? { operations: [], mode: 'read' as const };
      if (!current.operations.includes(entry.operation)) current.operations.push(entry.operation);
      byEntry.set(entry.entryKey, {
        operations: current.operations,
        mode: current.mode === 'write' || entry.mode === 'write' ? 'write' : 'read',
      });
    }

    for (const [entryKey, product] of byEntry) {
      let published: Map<string, PublishedOperation>;
      try {
        published = await this.publishedOperations(
          await this.egressInstance(entryKey, product.mode),
        );
      } catch {
        /*
         * Resolving the instance is somebody else's error: `CREDENTIAL_MISSING` already names a write
         * product that cannot issue a scope, and a read product with nothing to broker is refused at
         * activation. Reporting the cause twice would bury the one the operator can act on.
         */
        continue;
      }
      for (const operation of product.operations) {
        const spec = published.get(operation);
        if (spec !== undefined && spec.path !== null && spec.method !== null) continue;
        for (const entry of ir.nodes.filter(
          (candidate) => candidate.entryKey === entryKey && candidate.operation === operation,
        )) {
          issues.push(
            issue(
              entry.id,
              'error',
              'OPERATION_NOT_CALLABLE',
              `Node "${entry.label}" cannot run: ${entryKey} "${operation}" declares no callable endpoint (path and method).`,
              'Record the endpoint in the catalog entry (integration.operationInventory), rebuild the registry, then validate again.',
            ),
          );
        }
      }
    }
  }

  /**
   * FR-5.5 — compare every mapping with the field list the product published.
   *
   * Two rules, one query:
   *  - a target the operation does not accept is an **error**, because the product would refuse the
   *    write on the first run and activation is the only place to catch it;
   *  - no usable snapshot is a **warning**, because a product that cannot describe itself (or is
   *    simply down) must not make an otherwise valid definition unactivatable. This is the scoping
   *    the ADR records: strictness applies to knowledge, never to its absence.
   */
  private async checkMappingFields(ir: Ir, issues: ValidationIssue[]): Promise<void> {
    if (this.discovery === undefined) return;
    const targets: { node: WorkflowNode; instanceId: string; operation: string }[] = [];
    for (const node of ir.nodes) {
      if (node.mode !== 'write') continue;
      if (node.entryKey === null || node.operation === null) continue;
      /*
       * A write node with **no** mappings is included on purpose: `EMPTY_MAPPINGS` warns about it, but
       * a product that publishes required fields will refuse the write, and that is an error the
       * snapshot can prove. `mappingFieldIssues` skips the node when no schema is available, so an
       * unmapped draft with an offline product still produces one warning, not two.
       */
      try {
        const instanceId = await this.egressInstance(node.entryKey, 'write');
        targets.push({ node, instanceId, operation: node.operation });
      } catch {
        // An undeployed product is already an error from the credential rule above; adding a second
        // one for the same cause would just make the issue list repeat itself.
        continue;
      }
    }
    if (targets.length === 0) return;

    const snapshots = await this.discovery.cached(
      targets.map((target) => ({ instanceId: target.instanceId, operation: target.operation })),
    );
    issues.push(...mappingFieldIssues(ir, targets, snapshots));
  }

  /**
   * FR-5.5 — the source half of every mapping, checked against the last item the step received.
   *
   * Validation compared mappings with the *target* schema and never with the source shape, so a
   * definition whose four source paths did not exist in the record it read passed with zero issues
   * and then posted an empty body the target product refused — a failure that reads as the target's
   * fault. The mirror already stores one redacted item per node per run; this reads the newest one
   * instead of asking the product anything, so validation stays local and deterministic.
   *
   * Severity follows what one item can prove:
   *
   *  - every mapped path missing from an untruncated sample is an **error** — the mapping describes a
   *    record that does not exist, and activating only buys a failed run;
   *  - a partial miss is a **warning** — that field may simply be absent on this one record;
   *  - a truncated sample is a warning either way, because the path may sit past the cut;
   *  - no sample at all is nothing to report — a definition that has never run has nothing to
   *    compare, and a warning on every new draft is the noise that stops being read.
   */
  private async checkSourcePaths(
    workflow: Workflow,
    ir: Ir,
    issues: ValidationIssue[],
  ): Promise<void> {
    if (this.samples === undefined) return;

    for (const node of ir.nodes) {
      if (node.kind === 'trigger') continue;
      const mappings = mappingsFor(ir, node).filter((mapping) => mapping.from.trim().length > 0);
      if (mappings.length === 0) continue;
      const inbound = ir.edges.find((edge) => edge.target === node.id);
      if (inbound === undefined) continue;
      const source = ir.nodes.find((entry) => entry.id === inbound.source);
      if (source === undefined) continue;

      const sample = await this.samples.latestForCheck(workflow.id, source.id);
      /*
       * A sample that is not a record proves nothing about paths.
       *
       * `{ data: "<json string>" }` is n8n's wrapper for a body it did not parse — the shape every
       * read produced before the compiler asked for `responseFormat: 'json'`. Every path is missing
       * from a string by definition, so reporting it would blame the author for a sample that is
       * about to be replaced by a structured one on the next run.
       */
      if (sample === null || !isRecord(sample.item) || isTextEnvelope(sample.item)) continue;

      const missing = mappings
        .map((mapping) => mapping.from)
        .filter((from) => resolvesPath(sample.item, from) === false);
      if (missing.length === 0) continue;

      const listed = missing.slice(0, 6).join(', ');
      const more = missing.length > 6 ? `, and ${missing.length - 6} more` : '';
      const all = missing.length === mappings.length;
      const severity = all && !sample.truncated ? 'error' : 'warning';
      const cut = sample.truncated
        ? ' The stored sample is truncated, so a deeper path may sit past the cut.'
        : '';
      // Named so the author knows which run the evidence came from; `run-` is a prefix here, not a
      // word, so it is dropped before the id is shortened.
      const run =
        sample.runId === null ? '' : ` (run ${sample.runId.replace(/^run-/, '').slice(0, 8)})`;

      issues.push(
        issue(
          node.id,
          severity,
          all ? 'SOURCE_PATHS_UNRESOLVED' : 'SOURCE_PATHS_PARTIAL',
          all
            ? `Node "${node.label}" maps ${missing.length} source path${missing.length === 1 ? '' : 's'} the last item from "${source.label}" does not carry: ${listed}${more}.`
            : `Node "${node.label}" maps ${missing.length} of ${mappings.length} source paths the last item from "${source.label}" did not carry: ${listed}${more}.`,
          all
            ? `Map the fields from that item — Mappings → "Last run"${run} — or fix the read operation: as it stands the write sends no value for these fields and the product refuses it.${cut}`
            : `Those fields were absent on that record${run}. Map a path that always exists, or give the row a default, where a target requires one.${cut}`,
        ),
      );
    }
  }

  /**
   * Whether a write node's operation is bounded, and by what.
   *
   * `unresolved` and `ineligible` are different answers: the first is a node bound to nothing
   * deployed, the second a product whose credential is absent or account-wide without a grant. A
   * deployment's grants are read from the same SQL function the trigger and the registry use, and the
   * deployment picked is the one `selectEgressInstance` would pick — scoped first — so this verdict
   * and the compiler's target cannot disagree.
   */
  private async writeCapability(
    entryKey: string | null,
    operation: string | null,
  ): Promise<'scoped' | 'bounded' | 'stale' | 'undeclared' | 'ineligible' | 'unresolved'> {
    if (entryKey === null || operation === null) return 'unresolved';
    const result = await this.pool.query<{
      id: string;
      granularity: string | null;
      granted: string[] | null;
    }>(
      `SELECT i.id,
              seamnex_effective_granularity(i.id) AS granularity,
              seamnex_granted_operations(i.id) AS granted
         FROM instance i
        WHERE i.entry_key = $1 AND i.deleted_at IS NULL
        ORDER BY i.id`,
      [entryKey],
    );
    if (result.rows.length === 0) return 'unresolved';
    // The same ranking `selectEgressInstance` uses: scoped first, then the first deployment that can
    // broker anything at all. Falling back to `rows[0]` would let a `none` deployment answered first
    // hide an `account` one the compiler would happily pick.
    const chosen =
      result.rows.find((row) => row.granularity === 'scoped') ??
      result.rows.find((row) => row.granularity === 'account');
    if (chosen === undefined) return 'unresolved';
    const granularity: CredentialGranularity = isCredentialGranularity(chosen.granularity)
      ? chosen.granularity
      : 'none';
    if (granularity === 'scoped') return 'scoped';
    if (granularity !== 'account') return 'ineligible';
    if (!(chosen.granted ?? []).includes(operation)) return 'ineligible';

    /*
     * A grant is not the whole verdict: it was taken for one descriptor, and the broker refuses a
     * write whose descriptor no longer hashes to the stored digest. Validation used to stop at
     * "a grant exists", so a catalogue edit let activation succeed and every run fail `403`. The
     * descriptor here is the same projection the broker forwards against.
     */
    const published = await this.publishedOperations(chosen.id);
    const state = await this.boundedGrantState(
      chosen.id,
      operation,
      published.get(operation)?.write,
    );
    if (state === 'ungranted') return 'ineligible';
    return state;
  }

  /**
   * Whether the live grant still covers the descriptor the catalogue publishes.
   *
   * `undeclared` and `stale` are different failures with different repairs: the first needs the
   * catalogue edit that was promised but not made (or not synced), the second needs the owner to
   * re-verify a grant whose field schema moved. Both mean "the broker would refuse this write", so
   * both are checked before activation mints a scope.
   */
  private async boundedGrantState(
    instanceId: string,
    operation: string,
    descriptor: unknown,
  ): Promise<'bounded' | 'stale' | 'undeclared' | 'ungranted'> {
    const write = parseWriteDescriptor(descriptor);
    if (write === null) return 'undeclared';
    const result = await this.pool.query<{ fields_digest: string }>(
      `SELECT fields_digest FROM operation_write_grant
        WHERE instance_id = $1 AND operation = $2 AND revoked_at IS NULL`,
      [instanceId, operation],
    );
    const row = result.rows[0];
    if (row === undefined) return 'ungranted';
    return writeDescriptorDigest(write) === row.fields_digest ? 'bounded' : 'stale';
  }

  /** The write operations a draft may bind, in registry order. */
  private writableWriteOperations(
    operations: readonly DiscoveredOperation[],
    granularity: CredentialGranularity,
    granted: readonly string[],
  ): DiscoveredOperation[] {
    if (granularity === 'scoped') {
      return operations.filter((operation) => operation.mode === 'write');
    }
    if (granularity === 'account') {
      return operations.filter(
        (operation) => operation.mode === 'write' && granted.includes(operation.id),
      );
    }
    return [];
  }

  /**
   * The instance a node's product resolves to — see `egress-instance.ts`.
   *
   * Shared with the FR-5.9 gate on purpose: authority has to be decided against the instance the
   * run will write to. Two implementations of "which deployment" would let a caller be authorised
   * against one product and compiled against another.
   */
  private async egressInstance(entryKey: string, mode: 'read' | 'write'): Promise<string> {
    return resolveEgressInstance(this.pool, entryKey, mode);
  }

  /**
   * Where every node sends its request, and which products the version touches.
   *
   * This is the compile-time half of AD-10: a node's address is the broker plus its operation, its
   * verb is the one the catalog declares, and an operation the catalog has no endpoint for is refused
   * here — before a scope is minted — rather than pushed and failed on first egress.
   */
  private async egressPlan(ir: Ir): Promise<{
    addresses: Map<string, EgressAddress>;
    products: EgressProduct[];
  }> {
    const byEntry = new Map<string, { operations: string[]; mode: 'read' | 'write' }>();
    for (const entry of ir.nodes) {
      if (entry.entryKey === null || entry.operation === null) {
        throw new AppError({
          code: 'VALIDATION_FAILED',
          status: 422,
          detail: `Node "${entry.label}" is not bound to a product operation.`,
          remediation: 'Pick a product and an operation on the canvas, then activate again.',
        });
      }
      const current = byEntry.get(entry.entryKey) ?? { operations: [], mode: 'read' as const };
      if (!current.operations.includes(entry.operation)) current.operations.push(entry.operation);
      byEntry.set(entry.entryKey, {
        operations: current.operations,
        mode: current.mode === 'write' || entry.mode === 'write' ? 'write' : 'read',
      });
    }

    const addresses = new Map<string, EgressAddress>();
    const products: EgressProduct[] = [];
    for (const [entryKey, product] of byEntry) {
      const instanceId = await this.egressInstance(entryKey, product.mode);
      const catalog = await this.publishedOperations(instanceId);
      /*
       * ADR-BE-45: an `account` deployment may perform only operations the domain owner granted.
       * Checked here — before a scope is minted — so activation fails with the operation's name
       * instead of the first run failing at the wire.
       */
      const capability = await this.instanceLabel(instanceId);
      for (const operation of product.operations) {
        const spec = catalog.get(operation);
        if (spec === undefined || spec.path === null || spec.method === null) {
          throw new AppError({
            code: 'VALIDATION_FAILED',
            status: 422,
            detail: `${entryKey} "${operation}" declares no callable endpoint (path and method).`,
            fieldErrors: [
              {
                field: 'nodes',
                code: 'OPERATION_NOT_CALLABLE',
                message: `${entryKey} "${operation}" has no path/method in the catalog inventory.`,
              },
            ],
            remediation:
              'Record the endpoint in the catalog entry (integration.operationInventory), rebuild the registry, then activate again.',
          });
        }
        if (
          spec.mode === 'write' &&
          capability.granularity === 'account' &&
          !capability.granted.includes(operation)
        ) {
          throw new AppError({
            code: 'VALIDATION_FAILED',
            status: 422,
            detail: `${entryKey} "${operation}" is a bounded write and this deployment has no live grant for it.`,
            fieldErrors: [
              {
                field: 'nodes',
                code: 'WRITE_NOT_GRANTED',
                message: `${entryKey} "${operation}" has no write grant on the deployment.`,
              },
            ],
            remediation:
              'Grant the operation on the instance screen (ADR-BE-45), or bind a read-only operation.',
          });
        }
        /*
         * The grant and the descriptor must still agree. Activation is the last point before a
         * scope is minted, so a digest that no longer matches is refused here rather than at the
         * wire, where the operator would see a `403` on every run of a workflow the platform said
         * was valid.
         */
        if (spec.mode === 'write' && capability.granularity === 'account') {
          const grantState = await this.boundedGrantState(instanceId, operation, spec.write);
          if (grantState === 'undeclared') {
            throw new AppError({
              code: 'VALIDATION_FAILED',
              status: 422,
              detail: `${entryKey} "${operation}" is granted but the catalogue declares no write descriptor for it.`,
              fieldErrors: [
                {
                  field: 'nodes',
                  code: 'WRITE_DESCRIPTOR_MISSING',
                  message: `${entryKey} "${operation}" has no write descriptor.`,
                },
              ],
              remediation:
                'Declare integration.operationInventory[].write, sync the catalogue and rebuild the registry, then re-grant.',
            });
          }
          if (grantState === 'stale') {
            throw new AppError({
              code: 'VALIDATION_FAILED',
              status: 422,
              detail: `${entryKey} "${operation}" has a grant for a descriptor the catalogue no longer publishes.`,
              fieldErrors: [
                {
                  field: 'nodes',
                  code: 'WRITE_GRANT_STALE',
                  message: `${entryKey} "${operation}" needs its grant re-verified.`,
                },
              ],
              remediation:
                'Re-verify the grant on the instance screen; a catalogue change invalidated it (ADR-BE-45).',
            });
          }
        }
        for (const entry of ir.nodes.filter(
          (node) => node.entryKey === entryKey && node.operation === operation,
        )) {
          addresses.set(entry.id, {
            // `encodeURIComponent` because both segments are identifiers: an operation id with a dot
            // or a slash must not change the shape of the path the broker routes on.
            url: `${this.config.SEAMNEX_BROKER_URL.replace(/\/+$/, '')}/broker/${encodeURIComponent(entryKey)}/${encodeURIComponent(operation)}`,
            method: spec.method,
          });
        }
      }
      products.push({ entryKey, instanceId, ...product });
    }
    return { addresses, products };
  }

  /**
   * FR-5.7 — the retry policy this process compiles with.
   *
   * Read at compile time, not stored in the version: the ceiling is an operational limit like the
   * egress timeout, and an operator who lowers it must not have to re-activate every workflow for the
   * change to apply. A re-activation is what recompiles; nothing else pretends to.
   */
  private retryPolicy(): RetryPolicy {
    return {
      maxTries: this.config.SEAMNEX_WORKFLOW_RETRY_MAX_TRIES,
      waitMs: this.config.SEAMNEX_WORKFLOW_RETRY_WAIT_MS,
    };
  }

  /**
   * 4E.3 minting, one scope per product the version touches.
   *
   * A scope is a **set** of operations, so two nodes on the same product share one row and one token.
   * Re-activation of the same version reuses the row (the token n8n already carries); a row minted for
   * another version, or one whose mode or operations no longer match, is revoked — the broker only
   * honours a token whose `version_id` is the workflow's current version, so keeping a superseded row
   * alive would leave a credential that every egress refuses.
   */
  private async mintEgress(
    workflow: Workflow,
    products: readonly EgressProduct[],
    versionId: string,
  ): Promise<Map<string, string>> {
    const tokens = new Map<string, string>();
    for (const product of products) {
      const live = await this.liveScopes(workflow.id, product.entryKey);
      /*
       * Only a scope minted *for this version* survives. `verifyToken` accepts a token whose
       * `version_id` is null or equals `workflow.current_version_id`, so a token minted for the
       * previous version is already dead the moment the edit bumps the version — and reusing it was
       * what made every run after a mapping edit fail with `401 the broker token … belongs to a
       * version the workflow has moved past`, while the definition looked active and correct.
       */
      const keep = live.filter(
        (existing) =>
          // A null `version_id` is valid for every version — that is the broker's own reading, so it
          // must be this function's too.
          (existing.versionId === null || existing.versionId === versionId) &&
          existing.mode === product.mode &&
          sameOperations(existing.operations, product.operations),
      );
      for (const existing of live) {
        if (keep.some((kept) => kept.id === existing.id)) continue;
        await this.broker.revoke(existing.id);
      }
      const minted = await this.broker.mint({
        instanceId: product.instanceId,
        workflowId: workflow.id,
        operations: product.operations,
        mode: product.mode,
        ttlSeconds: NINETY_DAYS,
        // Version and product: a retried activation of the same version finds the same row, and a
        // new version mints its own rather than inheriting a bound that no longer holds.
        idempotencyKey: `${workflow.id}:${versionId}:${product.entryKey}:${product.mode}`,
      });
      tokens.set(product.entryKey, minted.token);
    }
    return tokens;
  }

  /**
   * The live scopes for one product, with the version that bounds each of them.
   *
   * `scopes()` answers the read model, which has no version field; retiring a superseded scope needs
   * one, so the caller gets it here rather than widening the API contract.
   */
  private async liveScopes(
    workflowId: string,
    entryKey: string,
  ): Promise<{ id: string; versionId: string | null; mode: string; operations: string[] }[]> {
    const result = await this.pool.query<{
      id: string;
      version_id: string | null;
      mode: string;
      operations: string[];
    }>(
      `SELECT s.id, s.version_id, s.mode, s.operations
         FROM credential_scope s JOIN instance i ON i.id = s.instance_id
        WHERE s.workflow_id = $1 AND i.entry_key = $2 AND s.revoked_at IS NULL`,
      [workflowId, entryKey],
    );
    return result.rows.map((row) => ({
      id: row.id,
      versionId: row.version_id ?? null,
      mode: row.mode,
      operations: row.operations,
    }));
  }

  /**
   * The n8n credential each product's nodes authenticate with.
   *
   * Created per activation because the token is the only value n8n needs and a stale one would fail
   * exactly like the missing one did. The previous ids are deleted after the push (see `activate`).
   */
  private async issueCredentials(
    workflow: Workflow,
    version: VersionRow,
    products: readonly EgressProduct[],
    tokens: ReadonlyMap<string, string>,
  ): Promise<Map<string, string>> {
    const credentials = new Map<string, string>();
    for (const product of products) {
      const token = tokens.get(product.entryKey);
      if (token === undefined) continue;
      const id = await this.n8n.createCredential(
        `seamnex ${product.entryKey} v${version.version} [${workflow.id}]`,
        token,
      );
      credentials.set(product.entryKey, id);
    }
    return credentials;
  }

  /**
   * NFR-4.14 — re-issues the scopes of active workflows that expire within the lead window.
   *
   * Called by the scheduler pass. "Due" means the **newest live scope of a product** expires within
   * `SEAMNEX_WORKFLOW_CREDENTIAL_ROTATE_BEFORE_DAYS`, so an already-expired row is healed on the next
   * pass (a workflow must not 401 until a human re-activates it) and a workflow that was just rotated
   * is not a candidate again — the comparison is against the newest row, not any expiring one, which
   * is what stops a failed revoke from causing a rotation per pass.
   *
   * A failure is per workflow: one product that cannot mint must not stop the rest of the batch.
   */
  async rotateDueCredentials(
    limit = ROTATION_BATCH,
  ): Promise<{ rotated: number; skipped: number }> {
    if (!this.n8n.ready()) return { rotated: 0, skipped: 0 };
    const candidates = await this.pool.query<{ id: string }>(
      `SELECT DISTINCT w.id
         FROM workflow w
         JOIN credential_scope s ON s.workflow_id = w.id
        WHERE w.state = 'active'
          AND w.current_version_id IS NOT NULL
          AND s.revoked_at IS NULL
          AND s.token_hash IS NOT NULL
          AND (s.version_id IS NULL OR s.version_id = w.current_version_id)
          AND s.expires_at < now() + make_interval(days => $1)
          AND s.issued_at = (
                SELECT max(n.issued_at) FROM credential_scope n
                 WHERE n.workflow_id = s.workflow_id
                   AND n.instance_id = s.instance_id
                   AND n.revoked_at IS NULL)
        ORDER BY w.id
        LIMIT $2`,
      [this.config.SEAMNEX_WORKFLOW_CREDENTIAL_ROTATE_BEFORE_DAYS, limit],
    );

    let rotated = 0;
    let skipped = 0;
    for (const row of candidates.rows) {
      try {
        if (await this.rotateWorkflowCredentials(row.id)) rotated += 1;
        else skipped += 1;
      } catch (error) {
        skipped += 1;
        const detail = errorMessage(error);
        this.logger.warn(
          { workflowId: row.id, err: detail },
          'workflow credential rotation failed',
        );
        await this.audit
          .append({
            action: 'workflow.credentials.rotation_failed',
            actorType: 'system',
            actorId: 'credential-rotation',
            targetType: 'workflow',
            targetId: row.id,
            outcome: 'failure',
            detail: { message: detail },
          })
          .catch(() => undefined);
      }
    }
    return { rotated, skipped };
  }

  /**
   * One workflow: mint new tokens, put them in n8n, push the definition, then retire the old ones.
   *
   * The order is the safety property, and it is activation's order for the same reason: a new token
   * that never reaches n8n is an orphan row, a new credential without a new token is a definition
   * that fails on its first egress, and revoking before the push would leave a live workflow
   * unauthorised for the length of a network round trip.
   */
  private async rotateWorkflowCredentials(workflowId: string): Promise<boolean> {
    const workflow = await this.load(workflowId);
    const version = await this.currentVersion(workflowId);
    const plan = await this.egressPlan(version.ir);

    const oldScopes: { id: string }[] = [];
    for (const product of plan.products) {
      oldScopes.push(...(await this.liveScopes(workflow.id, product.entryKey)));
    }

    /*
     * A per-generation idempotency key. The unique index on `credential_scope.idempotency_key` rejects
     * a second row for one key, so a rotation that reused the activation key would collide with the
     * scope it is replacing — and the broker's reuse path would hand back the very token being retired.
     *
     * A UUID rather than the clock: two rotations of one workflow within the same second would share a
     * timestamp, and the second would then read back the first one's row.
     */
    const generation = randomUUID();
    const tokens = new Map<string, string>();
    const minted: string[] = [];
    for (const product of plan.products) {
      const scope = await this.broker.mint({
        instanceId: product.instanceId,
        workflowId: workflow.id,
        operations: product.operations,
        mode: product.mode,
        ttlSeconds: NINETY_DAYS,
        rotate: true,
        idempotencyKey: `${workflow.id}:${version.id}:${product.entryKey}:${product.mode}:rotate:${generation}`,
      });
      tokens.set(product.entryKey, scope.token);
      minted.push(scope.scopeId);
    }

    const credentials = await this.issueCredentials(workflow, version, plan.products, tokens);
    const document = compile(workflow, version.ir, plan.addresses, credentials, this.retryPolicy());
    await this.n8n.upsert(workflow.id, document, true, version.compiled_n8n_id);

    if (!(await this.commitRotation(workflowId, version, credentials))) {
      /*
       * A new version landed while this rotation was pushing, so the definition now belongs to an
       * activation that has its own credentials. Retire what this pass created and leave the
       * definition alone: the new version's activation already wrote the one it intends to use.
       */
      for (const scopeId of minted) {
        await this.broker.revoke(scopeId, 'credential-rotation').catch(() => undefined);
      }
      for (const credentialId of credentials.values()) {
        await this.n8n.removeCredential(credentialId).catch(() => undefined);
      }
      return false;
    }

    const live = new Set(credentials.values());
    for (const credentialId of Object.values(version.n8n_credentials ?? {})) {
      if (live.has(credentialId)) continue;
      await this.n8n.removeCredential(credentialId).catch(() => undefined);
    }
    for (const scope of oldScopes) {
      await this.broker.revoke(scope.id, 'credential-rotation').catch(() => undefined);
    }
    return true;
  }

  /**
   * Records the rotation, but only if the version it rotated is still the current one.
   *
   * The compare-and-set is the whole concurrency answer: an activation that bumped the version
   * between the mint and the push owns the definition now, and writing this pass's credentials map
   * over it would point the compiled workflow at tokens no scope recognises.
   */
  private async commitRotation(
    workflowId: string,
    version: VersionRow,
    credentials: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    return withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const current = await tx.query<{ current_version_id: string | null }>(
        `SELECT current_version_id FROM workflow WHERE id = $1`,
        [workflowId],
      );
      if (current.rows[0]?.current_version_id !== version.id) return false;
      await tx.query(`UPDATE workflow_version SET n8n_credentials = $2 WHERE id = $1`, [
        version.id,
        JSON.stringify(Object.fromEntries(credentials)),
      ]);
      await this.audit.append(
        {
          action: 'workflow.credentials.rotated',
          actorType: 'system',
          actorId: 'credential-rotation',
          targetType: 'workflow',
          targetId: workflowId,
          outcome: 'success',
          detail: {
            versionId: version.id,
            entryKeys: [...credentials.keys()],
            reason: 'scope within the rotation window (NFR-4.14)',
          },
        },
        tx,
      );
      return true;
    });
  }

  /** The operations one instance publishes, with the endpoint and descriptor each carries. */
  private async publishedOperations(instanceId: string): Promise<Map<string, PublishedOperation>> {
    const result = await this.pool.query<{ operations: unknown }>(
      `SELECT payload->'operations' AS operations FROM registry_snapshot WHERE instance_id = $1`,
      [instanceId],
    );
    const raw = result.rows[0]?.operations;
    const operations = new Map<string, PublishedOperation>();
    if (!Array.isArray(raw)) return operations;
    for (const entry of raw) {
      if (typeof entry !== 'object' || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== 'string') continue;
      operations.set(record.id, {
        path: typeof record.path === 'string' ? record.path : null,
        method: typeof record.method === 'string' ? record.method : null,
        mode: typeof record.mode === 'string' ? record.mode : null,
        write: record.write,
      });
    }
    return operations;
  }

  private async scopes(workflowId: string, entryKey: string | null): Promise<CredentialScope[]> {
    const result = await this.pool.query<{
      id: string;
      instance_id: string;
      entry_key: string;
      operations: string[];
      mode: string;
      issued_at: Date;
      expires_at: Date;
      revoked_at: Date | null;
    }>(
      `SELECT s.id, s.instance_id, i.entry_key, s.operations, s.mode, s.issued_at, s.expires_at,
              s.revoked_at
         FROM credential_scope s JOIN instance i ON i.id = s.instance_id
        WHERE s.workflow_id = $1 AND ($2::text IS NULL OR i.entry_key = $2)`,
      [workflowId, entryKey],
    );
    return result.rows.map((row) => ({
      id: row.id,
      instanceId: row.instance_id,
      // The entry key, not the filter: `load` asks for every scope with a null key, and the
      // contract requires a non-empty product on each one.
      product: row.entry_key,
      operations: row.operations,
      mode: row.mode as CredentialScope['mode'],
      issuedAt: row.issued_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
      brokered: true,
    }));
  }

  // ---- runs ----------------------------------------------------------------------------------

  /**
   * Creates the run and asks n8n to execute it.
   *
   * The key is the caller's `Idempotency-Key` when there is one: with a fresh random key per request
   * the unique index could never fire, so a double submit became two executions of a write
   * workflow. A replay keeps its own key so it is one execution per source run, however often it is
   * retried.
   */
  private async startRun(
    workflow: Workflow,
    version: VersionRow,
    trigger: WorkflowRun['trigger'],
    actor: RunActor,
    replayOf: string | null,
    idempotencyKey?: string,
    /** FR-5.9 — the elevations the caller's authority leaned on, recorded on the run's own row. */
    elevations: readonly { readonly instanceId: string; readonly elevationId: string }[] = [],
  ): Promise<WorkflowRun> {
    const key = `${replayOf ?? idempotencyKey ?? randomUUID()}:${version.id}`;
    const created = await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      const inserted = await tx.query<{ id: string }>(
        // `workflow_run_idempotency_unique` is a partial index, so the inference clause has to
        // repeat its predicate or Postgres answers 42P10 instead of de-duplicating a double submit.
        `INSERT INTO workflow_run (workflow_id, version_id, trigger, state, idempotency_key, replay_of)
         VALUES ($1, $2, $3, 'queued', $4, $5)
         ON CONFLICT (workflow_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [workflow.id, version.id, trigger, key, replayOf],
      );
      let id = inserted.rows[0]?.id;
      if (id === undefined) {
        const existing = await tx.query<{ id: string }>(
          `SELECT id FROM workflow_run WHERE workflow_id = $1 AND idempotency_key = $2`,
          [workflow.id, key],
        );
        id = existing.rows[0]?.id;
        if (id === undefined) throw internal('The run could not be created or found.');
        // The run this key already produced is the answer; executing it again would be the
        // duplicate the idempotency key exists to prevent.
        return { id, started: false };
      }
      for (const entry of version.ir.nodes) {
        await tx.query(
          `INSERT INTO workflow_run_node (run_id, node_id, state) VALUES ($1, $2, 'queued')
           ON CONFLICT (run_id, node_id, attempt) DO NOTHING`,
          [id, entry.id],
        );
      }
      await this.audit.append(
        {
          action: replayOf === null ? 'workflow.run.started' : 'workflow.run.replayed',
          actorType: actor.type,
          actorId: actor.id,
          targetType: 'workflow_run',
          targetId: id,
          outcome: 'success',
          detail: {
            trigger,
            version: version.version,
            replayOf,
            ...(elevations.length === 0 ? {} : { elevations }),
          },
        },
        tx,
      );
      return { id, started: true };
    });

    /**
     * A row is not an execution. A version that was never pushed has no definition for n8n to
     * run, so the run is recorded as failed with that reason instead of staying `running` for
     * ever — the failed-run queue and the replay flow both key off `failed`, and neither can act
     * on a run that is permanently in flight.
     */
    if (created.started) {
      if (version.compiled_n8n_id === null) {
        await this.failRun(
          created.id,
          'The workflow version has no compiled n8n definition; activate the workflow, then run it.',
        );
      } else {
        try {
          await this.n8n.trigger(version.compiled_n8n_id, workflow.id);
          // n8n accepted the execution: from here the run is genuinely in flight.
          await this.pool.query(`UPDATE workflow_run SET state = 'running' WHERE id = $1`, [
            created.id,
          ]);
        } catch (error) {
          await this.failRun(created.id, errorMessage(error));
        }
      }
    }
    return this.runById(created.id);
  }

  /** Terminal failure that keeps the evidence: the run row, the reason, and an audit entry. */
  private async failRun(runId: string, message: string): Promise<void> {
    await this.pool.query(
      `UPDATE workflow_run SET state = 'failed', finished_at = now(), error = $2::jsonb WHERE id = $1`,
      [runId, JSON.stringify({ message })],
    );
    await this.audit
      .append({
        action: 'workflow.run.failed',
        actorType: 'system',
        actorId: 'platform',
        targetType: 'workflow_run',
        targetId: runId,
        outcome: 'failure',
        detail: { message },
      })
      .catch(() => undefined);
  }

  // ---- plumbing ------------------------------------------------------------------------------

  private async mutate(
    workflowId: string,
    actorId: string,
    action: string,
    change: (ir: Ir) => void,
  ): Promise<Workflow> {
    const current = await this.currentVersion(workflowId);
    const ir: Ir = JSON.parse(JSON.stringify(current.ir)) as Ir;
    change(ir);
    /**
     * FR-5.9 — the check runs on the definition **as it will be**, not as it was.
     *
     * The gap this closes: an R3 owning one domain could take someone else's definition and
     * `PATCH` a write node into a product they do not own, or add a second write node and turn a
     * legitimate R4 draft into a pipeline they could never have created. Editing towards a target is
     * creating that target.
     */
    const authority = await this.authority.assertPermitted({
      actorId,
      action: 'edit',
      policyKey: 'workflow.author',
      workflowId,
      entryKeys: writeTargetsOf(ir),
    });
    await withTransaction(this.pool, async (tx) => {
      await this.audit.lockChain(tx);
      await this.insertVersion(tx, workflowId, ir, actorId);
      await tx.query(
        `UPDATE workflow SET state = CASE WHEN state = 'active' THEN 'disabled' ELSE 'draft' END, write_targets = $2, updated_at = now() WHERE id = $1`,
        // Kept in step with the version: the column is what the list, the PDP and the authority
        // gate read, and an edit that adds a write target without recording it would leave all
        // three answering for the previous definition.
        [workflowId, writeTargetsOf(ir)],
      );
      await this.audit.append(
        {
          action,
          actorType: 'user',
          actorId,
          targetType: 'workflow',
          targetId: workflowId,
          outcome: 'success',
          detail: authorityDetail(authority),
        },
        tx,
      );
    });
    return this.load(workflowId);
  }

  private async insertVersion(
    tx: { query: (text: string, values?: unknown[]) => Promise<{ rows: { id?: string }[] }> },
    workflowId: string,
    ir: Ir,
    actorId: string,
  ): Promise<void> {
    const latest = await tx.query(
      `SELECT COALESCE(max(version), 0) AS version FROM workflow_version WHERE workflow_id = $1`,
      [workflowId],
    );
    const next =
      Number((latest.rows[0] as { version?: string | number } | undefined)?.version ?? 0) + 1;
    const hash = contentHash(ir);
    const inserted = await tx.query(
      `INSERT INTO workflow_version (workflow_id, version, ir, ir_hash, created_by)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (workflow_id, ir_hash) DO NOTHING
       RETURNING id`,
      [workflowId, next, JSON.stringify(ir), hash, actorId],
    );
    const versionId =
      inserted.rows[0]?.id ??
      (
        await tx.query(`SELECT id FROM workflow_version WHERE workflow_id = $1 AND ir_hash = $2`, [
          workflowId,
          hash,
        ])
      ).rows[0]?.id;
    if (versionId !== undefined) {
      await tx.query(`UPDATE workflow SET current_version_id = $2 WHERE id = $1`, [
        workflowId,
        versionId,
      ]);
    }
  }

  private async currentVersion(workflowId: string): Promise<VersionRow> {
    const result = await this.pool.query<VersionRow>(
      `SELECT v.id, v.workflow_id, v.version, v.ir, v.ir_hash, v.compiled_n8n_id,
              v.n8n_credentials, v.validated_at, v.validation_issues
         FROM workflow w JOIN workflow_version v ON v.id = w.current_version_id
        WHERE w.id = $1`,
      [workflowId],
    );
    const row = result.rows[0];
    if (row === undefined) throw workflowNotFound(workflowId);
    return row;
  }

  private async versionById(versionId: string | null): Promise<VersionRow> {
    if (versionId === null) throw internal('The run has no version to replay.');
    const result = await this.pool.query<VersionRow>(
      `SELECT * FROM workflow_version WHERE id = $1`,
      [versionId],
    );
    const row = result.rows[0];
    if (row === undefined) throw internal(`No workflow version ${versionId}.`);
    return row;
  }

  private async runRow(runId: string): Promise<{
    id: string;
    workflow_id: string;
    version_id: string | null;
    state: string;
    trigger: string;
  }> {
    const result = await this.pool.query<{
      id: string;
      workflow_id: string;
      version_id: string | null;
      state: string;
      trigger: string;
    }>(`SELECT id, workflow_id, version_id, state, trigger FROM workflow_run WHERE id = $1`, [
      runId,
    ]);
    const row = result.rows[0];
    if (row === undefined)
      throw new AppError({
        code: 'NOT_FOUND',
        detail: `No workflow run ${runId}.`,
        remediation: 'Refresh the runs list.',
      });
    return row;
  }

  private async runById(runId: string): Promise<WorkflowRun> {
    const result = await this.pool.query<{
      id: string;
      workflow_id: string;
      workflow_name: string;
      version: number;
      trigger: WorkflowRun['trigger'];
      state: WorkflowRun['state'];
      started_at: Date;
      finished_at: Date | null;
      idempotency_key: string;
      replay_of: string | null;
      error: { message?: string } | null;
    }>(
      `SELECT r.id, r.workflow_id, w.name AS workflow_name, COALESCE(v.version, 1) AS version, r.trigger, r.state,
              r.started_at, r.finished_at, r.idempotency_key, r.replay_of, r.error
         FROM workflow_run r JOIN workflow w ON w.id = r.workflow_id
         LEFT JOIN workflow_version v ON v.id = r.version_id
        WHERE r.id = $1`,
      [runId],
    );
    const row = result.rows[0];
    if (row === undefined)
      throw new AppError({ code: 'NOT_FOUND', detail: `No workflow run ${runId}.` });
    /**
     * The label the canvas shows, not the node id. `workflow.service` already reads it from the
     * version's IR; this path reported `9f1c 4a2e …`, so the run returned by `POST /run` and the
     * same run read from `GET /workflows/:id/runs` disagreed about what the nodes were called.
     */
    const nodes = await this.pool.query<{
      node_id: string;
      label: string | null;
      state: WorkflowRun['state'];
      attempt: number;
      duration_ms: number | null;
      error: { message?: string } | null;
    }>(
      `SELECT rn.node_id, n.value->>'label' AS label, rn.state, rn.attempt, rn.duration_ms, rn.error
         FROM workflow_run_node rn
         JOIN workflow_run r ON r.id = rn.run_id
         LEFT JOIN workflow_version v ON v.id = r.version_id
         LEFT JOIN LATERAL (
           SELECT value
             FROM jsonb_array_elements(COALESCE(v.ir->'nodes', '[]'::jsonb)) AS value
            WHERE value->>'id' = rn.node_id
            LIMIT 1
         ) n ON TRUE
        WHERE rn.run_id = $1
        ORDER BY rn.node_id, rn.attempt`,
      [runId],
    );
    // An unfinished run is measured to now, as the list read does: `0` reads as "finished instantly"
    // and was the answer for a run that had been going for an hour.
    const finished = row.finished_at ?? new Date();
    return {
      id: row.id,
      workflowId: row.workflow_id,
      workflowName: row.workflow_name,
      version: row.version,
      trigger: row.trigger,
      state: row.state,
      startedAt: row.started_at.toISOString(),
      finishedAt: row.finished_at?.toISOString() ?? null,
      durationMs: Math.max(0, finished.getTime() - row.started_at.getTime()),
      idempotencyKey: row.idempotency_key ?? row.id,
      replayOf: row.replay_of,
      recordsProcessed: 0,
      nodes: nodes.rows.map((node) => ({
        nodeId: node.node_id,
        label: node.label ?? node.node_id,
        state: node.state,
        attempt: node.attempt,
        durationMs: node.duration_ms ?? 0,
        records: 0,
        error: node.error?.message ?? null,
      })),
      error: row.error?.message ?? null,
    };
  }

  async load(workflowId: string): Promise<Workflow> {
    const result = await this.pool.query<WorkflowRow>(
      `SELECT w.id, w.name, w.description, w.owner_idp_id, w.state, w.current_version_id,
              w.write_targets, w.created_at, w.updated_at,
              u.username AS owner_username, u.display_name AS owner_display_name
         FROM workflow w
         LEFT JOIN idp_user u ON u.idp_id = w.owner_idp_id
        WHERE w.id = $1`,
      [workflowId],
    );
    const row = result.rows[0];
    if (row === undefined) throw workflowNotFound(workflowId);
    const version = await this.currentVersion(workflowId);
    const scopes = await this.scopes(workflowId, null);
    const validation = validationOf(version);
    const lastRun = await this.pool.query<{ state: WorkflowRun['state']; started_at: Date }>(
      `SELECT state, started_at FROM workflow_run WHERE workflow_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [workflowId],
    );
    const ir = version.ir;
    return {
      id: row.id,
      name: row.name,
      // Shared with the collection GET: an absent description stays absent instead of becoming `''`
      // or `"<name>."`, and the owner is a name rather than the opaque identity id.
      description: normaliseDescription(row.description),
      owner: {
        id: row.owner_idp_id,
        name: ownerName(row.owner_display_name, row.owner_username, row.owner_idp_id),
      },
      state: row.state,
      version: version.version,
      irHash: formatIrHash(version.ir_hash),
      trigger: ir.trigger,
      writeTargets: await this.writeTargets(row.write_targets),
      /*
       * The mappings the node actually sends, not the ones filed on the node record. `setMappings`
       * writes a non-source node's mappings to its inbound edge (that is what `mappingsFor` and
       * `compile` read), and the read model returned the raw node — so the canvas said "No field
       * mapping yet" for a node with two, and an author re-entering them would have overwritten
       * values they could not see.
       */
      nodes: ir.nodes.map((node) => ({ ...node, mappings: mappingsFor(ir, node) })),
      edges: ir.edges,
      credentialScopes: scopes,
      // The persisted pass, never a fresh check: a read must not write, and `checkedAt` has to mean
      // "when the pass ran" rather than "when this response was built".
      validation,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      lastRunAt: lastRun.rows[0]?.started_at.toISOString() ?? null,
      lastRunState: lastRun.rows[0]?.state ?? null,
      enabled: row.state === 'active',
    };
  }

  /** `workflow.write_targets` is the record; `product` comes from the catalog, not from the key. */
  private async writeTargets(entryKeys: readonly string[]): Promise<Workflow['writeTargets']> {
    if (entryKeys.length === 0) return [];
    const result = await this.pool.query<{ entry_key: string; product: string | null }>(
      `SELECT t.entry_key, c.payload->>'product' AS product
         FROM unnest($1::text[]) AS t(entry_key)
         LEFT JOIN catalog_entry c ON c.key = t.entry_key
        ORDER BY t.entry_key`,
      [entryKeys],
    );
    return result.rows.map((row) => ({
      entryKey: row.entry_key,
      product: row.product ?? row.entry_key,
      mode: 'write' as const,
    }));
  }

  /**
   * The operations a deployed product publishes, in registry order (declared read: `registry_snapshot`).
   *
   * The registry snapshot is the projection the console's palette already renders (FR-5.2), so a
   * draft binds exactly what an operator could have picked. Reading the projection directly keeps
   * this to one indexed row instead of pulling every entry through M12's contract; entries that do
   * not carry a usable id/label/mode are skipped rather than guessed at.
   */
  private async discoveredOperations(instanceId: string): Promise<DiscoveredOperation[]> {
    const result = await this.pool.query<{ operations: unknown }>(
      `SELECT payload->'operations' AS operations FROM registry_snapshot WHERE instance_id = $1`,
      [instanceId],
    );
    const raw = result.rows[0]?.operations;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry): DiscoveredOperation[] => {
      if (typeof entry !== 'object' || entry === null) return [];
      const candidate = entry as { id?: unknown; label?: unknown; mode?: unknown };
      if (typeof candidate.id !== 'string' || candidate.id.length === 0) return [];
      if (typeof candidate.label !== 'string' || candidate.label.length === 0) return [];
      if (candidate.mode !== 'read' && candidate.mode !== 'write') return [];
      return [{ id: candidate.id, label: candidate.label, mode: candidate.mode }];
    });
  }

  private async instanceLabel(instanceId: string): Promise<{
    instanceId: string;
    entryKey: string;
    product: string;
    granularity: CredentialGranularity;
    granted: string[];
  }> {
    const result = await this.pool.query<{
      entry_key: string;
      product: string | null;
      granularity: string | null;
      granted: string[] | null;
    }>(
      // The granularity and the grants come from the database's own resolvers (migrations 0017 and
      // 0043), so authoring, the broker and invariant 4 answer "may this operation be written?" from
      // one recorded fact rather than three joins that can drift.
      `SELECT i.entry_key, c.payload->>'product' AS product, seamnex_effective_granularity(i.id) AS granularity,
              seamnex_granted_operations(i.id) AS granted
         FROM instance i
         LEFT JOIN catalog_entry c ON c.key = i.entry_key
        WHERE i.id = $1`,
      [instanceId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        detail: `No instance ${instanceId}.`,
        remediation: 'Pick a deployed product.',
      });
    }
    return {
      instanceId,
      entryKey: row.entry_key,
      product: row.product ?? row.entry_key,
      granularity: isCredentialGranularity(row.granularity) ? row.granularity : 'none',
      granted: row.granted ?? [],
    };
  }
}

/**
 * The IR hash is the content address used to dedupe versions.
 *
 * `JSON.stringify(ir, Object.keys(ir).sort())` reads like key ordering but is a *replacer
 * allowlist*: it keeps only the names `trigger`, `nodes` and `edges`, at every depth, so the IR
 * serialised to `{"edges":[],"nodes":[{}],"trigger":{}}`. Two versions with the same number of
 * nodes and edges therefore hashed alike — a rename, a mapping set, a trigger change — and
 * `ON CONFLICT (workflow_id, ir_hash) DO NOTHING` discarded the edit while the request answered
 * `200` and the audit row said the change succeeded. Nothing authored through the workflow API
 * was ever persisted.
 */
export function contentHash(ir: Ir): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(ir)))
    .digest('hex');
}

/** Stable serialisation: keys sorted at every depth, array order preserved. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonical(record[key])]),
  );
}

/**
 * Where one node sends its request: the broker, and the verb the catalog declares.
 *
 * A node's IR carries an entry key and an operation id, never an address and never a method
 * (FR-5.2: no URLs typed by the author), so these two values can only come from the platform's own
 * records — the registry projection and the operation inventory behind it.
 */
export type EgressAddress = {
  readonly url: string;
  readonly method: string;
};

/**
 * FR-5.7 — bounded retries per step.
 *
 * The defaults are the compiler's own, so a definition compiled without a configured policy still
 * retries: an operator who never sets the knobs gets the behaviour the requirement asks for, and a
 * test can pin the emitted node without building a config object.
 */
export type RetryPolicy = { readonly maxTries: number; readonly waitMs: number };

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxTries: 3, waitMs: 5_000 };

/** IR → n8n workflow JSON. One httpRequest node per IR node, one webhook or schedule trigger. */
export function compile(
  workflow: Workflow,
  ir: Ir,
  addresses: ReadonlyMap<string, EgressAddress>,
  credentials: ReadonlyMap<string, string> = new Map(),
  retry: RetryPolicy = DEFAULT_RETRY_POLICY,
): Record<string, unknown> {
  const nodes = ir.nodes.map((entry) => {
    /**
     * A write node sends what its edge maps, and nothing when it maps nothing: `sendBody: true`
     * with no body posted an empty object, so the product either refused the record or created a
     * blank one. `from` stays an n8n expression — the value is read from the previous node's item,
     * never baked into the definition.
     */
    const body = mappingsFor(ir, entry);
    /**
     * One body parameter per mapping, each value a whole expression (`={{ … }}`).
     *
     * A JSON *string* in `jsonBody` did not work: n8n does not interpolate `{{ … }}` inside it, and
     * prefixing the string with `=` does not either, so the literal text was sent — EspoCRM created a
     * contact named `{{ $json.data[0].firstName }} {{ $json.data[0].lastName }}`. The key/value body
     * is the one place where n8n resolves an expression per value and encodes the object itself, so
     * quoting is its problem, not the definition's.
     */
    const bodyParameters = body.map((mapping) => ({
      name: mapping.to,
      /*
       * FR-5.5: the value is the mapping, not just its path. `mappedValueExpression` applies the
       * declared conversion and the missing-value policy, and returns exactly `={{ $json.path }}`
       * for a mapping that declares neither — the path rule is shared with the console preview, so a
       * bracket path (`["first name"]`) never becomes `$json.["first name"]`.
       */
      value: mappedValueExpression(mapping),
    }));
    const address = addresses.get(entry.id);
    if (address === undefined) {
      throw new AppError({
        code: 'VALIDATION_FAILED',
        status: 422,
        detail: `Node "${entry.label}" has no address: its product publishes no callable endpoint for "${entry.operation ?? 'nothing'}".`,
        remediation:
          'Record the endpoint in the catalog entry (integration.operationInventory), rebuild the registry, then activate again.',
      });
    }
    const credentialId = entry.entryKey === null ? undefined : credentials.get(entry.entryKey);
    /*
     * The credential is a real id in n8n's store, created by activation just before this push. It
     * used to be the expression `{{ $json.credentialId }}`, which n8n cannot resolve: a credential
     * reference is read from the definition, never from the item, so every call failed before it
     * left the process.
     */
    const credentials_ =
      credentialId === undefined
        ? {}
        : {
            httpHeaderAuth: {
              id: credentialId,
              name: `seamnex ${entry.entryKey ?? 'product'} [${workflow.id}]`,
            },
          };
    return {
      name: entry.label,
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      position: [entry.x, entry.y],
      parameters: {
        method: address.method,
        url: address.url,
        /*
         * `credentials` alone is inert on an HTTP Request node: n8n only applies an attached
         * credential when the node is told which family to use. Without these two fields the request
         * went to the broker with no `Authorization` header at all, and every run failed with the
         * broker's `401 UNAUTHORIZED` — `durationMs: 0`, so the product was never called either.
         */
        authentication: 'genericCredentialType',
        genericAuthType: 'httpHeaderAuth',
        /*
         * FR-5.5 — a read must be parsed, because its item is what every downstream mapping reads.
         *
         * n8n parses `application/json` and turns anything else into `{ data: "<string>" }`, which
         * no `$json.<path>` can reach; OpenProject answers `application/hal+json`, so the second step
         * of a read→write workflow received a string blob and the target product refused the empty
         * body. Writes keep autodetect: a `204` answer must not turn a successful write into a node
         * error, and the broker already relabels every JSON body it relays.
         */
        options: {
          timeout: 30_000,
          ...(entry.mode === 'read' ? { response: { response: { responseFormat: 'json' } } } : {}),
        },
        sendBody: entry.mode === 'write' && bodyParameters.length > 0,
        ...(entry.mode === 'write' && bodyParameters.length > 0
          ? { specifyBody: 'keypair', bodyParameters: { parameters: bodyParameters } }
          : {}),
      },
      ...(credentialId === undefined ? {} : { credentials: credentials_ }),
      /*
       * FR-5.7 — bounded retries for a transient failure, and a hard stop once they are spent.
       *
       * Retrying here rather than by re-running the whole workflow is deliberate: a re-run would
       * repeat every step, including the writes that already landed. n8n's node retry re-sends the
       * one request that failed, and `waitBetweenTries` is a fixed wait — the fixed form is the
       * primitive the engine offers, recorded as a deviation in ADR-BE-30 rather than faked with a
       * sequence of nodes this compiler does not own.
       */
      retryOnFail: retry.maxTries > 1,
      ...(retry.maxTries > 1 ? { maxTries: retry.maxTries, waitBetweenTries: retry.waitMs } : {}),
      // Never continue past a failed write: the run's later nodes assume the earlier one succeeded.
      onError: 'stopWorkflow',
    };
  });

  const triggerNode = triggerNodeFor(workflow.id, ir.trigger);
  /*
   * A second entry point for `Run now`, on every definition whose own trigger is not a webhook.
   *
   * `N8nClient.trigger` starts a run by POSTing the webhook the compiler emits, because n8n's public
   * API has no run endpoint. A schedule or poll trigger compiled to a `scheduleTrigger` only, so the
   * button was offered for exactly those definitions and answered `503 ADAPTER_UNAVAILABLE — n8n has
   * no webhook registered` — the one thing an author wants before trusting a cron was the one thing
   * that could not work. The declared trigger stays the definition's trigger; this node only gives a
   * manual run somewhere to arrive.
   */
  const manualNode =
    ir.trigger.type === 'schedule' || ir.trigger.type === 'poll'
      ? manualTriggerNode(workflow.id)
      : null;
  const startNames = manualNode === null ? [triggerNode.name] : [triggerNode.name, manualNode.name];

  return {
    /*
     * The trailing `[<workflow id>]` is how this platform finds its own workflow again in n8n: the
     * name is the only field n8n returns on the list endpoint and preserves on update. Without it the
     * lookup could never match, so every activation created a duplicate and `deactivate` had nothing
     * to stop.
     */
    name: `${workflow.name} v${workflow.version} [${workflow.id}]`,
    // Appended, not prepended: `nodes[0]` is the definition's own trigger, and the manual entry
    // point is a convenience beside it rather than the thing the definition says starts it.
    nodes: manualNode === null ? [triggerNode, ...nodes] : [triggerNode, ...nodes, manualNode],
    connections: connectionMap(ir, startNames),
    settings: { executionOrder: 'v1', timezone: ir.trigger.timezone ?? 'UTC' },
    staticData: { irHash: workflow.irHash },
  };
}

/** The schedule `triggerFor` writes when the author picks `schedule`; kept identical to it. */
const DEFAULT_SCHEDULE_CRON = '0 2 * * *';

/**
 * The interval used only when an existing definition says `poll` without a value — a row written
 * before this rule existed. Validation blocks such a definition from (re)activating, so the fallback
 * keeps an already-compiled workflow runnable instead of silently turning it into a webhook again.
 */
const DEFAULT_POLL_MINUTES = 15;

type TriggerNode = {
  name: string;
  type: string;
  typeVersion: number;
  position: number[];
  parameters: Record<string, unknown>;
};

/**
 * FR-5.4: the trigger the execution engine actually gets.
 *
 * - `schedule` → a cron schedule, evaluated in the workflow's timezone (the document's `settings`).
 * - `poll` → an **interval** schedule at the stated minimum. This is the poller: the previous
 *   compiler emitted a webhook node for `poll`, so a workflow for a product with no event mechanism
 *   waited for a delivery that product could never send, and `minimumIntervalMinutes` was read by
 *   nobody.
 * - `webhook` and `manual` → the webhook node. `manual` must keep it: `N8nClient.trigger` starts a
 *   run by POSTing to `/webhook/<path>`, and n8n has no other run endpoint.
 *
 * A `schedule` or `poll` definition is named `Schedule` here rather than `Trigger` so that the second
 * webhook node — see `manualTriggerNode` — can keep the name n8n slugifies to `trigger`, which is the
 * route `N8nClient.trigger` asks for first.
 */
function triggerNodeFor(workflowId: string, trigger: WorkflowTrigger): TriggerNode {
  if (trigger.type === 'schedule') {
    return {
      name: 'Schedule',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      position: [-260, 0],
      parameters: {
        rule: {
          interval: [
            { field: 'cronExpression', expression: trigger.cron ?? DEFAULT_SCHEDULE_CRON },
          ],
        },
      },
    };
  }

  if (trigger.type === 'poll') {
    return {
      name: 'Schedule',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      position: [-260, 0],
      parameters: {
        rule: {
          interval: [
            {
              field: 'minutes',
              minutesInterval: trigger.minimumIntervalMinutes ?? DEFAULT_POLL_MINUTES,
            },
          ],
        },
      },
    };
  }

  return {
    name: 'Trigger',
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position: [-260, 0],
    parameters: { path: workflowId, httpMethod: 'POST' },
  };
}

/**
 * The webhook a scheduled definition needs so `Run now` has somewhere to arrive.
 *
 * Named `Trigger` on purpose: n8n slugs the node name into the webhook route, and
 * `N8nClient.trigger` asks for `<n8nWorkflowId>/trigger/<path>` before the single-process
 * `<path>`. Positioned below the declared trigger so the editor reads it as a second entry point.
 */
function manualTriggerNode(workflowId: string): TriggerNode {
  return {
    name: 'Trigger',
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position: [-260, 140],
    parameters: { path: workflowId, httpMethod: 'POST' },
  };
}

function connectionMap(ir: Ir, startNames: string[]): Record<string, unknown> {
  const connections: Record<string, { main: { node: string; type: string; index: number }[][] }> =
    {};
  for (const edge of ir.edges) {
    const source = ir.nodes.find((entry) => entry.id === edge.source);
    const target = ir.nodes.find((entry) => entry.id === edge.target);
    if (source === undefined || target === undefined) continue;
    const entry = (connections[source.label] ??= { main: [[]] });
    entry.main[0]?.push({ node: target.label, type: 'main', index: 0 });
  }

  /*
   * The trigger is never the source of an IR edge — it is not a node in the IR at all — so wiring
   * only the edges left it with no outgoing connection. n8n then starts at a node with nowhere to
   * go and reports the execution as *successful* having run nothing: the platform mirrored nothing,
   * the run stayed `running`, and no product was called while every surface said the workflow had
   * executed. Each root (a node no edge feeds) starts from **every** start node: a scheduled
   * definition has two (its schedule and the manual-run webhook), and an execution started from
   * either must run the same graph.
   */
  const fed = new Set(ir.edges.map((edge) => edge.target));
  const roots = ir.nodes.filter((entry) => !fed.has(entry.id));
  if (roots.length > 0) {
    for (const startName of startNames) {
      const start = (connections[startName] ??= { main: [[]] });
      for (const root of roots) {
        start.main[0]?.push({ node: root.label, type: 'main', index: 0 });
      }
    }
  }
  return connections;
}

function reachableFrom(ir: Ir): Set<string> {
  const reachable = new Set<string>();
  const queue = ir.nodes.slice(0, 1).map((entry) => entry.id);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || reachable.has(current)) continue;
    reachable.add(current);
    for (const edge of ir.edges.filter((candidate) => candidate.source === current)) {
      queue.push(edge.target);
    }
  }
  return reachable;
}

/** Same set of operations, whatever the order the nodes declared them in. */
function sameOperations(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((operation) => rightSet.has(operation));
}

function writeTargetsOf(ir: Ir): string[] {
  return [
    ...new Set(
      ir.nodes
        .filter((entry) => entry.mode === 'write' && entry.entryKey !== null)
        .map((entry) => entry.entryKey as string),
    ),
  ];
}

/**
 * FR-5.9 / §5.1 — the elevation a permitted write leaned on, as audit detail.
 *
 * Empty when the caller held standing authority: recording an elevation that was not used would
 * misstate the evidence, and the audit chain is the one place where "which authority was exercised"
 * has to be exact.
 */
function authorityDetail(evidence: WorkflowAuthorityEvidence): Record<string, unknown> {
  return evidence.elevations.length === 0 ? {} : { elevations: evidence.elevations };
}

/**
 * The trigger a new draft starts with. `config` used to be the literal `'Manual trigger'` for every
 * type, so a `schedule` workflow read `{type: "schedule", cron: "0 2 * * *", config: "Manual trigger"}`
 * — three fields contradicting each other in one object.
 */
function triggerFor(type: WorkflowTrigger['type']): WorkflowTrigger {
  const cron = type === 'schedule' ? '0 2 * * *' : null;
  const timezone = 'UTC';
  return {
    type,
    label: triggerLabel({ type, cron, timezone }),
    config: triggerConfig({ type, ...(cron === null ? {} : { cron }) }),
    timezone,
    ...(cron === null ? {} : { cron }),
  };
}

/**
 * The trigger in words the rest of the object agrees with.
 *
 * It used to be the constant `Every day at 02:00 UTC` for **any** schedule, so a definition holding
 * `cron 0 3 * * 1-5` evaluated in `Europe/Berlin` was listed as running daily at 02:00 UTC — the
 * inventory, the canvas header and the workspace header all repeated it, beside a `config` field
 * that said `cron 0 3 * * 1-5`. The label now reads the cron and the timezone it is evaluated in.
 */
function triggerLabel(update: Pick<WorkflowTriggerUpdate, 'type' | 'cron' | 'timezone'>): string {
  if (update.type === 'webhook') return 'On webhook delivery';
  if (update.type === 'poll') return 'On a poll interval';
  if (update.type === 'manual') return 'Manual';
  const cron = (update.cron ?? '').trim();
  const zone = update.timezone ?? 'UTC';
  if (cron.length === 0) return 'On a cron schedule';
  // `minute hour * * *` is the one shape worth spelling out; anything else is named by expression.
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(cron);
  const minute = Number(daily?.[1] ?? Number.NaN);
  const hour = Number(daily?.[2] ?? Number.NaN);
  if (!Number.isInteger(minute) || !Number.isInteger(hour)) return `Cron ${cron} (${zone})`;
  return `Every day at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${zone}`;
}

/** A plain object — what a record of a product's answer looks like. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** n8n's wrapper for a response body it did not parse: `{ data: "<text>" }` and nothing else. */
function isTextEnvelope(item: Record<string, unknown>): boolean {
  return Object.keys(item).length === 1 && typeof item['data'] === 'string';
}

function triggerConfig(update: WorkflowTriggerUpdate): string {
  if (update.cron !== null && update.cron !== undefined) return `cron ${update.cron}`;
  if (update.minimumIntervalMinutes !== null && update.minimumIntervalMinutes !== undefined) {
    return `every ${update.minimumIntervalMinutes} minute(s)`;
  }
  return triggerLabel(update);
}

/**
 * One IR node. `kind` distinguishes the entry point (`trigger`) from what acts on its output, and
 * `product` is the product **name** the schema asks for — it used to hold the entry key, so the
 * canvas read `D2 · no operation` where it should read `D2 · Mautic`.
 *
 * Without a discovered operation the label falls back to `"<product> (read|write)"`, and the node is
 * reported by the validator as `UNBOUND_NODE` rather than being quietly bound to an invented id.
 */
function node(input: {
  instanceId: string;
  kind: 'trigger' | 'action';
  product: string;
  entryKey: string;
  mode: 'read' | 'write';
  operation: DiscoveredOperation | null;
}): WorkflowNode {
  const operation = input.operation;
  return {
    id: randomUUID(),
    kind: input.kind,
    label: operation === null ? `${input.product} (${input.mode})` : operation.label,
    product: input.product,
    entryKey: input.entryKey,
    operation: operation?.id ?? null,
    mode: input.mode,
    x: input.kind === 'trigger' ? 0 : 260,
    y: 0,
    summary:
      operation === null
        ? `${input.mode} ${input.entryKey} with no operation bound (instance ${input.instanceId})`
        : `${operation.label} — ${input.entryKey} ${input.product} (instance ${input.instanceId})`,
    mappings: [],
  };
}

/**
 * FR-5.5 — compare mappings with cached product schemas.
 *
 * Exported because the rule is the contract, not an implementation detail: "an unknown target is an
 * error only where the product actually published a schema" is the sentence the ADR defends, and a
 * test should be able to pin it without a database or an HTTP call.
 */
export function mappingFieldIssues(
  ir: Ir,
  targets: readonly { node: WorkflowNode; instanceId: string; operation: string }[],
  snapshots: ReadonlyMap<string, { status: string; fields: unknown }>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const target of targets) {
    const row = snapshots.get(snapshotKey(target.instanceId, target.operation));
    const mappings = mappingsFor(ir, target.node);
    if (row === undefined || row.status !== 'available') {
      // Nothing is sent for a node without mappings; `EMPTY_MAPPINGS` already speaks for it, and a
      // second warning about an unknown schema would be noise on every unmapped draft node.
      if (mappings.length === 0) continue;
      issues.push(
        issue(
          target.node.id,
          'warning',
          'FIELD_SCHEMA_UNAVAILABLE',
          `Node "${target.node.label}" maps fields, but ${target.node.entryKey ?? 'the product'} published no field list for "${target.operation}".`,
          'The target names are not checked against the product. Open the mapper to read the schema again, or confirm the field names in the product.',
        ),
      );
      continue;
    }
    const known = fieldsOf(row.fields);
    const accepted = new Set(known.map((field) => field.name));
    /*
     * FR-5.6 "completeness of required mappings": the product published the list and marked a field
     * required, so a write that omits it is one the product will refuse on the first run — after
     * activation succeeded. This is an error only here, where the knowledge exists; a snapshot that
     * is missing or unavailable never produces it (ADR-BE-24 §2).
     */
    const written = new Set(mappings.map((mapping) => mapping.to));
    const uncovered = known.filter((field) => field.required && !written.has(field.name));
    if (uncovered.length > 0) {
      issues.push(
        issue(
          target.node.id,
          'error',
          'MISSING_REQUIRED_FIELD',
          `Node "${target.node.label}" sends no value for ${uncovered
            .map((field) => `"${field.name}"`)
            .join(
              ', ',
            )}, which ${target.node.entryKey ?? 'the product'} "${target.operation}" requires.`,
          'Map the required field(s), or remove the operation and pick one the step can satisfy.',
        ),
      );
    }
    const unknown = mappings.filter((mapping) => !accepted.has(mapping.to));
    if (unknown.length === 0) continue;
    const example = known
      .slice(0, 6)
      .map((field) => field.name)
      .join(', ');
    issues.push(
      issue(
        target.node.id,
        'error',
        'UNKNOWN_TARGET_FIELD',
        `Node "${target.node.label}" maps to ${unknown
          .map((mapping) => `"${mapping.to}"`)
          .join(
            ', ',
          )}, which ${target.node.entryKey ?? 'the product'} "${target.operation}" does not accept.`,
        example.length === 0
          ? 'Choose a field the operation publishes, then validate again.'
          : `Use a field the operation publishes (${example}${known.length > 6 ? ', …' : ''}), then validate again.`,
      ),
    );
  }
  return issues;
}

/**
 * FR-5.5 — a declared conversion or missing-value policy has to be one the compiler can emit.
 *
 * Exported and pure for the same reason as `mappingFieldIssues`: the rule is the contract. The
 * platform owns the transform catalogue, so an unrecognised name is an error — the same "strict where
 * the platform has knowledge" rule ADR-BE-24 §2 applies to target fields. A prose value
 * (`currency → EUR`) is documentation; it compiled to nothing before this check existed, and the
 * product silently received the unconverted value.
 *
 * Read nodes are not inspected: a read node sends no body, so its mappings are authoring notes the
 * compiler never reads, and refusing activation over them would block a definition that runs.
 */
export function mappingSemanticsIssues(ir: Ir): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const allowed = transformNames().join(', ');
  for (const node of ir.nodes) {
    if (node.mode !== 'write') continue;
    for (const mapping of mappingsFor(ir, node)) {
      const transform = normaliseTransform(mapping.transform);
      if (transform !== null && !isMappingTransform(transform)) {
        issues.push(
          issue(
            node.id,
            'error',
            'UNKNOWN_TRANSFORM',
            // Quoted as the author wrote it: they have to recognise the value to correct it, and the
            // catalogue's own comparison is case-insensitive.
            `Node "${node.label}" converts "${mapping.to}" with "${(mapping.transform ?? '').trim()}", which the platform cannot apply.`,
            `Use one of: ${allowed}. A description of the conversion is not a conversion.`,
          ),
        );
        // The default's type depends on the conversion, so it is judged only once that is known.
        continue;
      }
      const problem = defaultValueProblem(mapping);
      if (problem === null) continue;
      const blank = (mapping.defaultValue ?? '').trim().length === 0;
      issues.push(
        issue(
          node.id,
          'error',
          blank ? 'MISSING_DEFAULT_VALUE' : 'INVALID_DEFAULT_VALUE',
          problem,
          "Set a default in the target field's own units, or choose a different handling for a missing value.",
        ),
      );
    }
  }
  return issues;
}

/** The snapshot's `fields` column is JSONB written by our own adapters; keep only well-formed entries. */
function fieldsOf(value: unknown): FieldDescriptor[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is FieldDescriptor => {
    if (typeof entry !== 'object' || entry === null) return false;
    const candidate = entry as Record<string, unknown>;
    return typeof candidate['name'] === 'string';
  });
}

function issue(
  nodeId: string | null,
  severity: 'error' | 'warning',
  code: string,
  message: string,
  remediation: string,
): ValidationIssue {
  return { id: randomUUID(), nodeId, severity, code, message, remediation };
}

/**
 * The persisted pass, in the shape `WorkflowSchema.validation` declares. `validated_at IS NULL` is
 * "nobody has checked this", which is neither valid nor invalid — the console renders it as
 * `not validated` and keeps Activate disabled.
 */
function validationOf(version: VersionRow): {
  valid: boolean;
  checkedAt: string | null;
  issues: ValidationIssue[];
} {
  if (version.validated_at === null || version.validated_at === undefined) {
    return { valid: false, checkedAt: null, issues: [] };
  }
  const issues = Array.isArray(version.validation_issues) ? version.validation_issues : [];
  return {
    valid: issues.every((entry) => entry.severity !== 'error'),
    checkedAt: version.validated_at.toISOString(),
    issues,
  };
}

function validationResult(pass: ValidationPass) {
  return {
    valid: pass.issues.every((entry) => entry.severity !== 'error'),
    checkedAt: pass.checkedAt.toISOString(),
    issues: pass.issues,
  };
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

/**
 * The column stores "no description" as `NULL`. An empty or whitespace-only string is the same
 * absence, and storing it verbatim is what broke the read path.
 */
function emptyToNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.trim().length === 0 ? null : value;
}

function workflowNotFound(id: string): AppError {
  return new AppError({
    code: 'NOT_FOUND',
    detail: `No workflow ${id}.`,
    remediation: 'Refresh the workflow list.',
  });
}

function nodeNotFound(nodeId: string): AppError {
  return new AppError({
    code: 'NOT_FOUND',
    detail: `No node ${nodeId}.`,
    remediation: 'Reload the canvas; the node may have been deleted.',
  });
}

function internal(detail: string): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    detail,
    remediation: 'Retry; nothing was changed.',
  });
}

/** The sentence a failed run carries; an adapter refusal is the one an operator can act on. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
