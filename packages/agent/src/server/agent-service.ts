import type { AgentIdentityRecord } from '../sessions/agent-identity';
import { inputTags } from '../sessions/input-tags';
import { createHash, randomUUID } from 'node:crypto';
import type * as API from '../contracts/agent-service';
import { AGENT_SERVICE_PROTOCOL } from '../contracts/agent-service';
import {
  readAgentServiceRequest,
  serviceWireCopy,
  freezeServiceSnapshot,
  serviceRequestFingerprint,
} from '../client/protocol';
import type { AgentRuntime } from '../runtime/agent-runtime';
import type { ServiceRequestStore } from '../sessions/service-request-store';
import { allHarnessRecords } from '../harness/store';
import { projectExecutionInvocations } from '../harness/invocation-projection';
import {
  AgentHostSenderSchema,
  isAgentMessageSender,
  safeAgentError,
  type AgentSendReceipt,
  type HarnessTask,
  type HarnessOwnerRequest,
  type MiaoAgentSession,
  type MiaoAgentEvent,
} from '../foundation/contracts/index';

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}
const copy = <T>(value: T): T => freezeServiceSnapshot(serviceWireCopy(value));
/** Pixels stay in the model transcript; activity observers receive image metadata only. */
function activityValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(activityValue);
  if (!value || typeof value !== 'object') return value;
  const object = value as Record<string, unknown>;
  const image = object.type === 'image' || object.kind === 'image';
  return Object.fromEntries(
    Object.entries(object).flatMap(([key, item]) =>
      image && (key === 'data' || key === 'base64') ? [] : [[key, activityValue(item)]],
    ),
  );
}
/** The trusted authentication adapter returns this identity outside the wire payload. */
function authenticatedCaller(value: unknown): API.AgentServiceCaller | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('CALLER_IDENTITY_INVALID', 'Invalid authenticated caller.');
  const caller = value as Record<string, unknown>;
  if (caller.kind === 'host') return AgentHostSenderSchema.parse(caller);
  if (
    caller.kind === 'agent' &&
    Object.keys(caller).every((key) => ['kind', 'agentId', 'sessionId'].includes(key)) &&
    typeof caller.agentId === 'string' &&
    caller.agentId.trim().length > 0 &&
    caller.agentId.length <= 200 &&
    typeof caller.sessionId === 'string' &&
    caller.sessionId.trim().length > 0 &&
    caller.sessionId.length <= 200
  )
    return { kind: 'agent', agentId: caller.agentId, sessionId: caller.sessionId };
  fail('CALLER_IDENTITY_INVALID', 'Invalid authenticated caller.');
}
/** Protocol and immutable projections over one Runtime; this class owns no work-state replica. */
export class AgentService implements API.AgentServiceEndpoint {
  readonly generation = randomUUID();
  private state: API.AgentServiceStatusSnapshot['state'] = 'starting';
  private recovered = false;
  private revision = 0;
  private sequence = 0;
  private startOperation?: Promise<void>;
  private closeOperation?: Promise<void>;
  private readonly closingRequests = new Set<string>();
  private readonly requests = new Map<
    string,
    { fingerprint: string; promise: Promise<API.AgentServiceResponse> }
  >();
  private readonly queries = new Map<
    string,
    { digest: string; promise: Promise<API.AgentServiceResponse> }
  >();
  // Only a fixed-size digest, so a completed query cannot pin its payload or response.
  private readonly queryIdentities = new Map<string, string>();
  private readonly listeners = new Set<{
    input: API.AgentServiceSubscription;
    listener: (event: API.AgentServiceEvent) => void;
    sequence: number;
  }>();
  private readonly history: API.AgentServiceEvent[] = [];
  private readonly unsubscribe: () => void;
  constructor(
    private readonly options: {
      runtime: AgentRuntime;
      requests: ServiceRequestStore;
      initialize?(): Promise<void>;
      finalize?(): Promise<void>;
      authorize?(
        request: API.AgentServiceRequest,
        caller?: API.AgentServiceCaller,
      ): Promise<API.AgentServiceCaller | void>;
    },
  ) {
    options.runtime.setServiceGeneration(this.generation);
    options.runtime.manager.closeAdmission();
    this.unsubscribe = options.runtime.events.subscribe((event) => {
      try {
        this.relayActivity(event);
      } catch {
        /* A malformed activity projection cannot suppress lifecycle events. */
      }
      void this.relay(event).catch(() => undefined);
    });
  }
  private get runtime() {
    return this.options.runtime;
  }
  status(): API.AgentServiceStatusSnapshot {
    return copy({
      generation: this.generation,
      state: this.state,
      revision: this.revision,
      recoveryCompleted: this.recovered,
      admissionOpen: this.state === 'ready',
    });
  }
  private changed() {
    this.revision++;
    this.emit('service.changed', this.status());
  }
  private async start(): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing')
      fail('SERVICE_CLOSED', 'The service no longer admits startup.');
    if (!this.startOperation)
      this.startOperation = (async () => {
        if (!this.options.requests.durable || !this.runtime.harness.store.durable)
          fail(
            'DURABLE_STORAGE_REQUIRED',
            'Agent service commands require durable request and execution storage.',
          );
        await this.options.initialize?.();
        await this.runtime.recoverHarness();
        this.recovered = true;
        if (this.state === 'closing' || this.state === 'closed') return;
        this.runtime.manager.openAdmission();
        this.state = 'ready';
        this.changed();
        void this.runtime.recoverHarness().catch(() => undefined);
      })().catch((error) => {
        if (this.state !== 'closing' && this.state !== 'closed') {
          this.state = 'failed';
          this.changed();
        }
        throw error;
      });
    return this.startOperation;
  }
  async close(mode: 'drain' | 'cancel' = 'cancel', closingRequestId?: string): Promise<void> {
    if (closingRequestId) this.closingRequests.add(closingRequestId);
    if (!this.closeOperation)
      this.closeOperation = (async () => {
        this.state = 'closing';
        this.runtime.manager.closeAdmission();
        this.changed();
        await this.startOperation?.catch(() => undefined);
        const pending: Promise<unknown>[] = [];
        for (const [id, entry] of this.requests)
          if (!this.closingRequests.has(id)) pending.push(entry.promise);
        for (const [id, entry] of this.queries)
          if (!this.closingRequests.has(id)) pending.push(entry.promise);
        await Promise.allSettled(pending);
        if (mode === 'drain')
          await Promise.all(
            (await this.runtime.manager.listSessions())
              .filter((session) => this.runtime.manager.hasSession(session.id))
              .map((session) => this.runtime.manager.getAgent(session.id).waitForIdle()),
          );
        await this.runtime.dispose();
        await this.options.finalize?.();
        this.state = 'closed';
        this.changed();
        this.unsubscribe();
      })();
    return this.closeOperation;
  }
  async handle(
    raw: API.AgentServiceRequest,
    boundCaller?: API.AgentServiceCaller,
  ): Promise<API.AgentServiceResponse> {
    const request = readAgentServiceRequest(raw);
    if (request.name !== 'service.start' && request.generation !== this.generation)
      return this.response(request, false, {
        code: 'SERVICE_GENERATION_MISMATCH',
        message: 'The request belongs to a different service generation.',
        retry: 'never',
      });
    const bound = authenticatedCaller(boundCaller);
    const callerBoundCommand =
      (request.kind === 'command' &&
        [
          'input.send',
          'input.cancel',
          'input.promote',
          'input.defer',
          'input.transfer',
          'context.compact',
          'child.send',
          'child.reply',
          'session.model.select',
          'identity.rename',
          'identity.bind',
          'identity.set-status',
        ].includes(request.name)) ||
      (request.kind === 'command' &&
        (request.name === 'input.pause' || request.name === 'input.resume') &&
        Boolean(request.payload.migrationId));
    let authorized: API.AgentServiceCaller | undefined;
    try {
      const authority = await this.options.authorize?.(request, bound);
      authorized = callerBoundCommand ? authenticatedCaller(authority) : undefined;
      if (authorized && bound && JSON.stringify(authorized) !== JSON.stringify(bound))
        fail('CALLER_IDENTITY_CONFLICT', 'Authenticated caller bindings disagree.');
    } catch (error) {
      const denied = error as { code?: string; message?: string };
      // A previously admitted request with this ID may already have had an effect.
      return this.response(request, false, {
        code: denied.code ?? 'AUTHORIZATION_DENIED',
        message: denied.message ?? 'Request authorization failed.',
        retry: 'never',
        ...(request.kind === 'command' ? { effect: 'not_applied' as const } : {}),
      });
    }
    const caller = authorized ?? bound;
    const fingerprint =
      serviceRequestFingerprint(request) +
      (callerBoundCommand && caller ? '\ncaller:' + JSON.stringify(caller) : '');
    if (request.kind === 'query') {
      const digest = createHash('sha256').update(fingerprint).digest('hex'),
        active = this.queries.get(request.requestId),
        known = active?.digest ?? this.queryIdentities.get(request.requestId);
      if ((active && active.digest !== digest) || (known !== undefined && known !== digest))
        return this.response(request, false, {
          code: 'REQUEST_ID_CONFLICT',
          message: 'This request id names different work.',
          retry: 'never',
        });
      if (active) return copy(await active.promise);
      if (this.requests.has(request.requestId))
        return this.response(request, false, {
          code: 'REQUEST_ID_CONFLICT',
          message: 'This request id names different work.',
          retry: 'never',
        });
      this.queryIdentities.set(request.requestId, digest);
      const attempt = { digest, promise: this.perform(request, fingerprint, caller) };
      this.queries.set(request.requestId, attempt);
      // Release the response and promise once the shared execution settles.
      void attempt.promise.then(
        () => {
          if (this.queries.get(request.requestId) === attempt)
            this.queries.delete(request.requestId);
        },
        () => {
          if (this.queries.get(request.requestId) === attempt)
            this.queries.delete(request.requestId);
        },
      );
      return copy(await attempt.promise);
    }
    const active = this.requests.get(request.requestId);
    if (active) {
      if (active.fingerprint !== fingerprint)
        return this.response(request, false, {
          code: 'REQUEST_ID_CONFLICT',
          message: 'This request id names different work.',
          retry: 'never',
        });
      const response = await active.promise;
      // request.get may have reconciled a durable queue receipt after the original reply failed.
      const reconciled =
        !response.ok && request.kind === 'command'
          ? this.options.requests.get(request.requestId)
          : null;
      return copy(
        reconciled?.generation === this.generation &&
          reconciled.fingerprint === fingerprint &&
          reconciled.response?.ok
          ? reconciled.response
          : response,
      );
    }
    if (this.queries.has(request.requestId) || this.queryIdentities.has(request.requestId))
      return this.response(request, false, {
        code: 'REQUEST_ID_CONFLICT',
        message: 'This request id names different work.',
        retry: 'never',
      });
    if (request.kind === 'command') {
      const saved = this.options.requests.get(request.requestId);
      if (saved) {
        if (saved.fingerprint !== fingerprint || saved.generation !== this.generation)
          return this.response(request, false, {
            code: 'REQUEST_ID_CONFLICT',
            message: 'The durable request belongs to another envelope or generation.',
            retry: 'after-query',
          });
        if (saved.response) return copy(saved.response);
        return this.response(request, false, {
          code: 'REQUEST_OUTCOME_UNKNOWN',
          message:
            'This request was admitted without a confirmed receipt. Query its actual target; it will not be replayed.',
          retry: 'after-query',
          effect: 'unknown',
        });
      }
    }
    if (
      request.kind === 'command' &&
      [
        'input.send',
        'input.cancel',
        'input.promote',
        'input.defer',
        'input.transfer',
        'child.send',
        'child.reply',
      ].includes(request.name) &&
      !this.runtime.manager.hasDurableInputJournal()
    )
      return this.response(request, false, {
        code: 'DURABLE_INPUT_JOURNAL_REQUIRED',
        message: 'The Session adapter must provide a durable input journal.',
        retry: 'never',
        effect: 'not_applied',
      });
    if (
      request.kind === 'command' &&
      request.name === 'context.compact' &&
      !this.runtime.manager.hasDurableTranscripts()
    )
      return this.response(request, false, {
        code: 'DURABLE_SESSION_STORE_REQUIRED',
        message: 'The Session adapter must persist transcripts and projections.',
        retry: 'never',
        effect: 'not_applied',
      });
    const promise = this.perform(request, fingerprint, caller);
    this.requests.set(request.requestId, { fingerprint, promise });
    return copy(await promise);
  }
  /** A trusted Host binds an already authenticated connection outside the wire payload. */
  bindAuthenticatedCaller(caller: API.AgentServiceCaller): API.AgentServiceEndpoint {
    const bound = copy(authenticatedCaller(caller)!);
    return Object.freeze({
      handle: (request: API.AgentServiceRequest) => this.handle(request, bound),
      subscribe: (
        input: API.AgentServiceSubscription,
        listener: (event: API.AgentServiceEvent) => void,
      ) => {
        if (bound.kind === 'agent') {
          if (
            (input.agentId && input.agentId !== bound.agentId) ||
            (input.sessionId && input.sessionId !== bound.sessionId)
          )
            fail(
              'CALLER_IDENTITY_MISMATCH',
              'The subscription must match the authenticated Agent Session.',
            );
          return this.subscribe(
            { ...input, agentId: bound.agentId, sessionId: bound.sessionId },
            listener,
          );
        }
        return this.subscribe(input, listener);
      },
    });
  }
  private response(
    request: API.AgentServiceRequest,
    ok: boolean,
    value: unknown,
  ): API.AgentServiceResponse {
    return copy({
      protocol: AGENT_SERVICE_PROTOCOL,
      kind: 'response',
      operation: request.kind,
      name: request.name,
      requestId: request.requestId,
      generation: this.generation,
      ...(ok ? { ok: true, result: value } : { ok: false, error: value }),
    } as API.AgentServiceResponse);
  }
  private async perform(
    request: API.AgentServiceRequest,
    fingerprint: string,
    caller?: API.AgentServiceCaller,
  ): Promise<API.AgentServiceResponse> {
    let admitted = false;
    try {
      if (request.kind === 'command') {
        if (!this.options.requests.durable)
          fail('DURABLE_STORAGE_REQUIRED', 'A command cannot receive a false durable receipt.');
        this.options.requests.begin({
          requestId: request.requestId,
          generation: this.generation,
          name: request.name,
          fingerprint,
          status: 'pending',
          revision: 0,
          response: null,
          ...(request.name === 'input.send' ? { inputTarget: request.payload.target } : {}),
          ...(request.name === 'input.cancel' ? { inputCancellation: request.payload } : {}),
          ...(request.name === 'input.transfer' ? { inputTransfer: request.payload } : {}),
          ...(request.name === 'session.create'
            ? {
                sessionCreate: {
                  workspaceId: request.payload.workspaceId,
                  agentId: request.payload.agentId,
                },
              }
            : {}),
        });
        admitted = true;
      }
      if (
        request.name !== 'service.start' &&
        request.name !== 'service.status' &&
        request.name !== 'request.get'
      ) {
        if (request.name === 'service.ready') {
          if (!this.startOperation)
            fail('SERVICE_NOT_STARTED', 'Start the service before waiting for readiness.');
          await this.startOperation;
        } else if (this.state !== 'ready')
          throw Object.assign(new Error('The service has not opened admission.'), {
            code: 'SERVICE_NOT_READY',
            effect: 'not_applied',
          });
      }
      const result =
        request.kind === 'query'
          ? await this.query(request.name, request.payload as any, caller)
          : await this.command(request.name, request.payload as any, request.requestId, caller);
      const response = this.response(request, true, result);
      if (admitted) this.options.requests.settle(request.requestId, response);
      return response;
    } catch (error) {
      const candidate = error as {
        code?: string;
        message?: string;
        effect?: 'not_applied' | 'unknown';
      };
      const response = this.response(request, false, {
        code: candidate.code ?? 'AGENT_SERVICE_ERROR',
        message: candidate.message ?? 'The Agent service request failed.',
        retry: admitted ? 'after-query' : 'never',
        ...(admitted
          ? { effect: candidate.effect === 'not_applied' ? 'not_applied' : 'unknown' }
          : {}),
      });
      if (admitted)
        try {
          this.options.requests.settle(request.requestId, response);
        } catch {
          /* The pending durable intent remains the honest outcome. */
        }
      return response;
    }
  }
  private receipt(requestId: string): API.AgentDurableReceipt {
    return { requestId, generation: this.generation, durable: true };
  }
  private identity(value: AgentIdentityRecord): API.AgentIdentitySnapshot {
    return copy({
      agentId: value.id,
      workspaceId: value.workspaceId,
      parentAgentId: value.parentAgentId,
      bindingId: value.bindingId,
      name: value.name,
      status: value.status,
      revision: (value as { revision?: number }).revision ?? 0,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    });
  }
  private async session(reference: API.AgentSessionReference): Promise<MiaoAgentSession> {
    const value = await this.runtime.manager.sessionSnapshot(reference.sessionId);
    if (
      !value ||
      value.workspaceId !== reference.workspaceId ||
      value.agentId !== reference.agentId
    )
      fail('SESSION_BINDING_MISMATCH', 'The Session does not match the requested identity.');
    return value;
  }
  private async sessionView(value: MiaoAgentSession): Promise<API.AgentSessionSnapshot> {
    return copy({
      workspaceId: value.workspaceId,
      agentId: value.agentId,
      sessionId: value.id,
      title: value.title ?? null,
      model: value.model,
      revision: await this.runtime.manager.sessionRevision(value.id),
      loaded: this.runtime.manager.hasSession(value.id),
      running:
        this.runtime.manager.hasSession(value.id) &&
        this.runtime.manager.getAgent(value.id).isRunning(),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    });
  }
  private task(value: HarnessTask): API.AgentTaskSnapshot {
    const lastExecutionId = value.checkpoint.lastExecutionId;
    const lastExecution =
      typeof lastExecutionId === 'string'
        ? this.runtime.harness.store.get('execution', lastExecutionId)
        : null;
    const settledEffectRecovery =
      value.status === 'interrupted' &&
      value.checkpoint.ownerAnswerReadOnly === true &&
      lastExecution?.taskId === value.id &&
      lastExecution.workspaceId === value.workspaceId &&
      lastExecution.sessionId === value.sessionId &&
      lastExecution.agentId === value.agentId &&
      lastExecution.status === 'succeeded';
    return copy({
      workspaceId: value.workspaceId,
      agentId: value.agentId,
      sessionId: value.sessionId,
      taskId: value.id,
      executionId:
        typeof value.checkpoint.neutralExecutionId === 'string'
          ? value.checkpoint.neutralExecutionId
          : typeof value.checkpoint.lastExecutionId === 'string'
            ? value.checkpoint.lastExecutionId
            : null,
      parentTaskId: value.parentTaskId,
      requestedByAgentId: value.requestedByAgentId,
      title: value.title,
      status: value.status,
      ...(value.status === 'interrupted' &&
      (value.checkpoint.effectRecoveryPending === true || settledEffectRecovery)
        ? { effectRecoveryPending: true }
        : {}),
      revision: value.revision,
      result: value.result ?? null,
      failure: value.failure ?? null,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    });
  }
  private taskTarget(target: API.AgentTaskTarget | API.AgentTaskReference): HarnessTask {
    const value = this.runtime.harness.store.get('task', target.taskId);
    if (
      !value ||
      value.workspaceId !== target.workspaceId ||
      value.agentId !== target.agentId ||
      value.sessionId !== target.sessionId ||
      this.task(value).executionId !== target.executionId ||
      ('expectedRevision' in target && value.revision !== target.expectedRevision)
    )
      fail('TASK_BINDING_MISMATCH', 'The exact Task attempt or revision changed.');
    return value;
  }
  private async child(
    parent: API.AgentSessionReference & { agentId: string },
    id: string,
  ): Promise<API.AgentChildSnapshot | null> {
    await this.session(parent);
    const value = (await this.runtime.listChildWork(parent.sessionId, true)).find(
      (child) => child.childId === id,
    );
    if (!value?.ownerAgentId) return null;
    const rows = allHarnessRecords(this.runtime.harness.store, 'journal', {
      sessionId: value.sessionId,
      journalTypes: ['session.child-work'],
    });
    const relation = rows[0];
    const current = this.runtime.harness.currentTask(value.sessionId);
    return copy({
      workspaceId: parent.workspaceId,
      childId: value.childId,
      ownerAgentId: value.ownerAgentId,
      sessionId: value.sessionId,
      parentAgentId: parent.agentId,
      parentSessionId: parent.sessionId,
      parentTaskId:
        typeof relation?.data.parentTaskId === 'string'
          ? relation.data.parentTaskId
          : relation?.data.parentTaskId === null
            ? null
            : typeof relation?.data.taskId === 'string'
              ? (this.runtime.harness.store.get('task', relation.data.taskId)?.parentTaskId ?? null)
              : null,
      identityMode: value.ownerAgentId === parent.agentId ? 'legacy-shared' : 'independent',
      // What that child was actually given, so a parent does not have to guess its surface.
      tools: value.tools,
      toolsSource: value.toolsSource,
      toolsTaskId: value.toolsTaskId,
      toolsAssembledAt: value.toolsAssembledAt,
      kind: value.kind,
      initialTaskId: typeof relation?.data.taskId === 'string' ? relation.data.taskId : null,
      currentTaskId: current?.id ?? null,
      title: value.title,
      loaded: this.runtime.manager.hasSession(value.sessionId),
      unloaded: value.unloaded,
      revision: current?.revision ?? 0,
      createdAt: value.createdAt,
      updatedAt: current?.updatedAt ?? value.createdAt,
    });
  }
  private async childTarget(
    target: API.AgentChildReference | API.AgentChildTarget,
  ): Promise<API.AgentChildSnapshot> {
    const value = await this.child(
      {
        workspaceId: target.workspaceId,
        agentId: target.parentAgentId,
        sessionId: target.parentSessionId,
      },
      target.childId,
    );
    if (
      !value ||
      value.ownerAgentId !== target.ownerAgentId ||
      value.sessionId !== target.sessionId ||
      value.parentTaskId !== target.parentTaskId ||
      ('expectedRevision' in target && value.revision !== target.expectedRevision)
    )
      fail('CHILD_BINDING_MISMATCH', 'The child instance or parent binding changed.');
    return value;
  }
  private owner(value: HarnessOwnerRequest): API.AgentOwnerRequestSnapshot {
    return copy({
      workspaceId: value.workspaceId,
      agentId: value.agentId,
      sessionId: value.sessionId,
      taskId: value.taskId,
      executionId: value.executionId,
      requestId: value.id,
      toolCallId: value.toolCallId,
      question: value.question,
      options: value.options,
      status: value.status,
      answer: value.answer,
      revision: value.revision,
      checkpointReady: value.checkpointReady,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    });
  }
  private async input(target: API.AgentSessionReference): Promise<API.AgentInputSnapshot> {
    await this.session(target);
    const routing = await this.runtime.manager.resolveInputTarget(target.sessionId);
    const deliveryTarget = { ...target, sessionId: routing.sessionId };
    const record = await this.session(deliveryTarget);
    const manager = this.runtime.manager;
    // A loaded/available model can materialize the exact revision needed by CAS.
    // With no model, a cold queue is still locally readable; mutations continue
    // to validate the revision when execution becomes available.
    if (manager.hasSession(deliveryTarget.sessionId) || this.runtime.models.hasModel(record.model))
      await manager.prepareInput(deliveryTarget.sessionId);
    const journal = await manager.inputJournalSnapshot(deliveryTarget.sessionId);
    const originalJournal =
      routing.sessionId === target.sessionId
        ? journal
        : await this.runtime.manager.persistedInputJournalSnapshot(target.sessionId);
    const quarantinedInputs = [
      { journal, owner: deliveryTarget },
      ...(originalJournal && originalJournal !== journal
        ? [{ journal: originalJournal, owner: target }]
        : []),
    ].flatMap(({ journal: saved, owner }): API.AgentQuarantinedInput[] =>
      Object.values(saved?.quarantinedInputs ?? {}).map((item) => ({
        ...owner,
        inputId: item.id,
        requestId:
          Object.entries(saved?.receipts ?? {}).find(
            ([, value]) => value.receipt.inputId === item.id,
          )?.[0] ?? null,
        text: item.text,
        images: item.images.map((image) => ({ type: 'image' as const, ...image })),
        source: item.source ?? 'owner',
        sender: item.sender ?? null,
        createdAt: item.createdAt,
        reason: saved?.quarantineReasons?.[item.id] ?? 'unknown_delivery',
        batchInputIds: saved?.batches?.[item.id] ?? [item.id],
      })),
    );
    const requestIds = new Map(
      Object.entries(journal?.receipts ?? {}).map(([requestId, value]) => [
        value.receipt.inputId,
        requestId,
      ]),
    );
    const items = (journal?.state.pending ?? []).map((entry) => ({
      kind: entry.kind,
      item: entry.message,
      deliveryState:
        entry.kind === 'queue' && entry.unknownDelivery
          ? ('unknown' as const)
          : ('pending' as const),
    }));
    const pending = items
      .filter(({ item }) => !item.ownerAnswer)
      .map(({ kind, item, deliveryState }) => {
        const requestId = requestIds.get(item.id);
        if (!requestId)
          fail('INPUT_RECEIPT_UNAVAILABLE', 'The pending input has no persisted request receipt.');
        return {
          inputId: item.id,
          requestId,
          text: item.text,
          kind,
          deliveryState,
          sessionBound:
            item.exactSession === true ? true : item.exactSession === undefined ? false : null,
          createdAt: item.createdAt,
          updatedAt: kind === 'queue' && 'updatedAt' in item ? item.updatedAt : null,
          runId: kind === 'steer' && 'runId' in item ? item.runId : null,
          images: item.images.map((image) => ({ type: 'image' as const, ...image })),
          source: item.source ?? 'owner',
          senderAgentId: isAgentMessageSender(item.sender) ? item.sender.agentId : null,
          senderSessionId: isAgentMessageSender(item.sender) ? item.sender.sessionId : null,
          sender: item.sender ?? null,
        };
      });
    return copy({
      ...target,
      deliveryTarget,
      transfer: {
        status: routing.sessionId === target.sessionId ? 'current' : 'transferred',
        requestId: routing.requestId,
      },
      migrationHolds: Object.keys(journal?.migrationHolds ?? {}),
      revision: journal?.revision ?? 0,
      paused: journal?.state.paused ?? null,
      writeInFlight: journal?.state.writeInFlight ?? false,
      recovery: journal
        ? {
            dispatchInputIds: journal.dispatch
              ? (journal.dispatch.inputIds ?? [journal.dispatch.inputId])
              : [],
            heldOwnerAnswerInputIds: Object.keys(journal.heldOwnerAnswers ?? {}),
            unknownDeliveryInputIds: journal.state.pending.flatMap((entry) =>
              entry.kind === 'queue' && entry.unknownDelivery ? [entry.message.id] : [],
            ),
            quarantinedInputIds: quarantinedInputs.map((item) => item.inputId),
            quarantinedInputs,
          }
        : null,
      pending,
    });
  }
  private async inputTask(
    payload: API.AgentServiceQueryMap['input.task.get']['input'],
  ): Promise<API.AgentInputTaskSnapshot | null> {
    await this.session(payload.target);
    const routing = await this.runtime.manager.resolveInputTarget(payload.target.sessionId);
    const deliveryTarget = { ...payload.target, sessionId: routing.sessionId };
    const journal = await this.runtime.manager.persistedInputJournalSnapshot(
      deliveryTarget.sessionId,
    );
    let requestId = payload.requestId;
    if (!requestId) {
      const matches = Object.entries(journal?.receipts ?? {}).filter(
        ([, value]) => value.receipt.inputId === payload.inputId,
      );
      if (matches.length > 1)
        fail('INPUT_RECEIPT_BINDING_MISMATCH', 'The input id belongs to conflicting requests.');
      requestId = matches[0]?.[0];
    }
    if (!requestId) return null;
    const request = this.options.requests.get(requestId);
    if (!request) return null;
    if (request.name !== 'input.send')
      fail('REQUEST_NOT_INPUT', 'This durable request does not deliver a Session input.');
    if (
      request.inputTarget &&
      (request.inputTarget.workspaceId !== payload.target.workspaceId ||
        request.inputTarget.agentId !== payload.target.agentId ||
        request.inputTarget.sessionId !== payload.target.sessionId)
    )
      fail('INPUT_RECEIPT_BINDING_MISMATCH', 'The input request belongs to another Session.');
    if (
      payload.originalGeneration !== undefined &&
      request.generation !== payload.originalGeneration
    )
      fail('REQUEST_GENERATION_MISMATCH', 'The request id belongs to another original generation.');

    const originalJournal =
      deliveryTarget.sessionId === payload.target.sessionId
        ? journal
        : await this.runtime.manager.persistedInputJournalSnapshot(payload.target.sessionId);
    const savedInput = originalJournal?.receipts[requestId] ?? journal?.receipts[requestId];
    if (!request.inputTarget && !savedInput && !request.response?.ok)
      fail('INPUT_BINDING_UNVERIFIED', 'The older request has no durable Session binding.');
    let inputId = savedInput?.receipt.inputId ?? null;
    let confirmedInput: API.AgentInputReceipt | undefined;
    let notApplied = false;
    if (request.response?.ok) {
      const result = request.response.result as API.AgentInputReceipt;
      if (
        !result ||
        !result.target ||
        result.requestId !== request.requestId ||
        result.generation !== request.generation ||
        result.target.workspaceId !== payload.target.workspaceId ||
        result.target.agentId !== payload.target.agentId ||
        result.target.sessionId !== payload.target.sessionId ||
        typeof result.inputId !== 'string' ||
        !result.inputId
      )
        fail(
          'INPUT_RECEIPT_BINDING_MISMATCH',
          'The confirmed send receipt does not match the exact Session request.',
        );
      if (inputId && inputId !== result.inputId)
        fail(
          'INPUT_RECEIPT_BINDING_MISMATCH',
          'The persisted input journal conflicts with its service receipt.',
        );
      inputId = result.inputId;
      confirmedInput = result;
    } else if (request.response && !request.response.ok) {
      notApplied = request.response.error.effect === 'not_applied';
    }
    if (payload.inputId && inputId && payload.inputId !== inputId)
      fail('INPUT_RECEIPT_BINDING_MISMATCH', 'The input id does not belong to the requested send.');

    const retained = journal?.state.pending.find((entry) => entry.message.id === inputId)?.message;
    const source = savedInput?.receipt.source ?? confirmedInput?.source ?? retained?.source ?? null;
    const sender = savedInput?.receipt.sender ?? confirmedInput?.sender ?? retained?.sender ?? null;
    const make = (
      state: API.AgentInputTaskSnapshot['state'],
      task: API.AgentInputTaskSnapshot['task'] = null,
    ): API.AgentInputTaskSnapshot => ({
      requestId: request.requestId,
      originalGeneration: request.generation,
      target: payload.target,
      deliveryTarget,
      transfer: {
        status: routing.sessionId === payload.target.sessionId ? 'current' : 'transferred',
        requestId: routing.requestId,
      },
      inputId,
      requestStatus: request.status,
      source,
      sender,
      state,
      task,
    });
    if (notApplied && !inputId) return make('not_applied');
    if (!inputId) return make(request.status === 'pending' ? 'request_pending' : 'unknown');

    let associatedTaskId =
      originalJournal?.taskAssociations?.[inputId]?.taskId ??
      journal?.taskAssociations?.[inputId]?.taskId;
    // Older records can still be resolved when the original Task checkpoint retained the exact input id.
    const legacyMatches = allHarnessRecords(this.runtime.harness.store, 'task', {
      sessionId: payload.target.sessionId,
    }).filter((task) => {
      const batch = task.checkpoint.inputBatch;
      const inBatch =
        Array.isArray(batch) &&
        batch.some(
          (item) =>
            !!item && typeof item === 'object' && 'inputId' in item && item.inputId === inputId,
        );
      const child = task.checkpoint.childMessage;
      const admitted = task.checkpoint.parentMessageAdmitted;
      const inChild =
        !!child && typeof child === 'object' && 'inputId' in child && child.inputId === inputId;
      const inAdmitted =
        !!admitted &&
        typeof admitted === 'object' &&
        'inputId' in admitted &&
        admitted.inputId === inputId;
      return inBatch || inChild || inAdmitted;
    });
    const legacyTaskIds = [...new Set(legacyMatches.map((task) => task.id))];
    if (
      legacyTaskIds.length > 1 ||
      (associatedTaskId && legacyTaskIds.some((id) => id !== associatedTaskId))
    )
      fail('INPUT_TASK_ASSOCIATION_CONFLICT', 'The durable input is linked to conflicting Tasks.');
    associatedTaskId ??= legacyTaskIds[0];
    if (associatedTaskId) {
      const task = this.runtime.harness.store.get('task', associatedTaskId);
      if (
        !task ||
        task.workspaceId !== payload.target.workspaceId ||
        task.agentId !== payload.target.agentId ||
        (task.sessionId !== payload.target.sessionId && task.sessionId !== deliveryTarget.sessionId)
      )
        fail(
          'INPUT_TASK_BINDING_MISMATCH',
          'The input association points outside the requested Session.',
        );
      return make('associated', {
        workspaceId: task.workspaceId,
        agentId: task.agentId,
        sessionId: task.sessionId,
        taskId: task.id,
      });
    }
    if (journal?.cancelledInputs?.[inputId]) return make('cancelled');
    const waiting =
      (journal?.state.pending ?? []).some((item) => item.message.id === inputId) ||
      (
        journal?.dispatch?.inputIds ?? (journal?.dispatch ? [journal.dispatch.inputId] : [])
      ).includes(inputId);
    if (waiting) return make('waiting');
    if (journal?.delivered.includes(inputId)) return make('delivered_unassociated');
    return make(request.status === 'pending' ? 'request_pending' : 'unknown');
  }
  private page<T>(
    items: T[],
    payload: { cursor?: string; limit?: number },
  ): API.AgentServicePage<T> {
    const offset = payload.cursor ? Number(payload.cursor) : 0,
      size = Math.min(payload.limit ?? 50, 200);
    if (!Number.isSafeInteger(offset) || offset < 0) fail('CURSOR_INVALID', 'Invalid page cursor.');
    return {
      items: items.slice(offset, offset + size),
      nextCursor: offset + size < items.length ? String(offset + size) : null,
    };
  }
  private async stop(
    target: API.AgentTaskTarget,
    requestId: string,
  ): Promise<API.AgentStopReceipt> {
    const task = this.taskTarget(target);
    const resources = await this.runtime.stopTaskWork(task.id);
    const current = this.runtime.harness.store.get('task', task.id)!;
    const subtree = this.taskSubtree(current.id);
    const activeExecutions = subtree
      .flatMap((taskId) => allHarnessRecords(this.runtime.harness.store, 'execution', { taskId }))
      .filter((execution) => ['running', 'waiting_owner'].includes(execution.status)).length;
    const unresolvedEffects = subtree.flatMap((taskId) =>
      this.runtime.harness.unresolvedEffects(taskId),
    );
    const unresolvedKeys = new Set(
      unresolvedEffects.map((effect) =>
        JSON.stringify([effect.taskId, effect.executionId, effect.invocationId]),
      ),
    );
    const recordedOperations = new Set(
      (resources.unknownOperationIds?.length ? subtree : []).flatMap((taskId) =>
        allHarnessRecords(this.runtime.harness.store, 'journal', { taskId }).flatMap((row) =>
          typeof row.data.operationId === 'string' &&
          typeof row.data.invocationId === 'string' &&
          unresolvedKeys.has(JSON.stringify([taskId, row.executionId, row.data.invocationId]))
            ? [row.data.operationId]
            : [],
        ),
      ),
    );
    const unlinked = resources.unknownOperationIds?.filter((id) => !recordedOperations.has(id));
    const unsettled =
      !unlinked || (unlinked.length > 0 && unresolvedEffects.length > 0)
        ? null
        : unresolvedEffects.length + unlinked.length;
    return {
      ...this.receipt(requestId),
      target: this.task(current),
      revision: current.revision,
      taskStatus: current.status,
      admissionClosed: ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(current.status),
      activeExecutions,
      // Execution states alone are not drain evidence: the resource adapter must also report none.
      drained: activeExecutions === 0 && resources.drained,
      pendingResourceOperations: resources.pendingOperations,
      unsettled,
      unresolvedEffects,
    };
  }

  /** The Task plus every descendant stopped by the same stop request. */
  private taskSubtree(taskId: string): string[] {
    const task = this.runtime.harness.store.get('task', taskId);
    if (!task) return [taskId];
    const rows = allHarnessRecords(this.runtime.harness.store, 'task', {
      workspaceId: task.workspaceId,
    });
    const selected = new Set([taskId]);
    for (;;) {
      const before = selected.size;
      for (const row of rows)
        if (row.parentTaskId && selected.has(row.parentTaskId)) selected.add(row.id);
      if (selected.size === before) break;
    }
    return [...selected];
  }
  private async command(
    name: API.AgentServiceCommandName,
    payload: any,
    requestId: string,
    caller?: API.AgentServiceCaller,
  ): Promise<unknown> {
    const receipt = this.receipt(requestId);
    switch (name) {
      case 'service.start':
        await this.start();
        return this.status();
      case 'service.close':
        await this.close(payload.mode, requestId);
        return {
          ...receipt,
          closed: true,
          admissionClosed: true,
          drained: true,
          unresolvedEffects: allHarnessRecords(this.runtime.harness.store, 'task').flatMap((task) =>
            this.runtime.harness.unresolvedEffects(task.id),
          ),
        };
      case 'identity.create': {
        const identity = this.runtime.agents.create({ id: `ag_${requestId}`, ...payload });
        this.emit('identity.changed', this.identity(identity));
        return { ...receipt, identity: this.identity(identity) };
      }
      case 'identity.set-status': {
        if (caller?.kind === 'agent')
          fail(
            'AGENT_IDENTITY_CHANGE_FORBIDDEN',
            'Only the Host or owner can change an identity status.',
          );
        return this.runtime.manager.withIdentityMaintenance(
          payload.workspaceId,
          payload.agentId,
          async () => {
            const previous = await this.runtime.agents.get(payload.agentId);
            if (!previous || previous.workspaceId !== payload.workspaceId)
              fail('IDENTITY_BINDING_MISMATCH', 'Identity is unavailable.');
            if (payload.status === 'paused') {
              const tasks = allHarnessRecords(this.runtime.harness.store, 'task', {
                workspaceId: payload.workspaceId,
              });
              if (
                tasks.some(
                  (task) =>
                    task.agentId === payload.agentId &&
                    ['queued', 'running', 'waiting_owner', 'waiting_children'].includes(
                      task.status,
                    ),
                )
              )
                fail('AGENT_BUSY', 'The identity has active work.');
            }
            const identity = await this.runtime.agents.setStatus(
              payload.agentId,
              payload.status,
              payload.expectedRevision,
            );
            this.emit('identity.changed', this.identity(identity));
            return { ...receipt, identity: this.identity(identity) };
          },
        );
      }
      case 'identity.rename': {
        if (caller?.kind === 'agent')
          fail('AGENT_IDENTITY_CHANGE_FORBIDDEN', 'Only the Host or owner can rename an identity.');
        const previous = await this.runtime.agents.get(payload.agentId);
        if (
          !previous ||
          previous.workspaceId !== payload.workspaceId ||
          this.runtime.isChildIdentity(payload.agentId)
        )
          fail('IDENTITY_BINDING_MISMATCH', 'The permanent identity is unavailable.');
        const identity = this.runtime.agents.rename(
          payload.agentId,
          payload.name,
          payload.expectedRevision,
        );
        const snapshot = this.identity(identity);
        this.emit('identity.changed', snapshot);
        return { ...receipt, identity: snapshot };
      }
      case 'identity.bind': {
        if (caller?.kind === 'agent')
          fail('AGENT_IDENTITY_CHANGE_FORBIDDEN', 'Only the Host or owner can bind an identity.');
        const original = await this.runtime.agents.get(payload.agentId);
        if (
          !original ||
          original.workspaceId !== payload.workspaceId ||
          original.parentAgentId === null ||
          original.status !== 'active' ||
          this.runtime.isChildIdentity(payload.agentId)
        )
          fail('IDENTITY_BINDING_MISMATCH', 'The permanent identity is unavailable.');
        let dispatched = false;
        try {
          return await this.runtime.manager.withIdentityMaintenance(
            payload.workspaceId,
            payload.agentId,
            async () => {
              const previous = await this.runtime.agents.get(payload.agentId);
              if (
                !previous ||
                previous.workspaceId !== payload.workspaceId ||
                previous.parentAgentId === null ||
                previous.status !== 'active' ||
                this.runtime.isChildIdentity(payload.agentId)
              )
                fail('IDENTITY_BINDING_MISMATCH', 'The permanent identity is unavailable.');
              const tasks = allHarnessRecords(this.runtime.harness.store, 'task', {
                workspaceId: payload.workspaceId,
              }).filter((task) => task.agentId === payload.agentId);
              if (
                tasks.some((task) =>
                  ['queued', 'running', 'waiting_owner', 'waiting_children'].includes(task.status),
                )
              )
                return {
                  ...receipt,
                  outcome: 'not_applied' as const,
                  reason: 'busy' as const,
                  identity: this.identity(previous),
                };
              dispatched = true;
              const identity = this.runtime.agents.bind(
                payload.agentId,
                payload.bindingId,
                payload.expectedRevision,
              );
              const snapshot = this.identity(identity);
              this.emit('identity.changed', snapshot);
              return { ...receipt, outcome: 'bound' as const, identity: snapshot };
            },
          );
        } catch (error) {
          const value = error as { code?: string; message?: string };
          if (
            !dispatched &&
            (value.code === 'AGENT_BUSY' || value.message?.startsWith('AGENT_BUSY:'))
          )
            return {
              ...receipt,
              outcome: 'not_applied' as const,
              reason: 'busy' as const,
              identity: this.identity(original),
            };
          throw error;
        }
      }
      case 'session.create': {
        const identity = await this.runtime.agents.get(payload.agentId);
        if (
          !identity ||
          identity.workspaceId !== payload.workspaceId ||
          identity.status !== 'active'
        )
          fail('IDENTITY_BINDING_MISMATCH', 'Identity is unavailable.');
        if (this.runtime.isChildIdentity(payload.agentId))
          fail('CHILD_SESSION_FIXED', 'A retained child keeps its exact conversation.');
        const session = await this.runtime.manager.createSessionForRequest(requestId, payload);
        return { ...receipt, session: await this.sessionView(session) };
      }
      case 'session.model.select': {
        await this.session(payload.target);
        if (caller?.kind === 'agent')
          fail(
            'AGENT_MODEL_CHANGE_FORBIDDEN',
            'Only a Host or owner can change the Session model.',
          );
        const identity = payload.target.agentId
          ? await this.runtime.agents.get(payload.target.agentId)
          : null;
        if (
          !identity ||
          identity.workspaceId !== payload.target.workspaceId ||
          identity.status !== 'active'
        )
          fail('IDENTITY_BINDING_MISMATCH', 'The Session identity is unavailable.');
        const selected = await this.runtime.manager.selectModel({
          ...payload.target,
          expectedRevision: payload.expectedRevision,
          model: payload.model,
        });
        const session = await this.sessionView(selected);
        this.emit('session.changed', session);
        return { ...receipt, session };
      }
      case 'input.send': {
        let inputAdmissionStarted = false;
        try {
          await this.session(payload.target);
          if (caller?.kind === 'agent' && payload.mode === 'interrupt')
            fail(
              'AGENT_INPUT_MODE_FORBIDDEN',
              'An Agent cannot interrupt a recipient through input.send.',
            );
          const sender =
            caller?.kind === 'agent'
              ? await this.runtime.authenticatedInputSender(
                  caller.agentId,
                  caller.sessionId,
                  payload.target.workspaceId,
                )
              : caller;
          const source = caller?.kind ?? 'owner';
          const send = async (held?: { identityLockHeldFor: string }) => {
            const resolved = await this.runtime.manager.resolveInputTarget(
              payload.target.sessionId,
            );
            if (
              (payload.requireExactSession || payload.requireExactTarget) &&
              resolved.sessionId !== payload.target.sessionId
            )
              throw Object.assign(new Error('The requested Session has been transferred.'), {
                code: 'AGENT_INPUT_TARGET_REDIRECTED',
                effect: 'not_applied' as const,
              });
            const deliveryTarget = { ...payload.target, sessionId: resolved.sessionId };
            await this.session(deliveryTarget);
            const continuation = payload.continuation
              ? { ...payload.continuation, requestId }
              : undefined;
            if (continuation) {
              if (
                source !== 'agent' ||
                !sender ||
                !('agentId' in sender) ||
                !deliveryTarget.agentId
              )
                fail(
                  'AGENT_CONTINUATION_FORBIDDEN',
                  'An authenticated Agent continuation is required.',
                );
              await this.runtime.authorizeInputContinuation(
                { ...deliveryTarget, agentId: deliveryTarget.agentId },
                sender,
                continuation,
                'enqueue',
                payload.text,
              );
            }
            await this.runtime.manager.prepareInput(deliveryTarget.sessionId, held);
            inputAdmissionStarted = true;
            return this.runtime.manager.inputs.send(
              {
                sessionId: deliveryTarget.sessionId,
                text: payload.text,
                mode: payload.mode,
                requestId,
                images: payload.images ? [...payload.images] : [],
              },
              source,
              sender,
              {
                originalSessionId: payload.target.sessionId,
                ...(continuation ? { continuation } : {}),
                ...(payload.requireExactSession ? { exactSession: true } : {}),
                ...(payload.requireExactTarget ? { requireExactTarget: true } : {}),
              },
            );
          };
          const result = payload.target.agentId
            ? await this.runtime.manager.withIdentityLock(payload.target.agentId, async () => {
                const identity = await this.runtime.agents.get(payload.target.agentId);
                if (
                  !identity ||
                  identity.workspaceId !== payload.target.workspaceId ||
                  identity.status !== 'active'
                )
                  fail('IDENTITY_BINDING_MISMATCH', 'The Session identity is unavailable.');
                return send({ identityLockHeldFor: payload.target.agentId });
              })
            : await send();
          return {
            ...receipt,
            target: payload.target,
            inputId: result.inputId,
            applied: result.applied,
            source: result.source ?? source,
            sender: result.sender ?? null,
          };
        } catch (error) {
          if (!inputAdmissionStarted) {
            const failure = error as { code?: string; message?: string };
            throw Object.assign(new Error(failure.message ?? 'Input admission failed.'), {
              code: failure.code ?? 'AGENT_SERVICE_ERROR',
              effect: 'not_applied',
            });
          }
          throw error;
        }
      }
      case 'input.defer': {
        if (caller?.kind === 'agent')
          fail('HOST_AUTHORIZATION_REQUIRED', 'An Agent cannot defer owner input.');
        await this.session(payload.target);
        await this.runtime.manager.prepareInput(payload.target.sessionId);
        await this.runtime.manager.inputs.defer(
          payload.target.sessionId,
          payload.inputId,
          payload.expectedRevision,
        );
        return { ...receipt, input: await this.input(payload.target) };
      }
      case 'input.promote': {
        await this.session(payload.target);
        await this.runtime.manager.prepareInput(payload.target.sessionId);
        await this.runtime.manager.inputs.edit(
          payload.target.sessionId,
          payload.inputId,
          'promote',
          {
            expectedRevision: payload.expectedRevision,
          },
        );
        return { ...receipt, input: await this.input(payload.target) };
      }
      case 'input.cancel': {
        await this.session(payload.target);
        await this.runtime.manager.prepareInput(payload.target.sessionId);
        const result = await this.runtime.manager.inputs.cancel(
          payload.target.sessionId,
          payload.inputId,
          payload.expectedRevision,
          requestId,
        );
        return { ...receipt, target: payload.target, ...result };
      }
      case 'input.transfer': {
        if (caller?.kind !== 'host')
          fail(
            'HOST_AUTHORIZATION_REQUIRED',
            'Only the authenticated Host may transfer Session input.',
          );
        const source = await this.session(payload.source);
        const target = await this.session(payload.target);
        if (
          !payload.source.agentId ||
          payload.source.workspaceId !== payload.target.workspaceId ||
          payload.source.agentId !== payload.target.agentId ||
          source.agentId !== target.agentId ||
          source.workspaceId !== target.workspaceId
        )
          fail(
            'AGENT_INPUT_TRANSFER_IDENTITY_MISMATCH',
            'Input transfer requires two Sessions of the same Agent and workspace.',
          );
        const hold = `input-transfer:${requestId}`;
        this.runtime.manager.inputs.holdAuto(payload.source.sessionId, hold);
        this.runtime.manager.inputs.holdAuto(payload.target.sessionId, hold);
        let stoppedTaskId: string | null = null;
        try {
          await Promise.all([
            this.runtime.manager.inputs.waitForCompaction(payload.source.sessionId),
            this.runtime.manager.inputs.waitForCompaction(payload.target.sessionId),
          ]);
          await this.runtime.manager.prepareInput(payload.source.sessionId);
          await this.runtime.manager.prepareInput(payload.target.sessionId);
          const result = await this.runtime.manager.withIdentityLock(
            payload.source.agentId,
            async () => {
              const route = await this.runtime.manager.resolveInputTarget(payload.source.sessionId);
              if (route.sessionId !== payload.source.sessionId)
                fail(
                  'AGENT_INPUT_TRANSFER_ALREADY_REDIRECTED',
                  'The source Session was already transferred.',
                );
              const beforeSource = await this.runtime.manager.persistedInputJournalSnapshot(
                payload.source.sessionId,
              );
              const beforeTarget = await this.runtime.manager.persistedInputJournalSnapshot(
                payload.target.sessionId,
              );
              const sourceRevision = beforeSource?.revision ?? 0;
              const targetRevision = beforeTarget?.revision ?? 0;
              if (
                sourceRevision !== payload.expectedSourceRevision ||
                targetRevision !== payload.expectedTargetRevision
              )
                throw Object.assign(new Error('The Session input state changed before transfer.'), {
                  code: 'AGENT_INPUT_REVISION_CONFLICT',
                  effect: 'not_applied',
                });
              const activeTask = this.runtime.harness.currentTask(payload.source.sessionId);
              if (
                activeTask &&
                !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(activeTask.status)
              ) {
                if (!payload.stopActive)
                  fail(
                    'AGENT_INPUT_TRANSFER_BUSY',
                    'The active Task must be stopped as part of this transfer.',
                  );
                stoppedTaskId = activeTask.id;
                await this.runtime.stopTaskWork(activeTask.id, { includeChildren: false });
              }
              const afterSource = await this.runtime.manager.persistedInputJournalSnapshot(
                payload.source.sessionId,
              );
              const afterTarget = await this.runtime.manager.persistedInputJournalSnapshot(
                payload.target.sessionId,
              );
              return this.runtime.manager.inputs.transfer(
                payload.source.sessionId,
                payload.target.sessionId,
                requestId,
                afterSource?.revision ?? 0,
                afterTarget?.revision ?? 0,
                payload.migrationId,
                stoppedTaskId,
                payload.releaseSessionBindings,
              );
            },
          );
          await this.runtime.manager.inputs.releaseAuto(payload.source.sessionId, hold);
          await this.runtime.manager.unloadSession(payload.source.sessionId);
          return {
            ...receipt,
            source: payload.source,
            target: payload.target,
            ...result,
            unresolvedEffects: stoppedTaskId
              ? this.runtime.harness.unresolvedEffects(stoppedTaskId)
              : [],
          };
        } finally {
          await Promise.all([
            this.runtime.manager.inputs.releaseAuto(payload.source.sessionId, hold),
            this.runtime.manager.inputs.releaseAuto(payload.target.sessionId, hold),
          ]);
        }
      }
      case 'context.compact': {
        await this.session(payload.target);
        if (
          caller?.kind === 'agent' &&
          (caller.agentId !== payload.target.agentId ||
            caller.sessionId !== payload.target.sessionId)
        )
          fail('CALLER_IDENTITY_MISMATCH', 'An Agent can compact only its own Session.');
        await this.runtime.manager.prepareInput(payload.target.sessionId);
        const compaction = await this.runtime.manager.compactSession(
          payload.target.sessionId,
          payload.instructions,
        );
        return { ...receipt, target: payload.target, compaction: compaction ?? null };
      }
      case 'input.pause':
      case 'input.resume': {
        if (payload.migrationId && caller?.kind !== 'host')
          fail(
            'HOST_AUTHORIZATION_REQUIRED',
            'Only the authenticated Host may manage a migration gate.',
          );
        await this.session(payload.target);
        await this.runtime.manager.prepareInput(payload.target.sessionId);
        const change = () =>
          this.runtime.manager.inputs.pause(
            payload.target.sessionId,
            name === 'input.pause' ? 'owner' : null,
            payload.expectedRevision,
            payload.migrationId,
          );
        if (name === 'input.resume' && payload.target.agentId)
          await this.runtime.manager.withIdentityLock(payload.target.agentId, async () => {
            const identity = await this.runtime.agents.get(payload.target.agentId);
            if (
              !identity ||
              identity.workspaceId !== payload.target.workspaceId ||
              identity.status !== 'active'
            )
              fail('IDENTITY_BINDING_MISMATCH', 'The Session identity is unavailable.');
            await change();
          });
        else await change();
        return { ...receipt, input: await this.input(payload.target) };
      }
      case 'child.create': {
        await this.session(payload.parent);
        const created = await this.runtime.createChild(
          payload.parent.sessionId,
          requestId,
          payload.task,
          payload.parentTaskId,
          payload.expectedParentRevision,
          payload.name,
        );
        const child = await this.child(payload.parent, created.childId);
        if (!child) fail('CHILD_CREATION_INCOMPLETE', 'The child relation was not persisted.');
        return {
          ...receipt,
          child,
          task: this.task(this.runtime.harness.store.get('task', created.taskId)!),
          created: true,
        };
      }
      case 'child.send': {
        const child = await this.childTarget(payload.target);
        if (
          caller?.kind === 'agent' &&
          (caller.agentId !== child.parentAgentId || caller.sessionId !== child.parentSessionId)
        )
          fail('CALLER_IDENTITY_MISMATCH', 'The Agent caller is not this child’s parent Session.');
        await this.runtime.sendChild(
          child.parentSessionId,
          requestId,
          child.childId,
          payload.text,
          payload.mode,
        );
        const input = await this.findInputReceipt(
          child.sessionId,
          `task-message:${child.parentSessionId}:${child.childId}:${requestId}`,
        );
        return {
          ...receipt,
          target: {
            workspaceId: child.workspaceId,
            agentId: child.ownerAgentId,
            sessionId: child.sessionId,
          },
          inputId: input.inputId,
          applied: input.applied,
          ...(input.source ? { source: input.source, sender: input.sender ?? null } : {}),
        };
      }
      case 'child.reply': {
        const child = await this.childTarget(payload.source);
        if (
          caller?.kind === 'agent' &&
          (caller.agentId !== child.ownerAgentId || caller.sessionId !== child.sessionId)
        )
          fail('CALLER_IDENTITY_MISMATCH', 'The Agent caller is not this child Session.');
        await this.runtime.replyToParent(
          child.sessionId,
          requestId,
          payload.text,
          payload.expectReply,
        );
        const input = await this.findInputReceipt(
          child.parentSessionId,
          this.runtime.harness.currentTask(child.sessionId)?.checkpoint.temporaryTask
            ? `temporary-message:${this.runtime.harness.currentTask(child.sessionId)!.id}:${requestId}`
            : `child-message:${child.sessionId}:${requestId}`,
        );
        return {
          ...receipt,
          target: {
            workspaceId: child.workspaceId,
            agentId: child.parentAgentId,
            sessionId: child.parentSessionId,
          },
          inputId: input.inputId,
          applied: input.applied,
          ...(input.source ? { source: input.source, sender: input.sender ?? null } : {}),
        };
      }
      case 'child.stop': {
        const child = await this.childTarget(payload.target);
        return this.stop(
          {
            workspaceId: child.workspaceId,
            agentId: child.ownerAgentId,
            sessionId: child.sessionId,
            taskId: payload.taskId,
            executionId: payload.executionId,
            expectedRevision: payload.expectedTaskRevision,
          },
          requestId,
        );
      }
      case 'child.unload': {
        const child = await this.childTarget(payload.target);
        const result = (await this.runtime.manageChildWork(
          child.parentSessionId,
          child.childId,
          'unload',
          payload.reason,
          payload.precondition,
        )) as { unloaded?: boolean; code?: string; message?: string };
        if (!result.unloaded)
          fail(
            result.code ?? 'CHILD_NOT_SETTLED',
            result.message ?? 'The child has active or uncertain work.',
          );
        return {
          ...receipt,
          child: await this.child(
            {
              workspaceId: child.workspaceId,
              agentId: child.parentAgentId,
              sessionId: child.parentSessionId,
            },
            child.childId,
          ),
          unloaded: true,
          historyRetained: true,
        };
      }
      case 'task.stop':
        return this.stop(payload.target, requestId);
      case 'task.resume': {
        const task = this.taskTarget(payload.target);
        await this.runtime.resumeInterruptedTask(task.workspaceId, task.id);
        return { ...receipt, task: this.task(this.runtime.harness.store.get('task', task.id)!) };
      }
      case 'owner.answer':
        fail('INVALID_COMMAND', 'Question cards are owned by the Host, not the framework.');
    }
  }
  private async findInputReceipt(sessionId: string, requestId: string): Promise<AgentSendReceipt> {
    const journal = await this.runtime.manager.inputJournalSnapshot(sessionId);
    const receipt = journal?.receipts[requestId]?.receipt;
    if (!receipt?.inputId)
      fail('INPUT_RECEIPT_UNAVAILABLE', 'The input receipt was not persisted.');
    return receipt;
  }
  private async query(
    name: API.AgentServiceQueryName,
    payload: any,
    caller?: API.AgentServiceCaller,
  ): Promise<unknown> {
    switch (name) {
      case 'service.status':
      case 'service.ready':
        return this.status();
      case 'request.get': {
        let record = this.options.requests.get(payload.requestId);
        if (record && payload.originalGeneration === null && record.generation !== this.generation)
          return null;
        if (record && record.generation !== (payload.originalGeneration ?? this.generation))
          fail(
            'REQUEST_GENERATION_MISMATCH',
            'The requested durable receipt has another generation.',
          );
        if (
          record?.name === 'input.transfer' &&
          record.inputTransfer &&
          (record.status === 'pending' ||
            (record.response && !record.response.ok && record.response.error.effect === 'unknown'))
        ) {
          const binding = record.inputTransfer;
          await this.session(binding.source);
          await this.session(binding.target);
          const journal = await this.runtime.manager.persistedInputJournalSnapshot(
            binding.source.sessionId,
          );
          const transfer = journal?.transfers?.[record.requestId];
          if (
            transfer &&
            journal?.inputRedirect?.requestId === record.requestId &&
            transfer.sourceSessionId === binding.source.sessionId &&
            transfer.targetSessionId === binding.target.sessionId &&
            transfer.migrationId === binding.migrationId &&
            binding.source.workspaceId === binding.target.workspaceId &&
            binding.source.agentId === binding.target.agentId
          ) {
            const result: API.AgentInputTransferReceipt = {
              requestId: record.requestId,
              generation: record.generation,
              durable: true,
              source: binding.source,
              target: binding.target,
              sourceRevision: transfer.sourceRevision,
              targetRevision: transfer.targetRevision,
              migrationId: transfer.migrationId,
              stoppedTaskId: transfer.stoppedTaskId,
              unresolvedEffects: transfer.stoppedTaskId
                ? this.runtime.harness.unresolvedEffects(transfer.stoppedTaskId)
                : [],
              status: 'transferred',
              inputs: transfer.inputs,
            };
            const response = {
              protocol: AGENT_SERVICE_PROTOCOL,
              kind: 'response',
              operation: 'command',
              name: 'input.transfer',
              requestId: record.requestId,
              generation: record.generation,
              ok: true,
              result,
            } as API.AgentServiceResponse;
            this.options.requests.settle(record.requestId, response);
            record = this.options.requests.get(record.requestId);
          }
        }
        if (
          record?.name === 'session.create' &&
          record.sessionCreate &&
          (record.status === 'pending' ||
            (record.response && !record.response.ok && record.response.error.effect === 'unknown'))
        ) {
          const expectedId = `as_req_${createHash('sha256').update(record.requestId).digest('hex').slice(0, 40)}`;
          const created = await this.runtime.manager.persistedSessionSnapshot(expectedId);
          if (
            created &&
            created.workspaceId === record.sessionCreate.workspaceId &&
            created.agentId === record.sessionCreate.agentId
          ) {
            const result = {
              requestId: record.requestId,
              generation: record.generation,
              durable: true as const,
              session: await this.sessionView(created),
            };
            const response = {
              protocol: AGENT_SERVICE_PROTOCOL,
              kind: 'response',
              operation: 'command',
              name: 'session.create',
              requestId: record.requestId,
              generation: record.generation,
              ok: true,
              result,
            } as API.AgentServiceResponse;
            this.options.requests.settle(record.requestId, response);
            record = this.options.requests.get(record.requestId);
          }
        }
        if (
          record?.name === 'input.cancel' &&
          record.inputCancellation &&
          (record.status === 'pending' ||
            (record.response && !record.response.ok && record.response.error.effect === 'unknown'))
        ) {
          const binding = record.inputCancellation;
          await this.session(binding.target);
          const journal = await this.runtime.manager.persistedInputJournalSnapshot(
            binding.target.sessionId,
          );
          const cancellation = journal?.cancellations?.[record.requestId];
          if (
            cancellation &&
            cancellation.inputId === binding.inputId &&
            cancellation.expectedRevision === binding.expectedRevision
          ) {
            const result: API.AgentInputCancelReceipt = {
              requestId: record.requestId,
              generation: record.generation,
              durable: true,
              target: binding.target,
              ...cancellation,
            };
            const response = {
              protocol: AGENT_SERVICE_PROTOCOL,
              kind: 'response',
              operation: 'command',
              name: 'input.cancel',
              requestId: record.requestId,
              generation: record.generation,
              ok: true,
              result,
            } as API.AgentServiceResponse;
            this.options.requests.settle(record.requestId, response);
            record = this.options.requests.get(record.requestId);
          }
        }
        return record
          ? {
              requestId: record.requestId,
              generation: record.generation,
              name: record.name,
              status: record.status,
              revision: record.revision,
              response: record.response,
            }
          : null;
      }
      case 'identity.get': {
        const value = await this.runtime.agents.get(payload.agentId);
        return value && value.workspaceId === payload.workspaceId ? this.identity(value) : null;
      }
      case 'identity.list':
        return this.page(
          (await this.runtime.agents.list(payload.workspaceId)).map((value) =>
            this.identity(value),
          ),
          payload,
        );
      case 'session.get':
        return this.sessionView(await this.session(payload.target));
      case 'session.list': {
        const page = this.page(
          (await this.runtime.manager.listSessions()).filter(
            (value) =>
              value.workspaceId === payload.workspaceId &&
              (!payload.agentId || value.agentId === payload.agentId),
          ),
          payload,
        );
        return {
          ...page,
          items: await Promise.all(page.items.map((value) => this.sessionView(value))),
        };
      }
      case 'session.image-references':
        await this.session(payload.target);
        return this.runtime.manager.sessionImageReferences(
          payload.target.workspaceId,
          payload.target.sessionId,
          payload.limit,
        );
      case 'session.transcript': {
        await this.session(payload.target);
        const revision = await this.runtime.manager.sessionRevision(payload.target.sessionId);
        if (payload.expectedRevision !== undefined && payload.expectedRevision !== revision)
          fail('TRANSCRIPT_REVISION_CHANGED', 'The transcript changed.');
        const { messages, start, total } = await this.runtime.manager.readDeveloperTranscriptRange(
          payload.target.workspaceId,
          payload.target.sessionId,
          {
            ...(payload.from === undefined ? {} : { from: payload.from }),
            ...(payload.before === undefined ? {} : { before: payload.before }),
            limit: payload.limit ?? 100,
          },
        );
        if ((await this.runtime.manager.sessionRevision(payload.target.sessionId)) !== revision)
          fail('TRANSCRIPT_REVISION_CHANGED', 'The transcript changed.');
        const legacyInputId = (message: (typeof messages)[number]): string | undefined => {
          if (message.role !== 'user' || 'miaoOwnerAnswer' in message) return undefined;
          const { id, source } = inputTags(message);
          return source === 'owner' && typeof id === 'string' ? id : undefined;
        };
        if (messages.some((message) => legacyInputId(message))) {
          const journal = await this.runtime.manager.persistedInputJournalSnapshot(
            payload.target.sessionId,
          );
          const identities = new Map<
            string,
            { kind: 'owner-answer'; requestId: string; toolCallId: string }
          >();
          const ambiguous = new Set<string>();
          for (const request of allHarnessRecords(this.runtime.harness.store, 'owner_request', {
            workspaceId: payload.target.workspaceId,
            agentId: payload.target.agentId,
            sessionId: payload.target.sessionId,
          })) {
            const deliveryId = `owner-answer:${createHash('sha256').update(request.id).digest('hex')}`;
            const saved = journal?.receipts[deliveryId];
            const receipt = saved?.receipt;
            if (!receipt || receipt.sessionId !== payload.target.sessionId) continue;
            let owner = receipt.source === 'owner';
            if (receipt.source === undefined && saved) {
              try {
                const signature = JSON.parse(saved.signature);
                owner =
                  Array.isArray(signature) &&
                  signature[1] === 'owner' &&
                  signature[0]?.sessionId === payload.target.sessionId &&
                  signature[0]?.requestId === deliveryId;
              } catch {
                /* Legacy records without a provable owner remain visible. */
              }
            }
            if (!owner) continue;
            if (identities.has(receipt.inputId)) {
              ambiguous.add(receipt.inputId);
              continue;
            }
            identities.set(receipt.inputId, {
              kind: 'owner-answer',
              requestId: request.id,
              toolCallId: request.toolCallId,
            });
          }
          for (const [index, message] of messages.entries()) {
            const inputId = legacyInputId(message);
            if (!inputId || ambiguous.has(inputId)) continue;
            const identity = identities.get(inputId);
            if (identity)
              messages[index] = Object.assign({}, message, { miaoOwnerAnswer: identity });
          }
        }
        return {
          ...payload.target,
          revision,
          start,
          total,
          messages:
            payload.includeToolResultContent === false
              ? messages.map((message) =>
                  message.role === 'toolResult' ? { ...message, content: [] } : message,
                )
              : messages,
          nextBefore: start || null,
          complete: start === 0,
        };
      }
      case 'session.results': {
        await this.session(payload.target);
        return {
          ...payload.target,
          results: await this.runtime.manager.listInlineResultRefs(
            payload.target.workspaceId,
            payload.target.sessionId,
          ),
        };
      }
      case 'result.document':
      case 'result.source': {
        await this.session(payload.target);
        const stored = await this.runtime.manager.readInlineResult(
          payload.target.workspaceId,
          payload.target.sessionId,
          payload.id,
        );
        if (!stored || stored.document.revision !== payload.revision) return null;
        if (name === 'result.document') return stored.document;
        const source = stored.document.sources.find((item) => item.id === payload.sourceId);
        if (!source) return null;
        const content = stored.sourceContents[source.id];
        if (typeof content !== 'string')
          fail('RESULT_SOURCE_UNAVAILABLE', 'The stored result source is unavailable.');
        return { ...source, content };
      }
      case 'context.inspect': {
        if (caller?.kind === 'agent' && (payload.preview === true || payload.includeText === true))
          fail(
            'CONTEXT_INSPECT_FORBIDDEN',
            'An Agent caller cannot preview files or request file text.',
          );
        const session = await this.session(payload.target);
        return this.runtime.inspectContext(session, {
          ...(payload.taskId !== undefined ? { taskId: payload.taskId } : {}),
          ...(payload.executionId !== undefined ? { executionId: payload.executionId } : {}),
          ...(payload.preview !== undefined ? { preview: payload.preview } : {}),
          ...(payload.includeText !== undefined ? { includeText: payload.includeText } : {}),
        });
      }
      case 'skills.refresh': {
        const session = await this.session(payload.target);
        return this.runtime.refreshSkillCatalog(session);
      }
      case 'input.get':
        return this.input(payload.target);
      case 'input.task.get':
        return this.inputTask(payload);
      case 'child.get':
        return this.child(payload.parent, payload.childId);
      case 'child.list': {
        await this.session(payload.parent);
        const rows = await this.runtime.listChildWork(
          payload.parent.sessionId,
          payload.includeUnloaded,
        );
        return Promise.all(rows.map((value) => this.child(payload.parent, value.childId)));
      }
      case 'child.resolve': {
        const childSession = await this.session(payload.target);
        const relation = this.runtime.childWorkParent(childSession.id);
        if (!relation || relation.kind !== 'temporary') return null;
        const parent = (await this.runtime.manager.listSessions()).find(
          (value) => value.id === relation.parentSessionId,
        );
        if (!parent || parent.workspaceId !== childSession.workspaceId || !parent.agentId)
          fail('CHILD_BINDING_MISMATCH', 'The child parent Session is unavailable.');
        const rows = (await this.runtime.listChildWork(parent.id, true)).filter(
          (value) =>
            value.sessionId === childSession.id && value.ownerAgentId === childSession.agentId,
        );
        if (rows.length !== 1)
          fail(
            'CHILD_BINDING_MISMATCH',
            'The child Session does not have exactly one parent relation.',
          );
        return this.child(
          { workspaceId: parent.workspaceId, agentId: parent.agentId, sessionId: parent.id },
          rows[0]!.childId,
        );
      }
      case 'task.get': {
        const task = this.runtime.harness.store.get('task', payload.taskId);
        return task && task.workspaceId === payload.workspaceId ? this.task(task) : null;
      }
      case 'task.list':
        await this.session(payload.target);
        return this.page(
          allHarnessRecords(this.runtime.harness.store, 'task', {
            sessionId: payload.target.sessionId,
          }).map((value) => this.task(value)),
          payload,
        );
      case 'execution.list': {
        this.taskTarget(payload.target);
        return allHarnessRecords(this.runtime.harness.store, 'execution', {
          taskId: payload.target.taskId,
        }).map((value) => ({
          ...payload.target,
          executionId: value.id,
          attempt: value.attempt,
          revision: value.revision,
          status: value.status,
          failure: value.failure ?? null,
          createdAt: value.createdAt,
          updatedAt: value.updatedAt,
        }));
      }
      case 'execution.invocations': {
        const target = payload.target as API.AgentTaskReference & { executionId: string };
        const task = this.runtime.harness.store.get('task', target.taskId);
        const execution = this.runtime.harness.store.get('execution', target.executionId);
        if (
          !task ||
          !execution ||
          task.workspaceId !== target.workspaceId ||
          task.agentId !== target.agentId ||
          task.sessionId !== target.sessionId ||
          execution.taskId !== task.id ||
          execution.workspaceId !== task.workspaceId ||
          execution.agentId !== task.agentId ||
          execution.sessionId !== task.sessionId
        )
          fail(
            'EXECUTION_BINDING_MISMATCH',
            'The Execution does not belong to the exact requested Task and Session.',
          );
        return this.page(
          projectExecutionInvocations(this.runtime.harness.store, task, execution),
          payload,
        );
      }
      case 'owner.list':
        await this.session(payload.target);
        return allHarnessRecords(this.runtime.harness.store, 'owner_request', {
          sessionId: payload.target.sessionId,
        }).map((value) => this.owner(value));
      case 'report.get': {
        const native = this.runtime.harness.store.get('task', payload.reportId);
        if (
          native &&
          native.workspaceId === payload.workspaceId &&
          ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(native.status)
        )
          return {
            workspaceId: native.workspaceId,
            agentId: native.agentId,
            sessionId: native.sessionId,
            reportId: native.id,
            taskId: native.id,
            status: native.status,
            summary: native.result.slice(0, 260),
            result: native.result,
            failure: native.failure ?? null,
            revision: native.revision,
            createdAt: native.createdAt,
            updatedAt: native.updatedAt,
          };
        const report = this.runtime.runReports.get(payload.reportId);
        if (!report || report.workspaceId !== payload.workspaceId) return null;
        const task = allHarnessRecords(this.runtime.harness.store, 'task', {
          sessionId: report.sessionId,
        }).find((value) => value.legacyRunId === report.runId);
        return {
          workspaceId: report.workspaceId,
          agentId: report.agentId,
          sessionId: report.sessionId ?? null,
          reportId: report.runId,
          taskId: task?.id ?? null,
          status: report.status === 'waiting_for_user' ? 'waiting_owner' : report.status,
          summary: report.summary ?? null,
          result: report.detailedReport ?? null,
          failure: report.failureCode
            ? { code: report.failureCode, message: report.failureMessage ?? '' }
            : null,
          revision: report.updatedAt,
          createdAt: report.createdAt,
          updatedAt: report.updatedAt,
        };
      }
    }
  }
  subscribe(
    input: API.AgentServiceSubscription,
    listener: (event: API.AgentServiceEvent) => void,
  ): () => void {
    if (input.generation !== this.generation)
      fail('SERVICE_GENERATION_MISMATCH', 'Subscribe to the current generation.');
    if (
      input.afterSequence !== undefined &&
      this.history.length &&
      input.afterSequence < this.history[0]!.sequence - 1
    )
      fail('EVENT_CURSOR_EXPIRED', 'Query snapshots before subscribing again.');
    const registration = {
      input: copy(input),
      listener,
      sequence: input.afterSequence ?? this.sequence,
    };
    this.listeners.add(registration);
    for (const event of this.history)
      if (event.sequence > registration.sequence) this.deliver(registration, event);
    return () => {
      this.listeners.delete(registration);
    };
  }
  private deliver(
    entry: {
      input: API.AgentServiceSubscription;
      listener: (event: API.AgentServiceEvent) => void;
      sequence: number;
    },
    event: API.AgentServiceEvent,
  ) {
    const payload = event.payload as unknown as Record<string, unknown>;
    if (
      event.name !== 'service.changed' &&
      ((entry.input.workspaceId && payload.workspaceId !== entry.input.workspaceId) ||
        (entry.input.agentId &&
          payload.agentId !== entry.input.agentId &&
          payload.ownerAgentId !== entry.input.agentId) ||
        (entry.input.sessionId && payload.sessionId !== entry.input.sessionId))
    )
      return;
    const frame = copy({ ...event, previousSequence: entry.sequence });
    entry.sequence = event.sequence;
    try {
      entry.listener(frame);
    } catch {
      /* A projection consumer cannot mutate execution. */
    }
  }
  private emit<N extends keyof API.AgentServiceEventMap>(
    name: N,
    payload: API.AgentServiceEventMap[N],
  ) {
    const event = copy({
      protocol: 1,
      kind: 'event',
      name,
      generation: this.generation,
      sequence: ++this.sequence,
      payload,
    } as API.AgentServiceEvent);
    this.history.push(event);
    if (this.history.length > 1000) this.history.shift();
    for (const listener of this.listeners) this.deliver(listener, event);
  }
  private relayActivity(event: MiaoAgentEvent): void {
    switch (event.type) {
      case 'agent-started':
      case 'agent-failed':
      case 'text-delta':
      case 'thinking-delta':
      case 'message-completed':
      case 'tool-started':
      case 'tool-progress':
      case 'tool-completed':
      case 'tool-failed':
      case 'tool-batch-completed':
      case 'context-compacting':
      case 'context-compacted':
      case 'inline-result-published': {
        const binding = this.runtime.manager.liveSessionReference(event.sessionId);
        const projected =
          event.type === 'agent-failed'
            ? { ...event, error: safeAgentError(event.error) }
            : event.type === 'tool-completed'
              ? { ...event, result: activityValue(event.result) }
              : event.type === 'tool-progress'
                ? { ...event, partial: activityValue(event.partial) }
                : event;
        if (binding) this.emit('activity.event', { ...binding, event: projected });
      }
    }
  }
  private async relay(event: MiaoAgentEvent): Promise<void> {
    if (event.type === 'harness-task') {
      this.emit('task.changed', this.task(event.task));
      if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(event.task.status))
        this.emit('report.available', {
          workspaceId: event.task.workspaceId,
          agentId: event.task.agentId,
          sessionId: event.task.sessionId,
          reportId: event.task.id,
          taskId: event.task.id,
          status: event.task.status,
          summary: event.task.result.slice(0, 260),
          result: event.task.result,
          failure: event.task.failure ?? null,
          revision: event.task.revision,
          createdAt: event.task.createdAt,
          updatedAt: event.task.updatedAt,
        });
      return;
    }
    if (event.type === 'owner-request') {
      this.emit('owner.changed', this.owner(event.request));
      return;
    }
    if ('sessionId' in event) {
      const session = (await this.runtime.manager.listSessions()).find(
        (value) => value.id === event.sessionId,
      );
      if (!session) return;
      if (event.type === 'input-state')
        this.emit(
          'input.changed',
          await this.input({
            workspaceId: session.workspaceId,
            agentId: session.agentId,
            sessionId: session.id,
          }),
        );
      else if (
        event.type === 'session-state' ||
        event.type === 'agent-idle' ||
        event.type === 'agent-started'
      )
        this.emit('session.changed', await this.sessionView(session));
    }
  }
}
