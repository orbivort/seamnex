import { http, HttpResponse } from 'msw';
import { admissionVerdict, cronExpressionProblem, writeMode } from '@seamnex/domain';
import type {
  BreakGlassReveal,
  CredentialScopeMintResult,
  DeployPreview,
  MaintenanceWindow,
  OperationsResponse,
  PlatformRestoreStatus,
  TriggerEndpoint,
  Workflow,
  WorkflowNode,
  WriteGrant,
  WriteGrantState,
} from '@seamnex/domain';
import { at, PLATFORM_DOMAIN } from '../fixtures/context';
import { fieldFixture, sampleItemFor } from '../fixtures/field-snapshots';
import { exportArchiveBody, instanceExportsFor } from '../fixtures/instance-exports';
import { appendAudit, getState } from '../store';
import { DEPLOY_STEPS, enqueueJob } from './job-factory';
import { actorFor, problem, readBody, requireCapability, roleOf } from './utils';

/**
 * Phase 4 operations in the mock server.
 *
 * Two rules this file follows:
 *   - it is registered **before** the handlers it could shadow (`/instances/:id/:action`,
 *     `/workflows/:id/:action`, `/break-glass-sessions/:id/:action`), because a dynamic segment
 *     would otherwise swallow `triggers`, `nodes` and `reveal`;
 *   - the authoring endpoints acknowledge the edit and return the unchanged definition. The
 *     prototype canvas stays read-only (EX-2); pretending a node was added would make a screenshot
 *     disagree with the API, which is worse than an honest no-op.
 */
/**
 * The API files every authoring edit as a new version, moves an active workflow to `disabled` and
 * clears the validation stamp (`WorkflowAuthoringService.mutate`). The mock used to answer with the
 * definition unchanged, so the demo showed "ACTIVE / VERSION 4" immediately after the drawer
 * promised the save would disable the schedule — the one sentence this screen must never contradict.
 */
function fileVersion(workflow: Workflow): void {
  workflow.version += 1;
  workflow.state = workflow.state === 'active' ? 'disabled' : 'draft';
  workflow.validation = { valid: false, checkedAt: null, issues: [] };
  workflow.updatedAt = at(0);
}

/**
 * ADR-BE-45: the mock registry is a projection too, so a grant change has to reach it or the
 * workflow picker keeps showing the previous verdict until a page reload repopulates the store.
 */
function setRegistryWritable(instanceId: string, operation: string, writable: boolean): void {
  const entry = getState().registry.find((item) => item.instanceId === instanceId);
  if (!entry) return;
  const target = entry.operations.find((item) => item.id === operation);
  if (target !== undefined) target.writable = writable && target.mode === 'write';
  const anyWritable = entry.operations.some((item) => item.writable === true);
  entry.writeMode = writeMode(entry.credentialGranularity, anyWritable);
  entry.writeEligible = entry.writeMode !== 'none';
}

export const phase4Handlers = [
  // ---- 4A ------------------------------------------------------------------------------------
  /*
   * FR-1.13 / AC-20 — the export list and archive, registered here so the static `exports`
   * segment is matched before any `:id/:action` handler.
   *
   * The read is `instance.lifecycle` (R1 only), exactly like the action that produces the archive;
   * a seeded domain owner therefore gets the same refusal the API would send.
   */
  http.get('*/api/v1/instances/:id/exports', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'instance.lifecycle');
    if (guard) return guard;
    return HttpResponse.json(instanceExportsFor(String(params.id)));
  }),

  http.get('*/api/v1/instances/:id/exports/:exportId/archive', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'instance.lifecycle');
    if (guard) return guard;
    const exportId = String(params.exportId);
    return new HttpResponse(exportArchiveBody(String(params.id), exportId), {
      headers: {
        'content-type': 'application/gzip',
        'content-disposition': `attachment; filename="${exportId}.tar.gz"`,
        'cache-control': 'no-store',
      },
    });
  }),

  http.post('*/api/v1/instances/preview', async ({ request }) => {
    const guard = requireCapability(roleOf(request), 'instance.deploy');
    if (guard) return guard;
    const body = await readBody<{
      slug?: string;
      resources?: { cpu: number; memoryMb: number; diskMb: number };
    }>(request);
    const state = getState();
    const requested = body.resources ?? { cpu: 1, memoryMb: 1024, diskMb: 2048 };
    const capacity = state.capacity;

    // The same function the server and the wizard use, so the preview cannot disagree with the API.
    const outcome = admissionVerdict({
      host: {
        cpu: capacity.host.cpuCores,
        memoryMb: capacity.host.memoryMb,
        diskMb: capacity.host.diskMb,
      },
      reserve: {
        cpu: capacity.platformReserve.cpuCores,
        memoryMb: capacity.platformReserve.memoryMb,
        diskMb: capacity.platformReserve.diskMb,
      },
      allocated: {
        cpu: capacity.allocated.cpuCores,
        memoryMb: capacity.allocated.memoryMb,
        diskMb: capacity.allocated.diskMb,
      },
      request: requested,
      oversubscriptionFactor: capacity.oversubscriptionFactor,
    });

    // Integers, like the API: the shortfall schema is whole mebibytes, and `used - limits` is a
    // fraction as soon as the 95 %/90 % headroom ratios are applied.
    const limitsMb = {
      memoryMb: Math.round(outcome.limits.memoryMb),
      diskMb: Math.round(outcome.limits.diskMb),
    };
    const usedMb = {
      memoryMb: Math.round(outcome.used.memoryMb),
      diskMb: Math.round(outcome.used.diskMb),
    };

    const slugAvailable = !state.instances.some((instance) => instance.slug === body.slug);
    /*
     * FR-1.11: the demo data answers with the same blocker list the API computes, not only a
     * capacity verdict. A preview that reports `admissible: false` without naming the fact that
     * failed is a progress bar; the wizard renders these rows on the step that can fix them.
     */
    const blockers: DeployPreview['blockers'] = [
      ...(slugAvailable
        ? []
        : [
            {
              code: 'route_conflict' as const,
              field: 'slug',
              message: `The slug "${body.slug ?? ''}" is already published by another deployment.`,
              blocking: true,
            },
          ]),
      ...(outcome.admissible
        ? []
        : [
            {
              code: 'capacity' as const,
              field: 'resources',
              message: `${outcome.headline} ${outcome.detail}`.trim(),
              blocking: true,
            },
          ]),
    ];

    const admissible = blockers.length === 0;
    const preview: DeployPreview = {
      admissible,
      headline: admissible ? 'Ready to deploy' : (blockers[0]?.message ?? outcome.headline),
      detail: admissible
        ? 'Capacity, route, variables, secrets and policy were checked.'
        : (blockers[0]?.message ?? outcome.detail),
      shortfall: {
        cpuMilli: Math.max(0, Math.round((outcome.used.cpu - outcome.limits.cpu) * 1000)),
        memoryMb: Math.max(0, usedMb.memoryMb - limitsMb.memoryMb),
        diskMb: Math.max(0, usedMb.diskMb - limitsMb.diskMb),
      },
      capacitySource: 'measured',
      /*
       * The domain the rest of the platform publishes under. The review step asked the operator to
       * confirm `espocrm.platform.local` while the job it accepted provisioned
       * `espocrm.seamnex.local` — two different hosts for the one action being confirmed.
       */
      routeHost: `${body.slug ?? 'new-instance'}.${PLATFORM_DOMAIN}`,
      slugAvailable,
      policyVerdict: 'allowed',
      policyEvaluatedAt: at(0),
      policySource: 'local_evaluation',
      blockers,
      warnings: [],
      evaluatedAt: at(0),
    };
    return HttpResponse.json(preview);
  }),

  http.post('*/api/v1/catalog/:key/prefetch', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'metadata.manage');
    if (guard) return guard;
    return HttpResponse.json(
      enqueueJob({
        kind: 'prepull',
        instanceId: null,
        entryKey: String(params.key),
        label: `Prefetch ${String(params.key)}`,
        requestedBy: actorFor(roleOf(request)).name,
        summary:
          'Pre-pull the images this entry references so a deployment window is not spent downloading.',
        steps: DEPLOY_STEPS.slice(0, 2).concat('Pull images'),
      }),
      { status: 202 },
    );
  }),

  // ---- 4E triggers and credential scopes ------------------------------------------------------
  http.get('*/api/v1/instances/:id/triggers', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    void params;
    return HttpResponse.json([] as TriggerEndpoint[]);
  }),

  http.post('*/api/v1/instances/:id/triggers', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    const body = await readBody<{ eventName?: string; workflowId?: string }>(request);
    const endpoint: TriggerEndpoint = {
      id: `trg-${getState().jobs.length + 1}`,
      instanceId: String(params.id),
      workflowId: body.workflowId ?? null,
      eventName: body.eventName ?? 'record.created',
      state: 'active',
      registeredAt: at(0),
      url: `https://${String(params.id)}.${PLATFORM_DOMAIN}/hooks/${getState().jobs.length + 1}`,
      secret: 'shown-once-in-the-prototype',
    };
    return HttpResponse.json(endpoint);
  }),

  http.delete('*/api/v1/instances/:id/triggers/:triggerId', ({ request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    return new HttpResponse(null, { status: 204 });
  }),

  /**
   * FR-5.4 delivery ingress. The prototype has no endpoint table and no secret store, so the mock
   * cannot verify an HMAC — it demonstrates the *shape* of the exchange instead: an unsigned request
   * is refused with the same single message the API uses, and a signed one produces a receipt naming
   * the run it would have started. Never a `200 accepted` without a signature: that would teach a
   * reader the opposite of what the endpoint requires.
   */
  http.post('*/api/v1/trigger/:token', async ({ request }) => {
    const signature = request.headers.get('x-seamnex-signature');
    const bound = getState().workflows.find((workflow) => workflow.state === 'active');
    if (signature === null) {
      return problem(
        401,
        'UNAUTHORIZED',
        'The delivery could not be authenticated',
        'The delivery could not be authenticated.',
        'Sign the exact request body with the endpoint secret, in `x-seamnex-signature`.',
      );
    }
    return HttpResponse.json({
      accepted: true,
      reason: 'accepted',
      workflowId: bound?.id ?? null,
      runId: bound === undefined ? null : `run-${getState().workflowRuns.length + 1}`,
    });
  }),

  http.post('*/api/v1/instances/:id/credential-scopes', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    const body = await readBody<{ operations?: string[]; mode?: 'read' | 'write' }>(request);
    const minted: CredentialScopeMintResult = {
      scopeId: `scope-${getState().jobs.length + 1}`,
      secretRef: `secret://workflow/${String(params.id)}/${getState().jobs.length + 1}`,
      expiresAt: at(90 * 24 * 60),
      mode: body.mode ?? 'read',
      operations: body.operations ?? [],
    };
    return HttpResponse.json(minted);
  }),

  http.delete('*/api/v1/credential-scopes/:id', ({ request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    return new HttpResponse(null, { status: 204 });
  }),

  /*
   * ADR-BE-45 — the grant routes. The mock validates the same two things the API does before it
   * records a grant: the deployment must be `account` (a scoped product needs none), and the
   * operation must be a declared create with a `write` descriptor. The registry entry is updated in
   * the same call so the workflow picker sees the new verdict without a reload.
   */
  http.get('*/api/v1/instances/:id/write-grants', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    return HttpResponse.json(
      getState().writeGrants.filter(
        (grant) => grant.instanceId === String(params.id) && grant.revokedAt === null,
      ),
    );
  }),

  http.post('*/api/v1/instances/:id/write-grants', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    const instanceId = String(params.id);
    const entry = getState().registry.find((item) => item.instanceId === instanceId);
    if (!entry) {
      return problem(
        404,
        'NOT_FOUND',
        'No instance',
        `No deployment ${instanceId} exists.`,
        'Refresh the instance list.',
      );
    }
    if (entry.credentialGranularity !== 'account') {
      return problem(
        422,
        'VALIDATION_FAILED',
        'No grant is needed',
        `${entry.entryKey} does not issue account-wide credentials, so a write needs no grant.`,
        'Bind the operation directly; the product bounds the write itself (W1).',
      );
    }
    const body = await readBody<{
      operation?: string;
      justification?: string;
      maxPerHour?: number;
      reviewAt?: string;
    }>(request);
    const operation = body.operation ?? '';
    const declared = entry.operations.find((item) => item.id === operation);
    if (declared === undefined || declared.mode !== 'write' || declared.write === undefined) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'Not a bounded write',
        `${entry.entryKey} "${operation}" declares no write descriptor, so no grant can make it writable.`,
        'Declare integration.operationInventory[].write for the operation, rebuild the registry, then grant it.',
      );
    }
    if ((body.justification ?? '').trim().length < 20) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'Justification required',
        'A grant needs a written justification of at least 20 characters.',
        'State why this operation, and what bounds the risk.',
      );
    }

    const now = at(0);
    const grant: WriteGrantState = {
      instanceId,
      entryKey: entry.entryKey,
      operation,
      grantedBy: 'Project Administrator',
      justification: (body.justification ?? '').trim(),
      // No canonical descriptor in the mock; the seed reports it as current and so does a new grant.
      fieldsDigest: '0'.repeat(64),
      maxPerHour: body.maxPerHour ?? declared.write.maxPerHour,
      grantedAt: now,
      reviewAt: body.reviewAt ?? null,
      revokedAt: null,
      digestCurrent: true,
      declared: true,
    };
    const state = getState();
    const existing = state.writeGrants.findIndex(
      (item) => item.instanceId === instanceId && item.operation === operation,
    );
    if (existing === -1) state.writeGrants.push(grant);
    else state.writeGrants[existing] = grant;
    setRegistryWritable(instanceId, operation, true);
    return HttpResponse.json({
      instanceId,
      entryKey: grant.entryKey,
      operation,
      grantedBy: grant.grantedBy,
      justification: grant.justification,
      fieldsDigest: grant.fieldsDigest,
      maxPerHour: grant.maxPerHour,
      grantedAt: grant.grantedAt,
      reviewAt: grant.reviewAt,
      revokedAt: null,
    } satisfies WriteGrant);
  }),

  http.delete('*/api/v1/instances/:id/write-grants/:operation', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.credentials');
    if (guard) return guard;
    const instanceId = String(params.id);
    const operation = decodeURIComponent(String(params.operation));
    const state = getState();
    const index = state.writeGrants.findIndex(
      (item) => item.instanceId === instanceId && item.operation === operation,
    );
    if (index === -1) {
      return problem(
        404,
        'NOT_FOUND',
        'No live write grant',
        `No live write grant for "${operation}" on ${instanceId}.`,
        'Refresh the grant list.',
      );
    }
    state.writeGrants.splice(index, 1);
    setRegistryWritable(instanceId, operation, false);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/v1/workflow-approvals/:token/decision', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.approve');
    if (guard) return guard;
    const body = await readBody<{ decision?: 'approve' | 'reject' }>(request);
    void params;
    return HttpResponse.json({
      runId: 'run-2001',
      nodeId: 'node-approval',
      state: body.decision === 'reject' ? 'failed' : 'running',
      decidedAt: at(0),
    });
  }),

  // ---- 4E authoring (canvas remains read-only, EX-2) -----------------------------------------
  http.post('*/api/v1/workflows/:id/nodes', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    return workflowResponse(String(params.id));
  }),

  /*
   * The mapping drawer's operation select sends `operation`, `label` and `summary` together, so the
   * mock has to apply them: answering with the definition unchanged made the rail's one editable
   * control look broken, one screen after the same file was fixed to make the mapping save real.
   */
  http.patch('*/api/v1/workflows/:id/nodes/:nodeId', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    const workflow = getState().workflows.find((item) => item.id === String(params.id));
    if (!workflow) return workflowResponse(String(params.id));
    const nodeId = String(params.nodeId);
    const node = workflow.nodes.find((entry) => entry.id === nodeId);
    if (!node) {
      return problem(
        404,
        'NODE_NOT_FOUND',
        'Node not found',
        `No node ${nodeId} in this workflow.`,
        'Reload the workflow and try again.',
      );
    }
    const patch =
      await readBody<
        Partial<Pick<WorkflowNode, 'label' | 'operation' | 'mode' | 'summary' | 'x' | 'y'>>
      >(request);
    Object.assign(node, patch);
    fileVersion(workflow);
    return HttpResponse.json(workflow as Workflow);
  }),

  http.delete('*/api/v1/workflows/:id/nodes/:nodeId', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    return workflowResponse(String(params.id));
  }),

  /*
   * The mapping PUT used to answer with the unchanged workflow, which is exactly what a failed save
   * looks like: the drawer refetched and showed the old rows again. It now writes to the same array
   * the detail endpoint serves, and refuses a blank side the way `FieldMappingSchema` does.
   */
  http.put('*/api/v1/workflows/:id/nodes/:nodeId/mappings', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    const workflow = getState().workflows.find((item) => item.id === String(params.id));
    if (!workflow) return workflowResponse(String(params.id));
    const nodeId = String(params.nodeId);
    const node = workflow.nodes.find((entry) => entry.id === nodeId);
    if (!node) {
      return problem(
        404,
        'NODE_NOT_FOUND',
        'Node not found',
        `No node ${nodeId} in this workflow.`,
        'Reload the workflow and try again.',
      );
    }
    const body = await readBody<{
      mappings?: { from?: string; to?: string; transform?: string | null }[];
    }>(request);
    const incoming = body.mappings ?? [];
    const blank = incoming.some(
      (row) => (row.from ?? '').trim().length === 0 || (row.to ?? '').trim().length === 0,
    );
    if (blank) {
      return problem(
        422,
        'INVALID_MAPPING',
        'Every mapping needs both sides',
        'A mapping with an empty source path or target field cannot be compiled.',
        'Fill both sides of each row, or remove the row.',
      );
    }
    const mappings = incoming.map((row) => ({
      from: String(row.from).trim(),
      to: String(row.to).trim(),
      transform: row.transform ?? null,
    }));
    node.mappings = mappings;
    const inbound = workflow.edges.find((edge) => edge.target === nodeId);
    if (inbound) inbound.mappings = mappings;
    fileVersion(workflow);
    return HttpResponse.json(workflow as Workflow);
  }),

  http.get('*/api/v1/workflows/:id/nodes/:nodeId/fields', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    const workflow = getState().workflows.find((item) => item.id === String(params.id));
    if (!workflow) return workflowResponse(String(params.id));
    const node = workflow.nodes.find((entry) => entry.id === String(params.nodeId));
    if (!node) {
      return problem(
        404,
        'NODE_NOT_FOUND',
        'Node not found',
        `No node ${String(params.nodeId)} in this workflow.`,
        'Reload the workflow and try again.',
      );
    }
    const fixture = fieldFixture(node.entryKey, node.operation);
    return HttpResponse.json({
      nodeId: node.id,
      entryKey: node.entryKey,
      operation: node.operation,
      status: fixture.status,
      fields: fixture.fields,
      fetchedAt: at(0),
      detail: fixture.detail,
    });
  }),

  http.get('*/api/v1/workflows/:id/nodes/:nodeId/sample', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    const workflow = getState().workflows.find((item) => item.id === String(params.id));
    if (!workflow) return workflowResponse(String(params.id));
    const node = workflow.nodes.find((entry) => entry.id === String(params.nodeId));
    if (!node) {
      return problem(
        404,
        'NODE_NOT_FOUND',
        'Node not found',
        `No node ${String(params.nodeId)} in this workflow.`,
        'Reload the workflow and try again.',
      );
    }
    const inbound = workflow.edges.find((edge) => edge.target === node.id);
    const item = sampleItemFor(workflow.id);
    return HttpResponse.json({
      nodeId: node.id,
      sourceNodeId: inbound?.source ?? node.id,
      runId: item === null ? null : 'run-2041',
      capturedAt: item === null ? null : at(-0.25),
      item,
      truncated: false,
    });
  }),

  /**
   * FR-5.4: the trigger is a definition write, so the prototype cannot answer it with the unchanged
   * definition — the trigger panel would report a save that changed nothing. It applies the change
   * and files a version, exactly as `mutate` does on the API side, which is what makes the "validate,
   * then re-activate" notice the panel prints true.
   *
   * The refusals mirror `validate()`: a polling workflow without an interval, a scheduled one without
   * a cron, and a scheduled one whose cron the engine cannot compile all fail there, and inventing a
   * default or accepting the third here would teach the opposite of what the platform does.
   */
  http.put('*/api/v1/workflows/:id/trigger', async ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'workflow.author');
    if (guard) return guard;
    const workflow = getState().workflows.find((item) => item.id === String(params.id));
    if (!workflow) return workflowResponse(String(params.id));

    const body = await readBody<{
      type?: Workflow['trigger']['type'];
      cron?: string | null;
      timezone?: string | null;
      minimumIntervalMinutes?: number | null;
    }>(request);
    const type = body.type;
    if (type === undefined) {
      return problem(
        422,
        'TRIGGER_TYPE_MISSING',
        'The trigger type is required',
        'A trigger update must name webhook, schedule, poll or manual.',
        'Choose a trigger type on the Trigger tab.',
        [{ field: 'type', code: 'required', message: 'A trigger type is required.' }],
      );
    }

    const cron = type === 'schedule' ? (body.cron ?? workflow.trigger.cron ?? null) : null;
    if (type === 'schedule' && (cron ?? '').trim().length === 0) {
      return problem(
        422,
        'TRIGGER_CRON_MISSING',
        'A scheduled workflow needs a cron expression',
        'There is no default: the schedule the operator expects is the one they state.',
        'Enter a cron expression, for example "0 2 * * *".',
        [{ field: 'cron', code: 'required', message: 'A cron expression is required.' }],
      );
    }
    if (type === 'schedule' && cron !== null) {
      const cronProblem = cronExpressionProblem(cron);
      if (cronProblem !== null) {
        return problem(
          422,
          'TRIGGER_CRON_INVALID',
          'A scheduled workflow needs an expression the engine can compile',
          cronProblem,
          'Correct the expression, for example "0 2 * * *" for 02:00 daily.',
          [{ field: 'cron', code: 'invalid', message: cronProblem }],
        );
      }
    }
    const interval = type === 'poll' ? (body.minimumIntervalMinutes ?? null) : null;
    if (type === 'poll' && (interval ?? 0) < 1) {
      return problem(
        422,
        'TRIGGER_INTERVAL_MISSING',
        'A polling workflow needs a minimum interval',
        'A product with no event mechanism is read on a cadence; without one nothing starts the workflow.',
        'Enter the polling interval in minutes.',
        [
          {
            field: 'minimumIntervalMinutes',
            code: 'required',
            message: 'A positive interval in minutes is required.',
          },
        ],
      );
    }

    workflow.trigger = {
      type,
      label:
        type === 'schedule'
          ? 'Scheduled run'
          : type === 'poll'
            ? 'Poll on an interval'
            : type === 'webhook'
              ? 'On webhook delivery'
              : 'Manual run',
      config:
        type === 'schedule'
          ? `cron ${cron ?? ''}`
          : type === 'poll'
            ? `every ${interval ?? 0} minute(s)`
            : type === 'webhook'
              ? `/hooks/${workflow.id}`
              : 'run from the console',
      timezone: type === 'schedule' ? (body.timezone ?? 'UTC') : null,
      ...(cron === null ? {} : { cron }),
      ...(interval === null ? {} : { minimumIntervalMinutes: interval }),
    };
    fileVersion(workflow);
    appendAudit({
      action: 'workflow.trigger.updated',
      targetType: 'workflow',
      targetId: workflow.id,
      targetLabel: workflow.name,
      outcome: 'success',
      detail: `Trigger set to ${workflow.trigger.config}; version ${workflow.version} needs validating again.`,
      actor: actorFor(roleOf(request)),
    });
    return workflowResponse(String(params.id));
  }),

  // ---- 4F governance -------------------------------------------------------------------------
  http.post('*/api/v1/audit-events/verify', async ({ request }) => {
    const guard = requireCapability(roleOf(request), 'audit.verify');
    if (guard) return guard;
    const body = await readBody<{ fromSeq?: number; toSeq?: number }>(request);
    const fromSeq = body.fromSeq ?? 1;
    const toSeq = body.toSeq ?? fromSeq;
    return HttpResponse.json({
      fromSeq,
      toSeq,
      valid: true,
      firstBrokenSeq: null,
      checked: Math.max(0, toSeq - fromSeq + 1),
      verifiedAt: at(0),
    });
  }),

  http.post('*/api/v1/break-glass-sessions/:id/reveal', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'breakglass.request');
    if (guard) return guard;
    const session = getState().breakGlass.find((item) => item.id === String(params.id));
    if (!session || session.state !== 'active') {
      return problem(
        409,
        'STATE_CONFLICT',
        'The elevation is not active',
        'A credential is revealed only while the session is active.',
        'Approve the request first, then reveal within the granted window.',
      );
    }
    const reveal: BreakGlassReveal = {
      username: `bg-${session.instanceId}`,
      password: 'one-time-credential-shown-once',
      methodNote: 'Account created through the product API; password rotated on revocation.',
      expiresAt: at(1),
    };
    return HttpResponse.json(reveal);
  }),

  http.post('*/api/v1/admin/settings/alerts/:id/test', ({ params, request }) => {
    const guard = requireCapability(roleOf(request), 'alert.configure');
    if (guard) return guard;
    return HttpResponse.json({
      channelId: String(params.id),
      ok: true,
      detail: 'Test notification accepted by the channel.',
      deliveredAt: at(0),
    });
  }),

  /*
   * CL-05's three writes. They used to answer with a plausible `MaintenanceWindow` that was never
   * stored, so the invalidation the console performs straight afterwards re-read the unchanged
   * list and the new window simply vanished. They now write to the same array the list serves, and
   * refuse what the API refuses: an empty scope, an unparseable or reversed window, an instance
   * reference that resolves to nothing.
   */
  http.post('*/api/v1/admin/maintenance-windows', async ({ request }) => {
    const role = roleOf(request);
    const guard = requireCapability(role, 'maintenance.configure');
    if (guard) return guard;
    const body = await readBody<{
      scope?: string;
      instanceId?: string | null;
      startsAt?: string;
      endsAt?: string;
    }>(request);
    const scope = (body.scope ?? '').trim();
    if (scope.length === 0) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'A maintenance window needs a scope',
        'The record has no description of the work.',
        'Name the change the window covers.',
        [{ field: 'scope', code: 'minLength', message: 'At least one character.' }],
      );
    }
    const startsAt = body.startsAt ?? at(60);
    const endsAt = body.endsAt ?? at(120);
    const start = Date.parse(startsAt);
    const end = Date.parse(endsAt);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'Both ends must be instants',
        'A timestamp could not be read.',
        'Send an ISO-8601 UTC timestamp.',
      );
    }
    if (end <= start) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'A window must end after it starts',
        'The end is not after the start.',
        'Correct the end time.',
      );
    }
    const state = getState();
    const reference = body.instanceId?.trim() ?? '';
    const instance =
      reference === ''
        ? undefined
        : state.instances.find(
            (item) =>
              item.id === reference || item.slug === reference || item.entryKey === reference,
          );
    if (reference !== '' && instance === undefined) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'No deployed instance matches the reference',
        `"${reference}" is not an instance id, slug or entry key.`,
        'Choose an instance from the list, or leave it empty for a platform-wide window.',
        [{ field: 'instanceId', code: 'unknown', message: 'Instance does not exist.' }],
      );
    }
    const now = Date.parse(at(0));
    const window: MaintenanceWindow = {
      id: `mw-${460 + state.maintenance.length}`,
      scope,
      scopeLabel: instance === undefined ? scope : `${instance.product} — ${instance.slug}`,
      instanceId: instance?.id ?? null,
      title: instance === undefined ? scope : `${instance.product} maintenance`,
      startsAt,
      endsAt,
      createdBy: actorFor(role).name,
      state: now < start ? 'scheduled' : now < end ? 'active' : 'completed',
      suppressAlerts: now < end,
    };
    state.maintenance.unshift(window);
    appendAudit({
      action: 'maintenance.window.created',
      targetType: 'maintenance_window',
      targetId: window.id,
      targetLabel: window.title,
      outcome: 'success',
      detail: `${window.id} (${scope}) suppresses alerts from ${startsAt} to ${endsAt}.`,
      actor: actorFor(role),
    });
    return HttpResponse.json(window);
  }),

  http.patch('*/api/v1/admin/maintenance-windows/:id', async ({ params, request }) => {
    const role = roleOf(request);
    const guard = requireCapability(role, 'maintenance.configure');
    if (guard) return guard;
    const body = await readBody<{ startsAt?: string; endsAt?: string }>(request);
    const window = getState().maintenance.find((item) => item.id === String(params.id));
    if (window === undefined) {
      return problem(
        404,
        'NOT_FOUND',
        'The resource does not exist',
        `No live maintenance window ${params.id}.`,
        'Refresh the list.',
      );
    }
    if (window.state === 'completed') {
      return problem(
        409,
        'STATE_CONFLICT',
        'A finished window cannot be edited',
        `${window.id} is ${window.state}.`,
        'Schedule a new window instead.',
      );
    }
    const startsAt = body.startsAt ?? window.startsAt;
    const endsAt = body.endsAt ?? window.endsAt;
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      return problem(
        422,
        'VALIDATION_FAILED',
        'A window must end after it starts',
        'The end is not after the start.',
        'Correct the end time.',
      );
    }
    window.startsAt = startsAt;
    window.endsAt = endsAt;
    appendAudit({
      action: 'maintenance.window.updated',
      targetType: 'maintenance_window',
      targetId: window.id,
      targetLabel: window.title,
      outcome: 'success',
      detail: `${window.id} now runs from ${startsAt} to ${endsAt}.`,
      actor: actorFor(role),
    });
    return HttpResponse.json(window);
  }),

  http.delete('*/api/v1/admin/maintenance-windows/:id', ({ params, request }) => {
    const role = roleOf(request);
    const guard = requireCapability(role, 'maintenance.configure');
    if (guard) return guard;
    const window = getState().maintenance.find((item) => item.id === String(params.id));
    if (window === undefined || window.state === 'completed') {
      return problem(
        404,
        'NOT_FOUND',
        'The resource does not exist',
        `No live maintenance window ${params.id}.`,
        'Refresh the list.',
      );
    }
    /* Cancelled, not deleted: the state is how the record explains a suppressed alert. */
    window.state = 'completed';
    window.suppressAlerts = false;
    appendAudit({
      action: 'maintenance.window.cancelled',
      targetType: 'maintenance_window',
      targetId: window.id,
      targetLabel: window.title,
      outcome: 'success',
      detail: `${window.id} cancelled; alert delivery resumes.`,
      actor: actorFor(role),
    });
    return new HttpResponse(null, { status: 204 });
  }),

  // ---- 4C / 4D reads -------------------------------------------------------------------------
  http.get('*/api/v1/platform/restore-status', ({ request }) => {
    const guard = requireCapability(roleOf(request), 'recovery.view');
    if (guard) return guard;
    const status: PlatformRestoreStatus = {
      run: null,
      gate: {
        routesPublished: true,
        loginVerifiedAt: null,
        detail: 'No restore is running; product routes are published.',
      },
      generatedAt: at(0),
    };
    return HttpResponse.json(status);
  }),

  http.get('*/api/v1/registry/operations', ({ request }) => {
    const guard = requireCapability(roleOf(request), 'registry.view');
    if (guard) return guard;
    const target = new URL(request.url).searchParams.get('target') ?? '';
    const entry = getState().registry.find(
      (item) => item.instanceId === target || item.slug === target || item.entryKey === target,
    );
    const response: OperationsResponse = {
      target,
      operations: entry?.operations ?? [],
      eventModes: entry?.eventModes ?? [],
    };
    return HttpResponse.json(response);
  }),
];

function workflowResponse(id: string) {
  const workflow = getState().workflows.find((item) => item.id === id);
  if (!workflow) {
    return problem(
      404,
      'NOT_FOUND',
      'Workflow not found',
      `No workflow matches ${id}.`,
      'Refresh the workflow list.',
    );
  }
  return HttpResponse.json(workflow as Workflow);
}
