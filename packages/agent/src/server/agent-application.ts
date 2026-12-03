import { AgentRuntime, type AgentRuntimeOptions } from '../runtime/agent-runtime';
import { createModelStack } from '../runtime/model-stack';
import type { AgentPersistence } from '../storage/agent-persistence';
import { AgentService } from './agent-service';
import type {
  AgentServiceCaller,
  AgentServiceEndpoint,
  AgentServiceReadySnapshot,
  AgentServiceStatusSnapshot,
} from '../contracts/agent-service';
import {
  createWorkspaceFileExecModule,
  type WorkspaceFileExecModuleOptions,
} from '../file-exec/module';
import type { PluginBindings, PluginManifest, PluginReplacement } from '../contracts/plugin';
import { randomUUID } from 'node:crypto';
import type { AgentProviderConfig } from '../foundation/contracts/models/providers';
import type { HarnessDeliveryAuthority, HarnessRuntimeAuthority } from '../harness/authority';

export interface AgentApplicationOptions {
  persistence: AgentPersistence;
  runtime: Omit<
    AgentRuntimeOptions,
    | 'store'
    | 'runReports'
    | 'harnessStore'
    | 'harness'
    | 'deliveries'
    | 'modelStack'
    | 'toolResultAuthority'
  >;
  /** Host-owned Task/Execution authority. Omit only for an explicit standalone reference runtime. */
  harness?: HarnessRuntimeAuthority;
  /** Host-owned delivery outbox. Omit only for an explicit standalone reference runtime. */
  deliveries?: HarnessDeliveryAuthority;
  /** When `'host'`, forbids falling back to reference Harness coordinator, deliveries or content. */
  harnessAuthorityMode?: 'host' | 'reference';
  /** Trusted capability/driver bindings; the model never supplies this configuration. */
  fileExec?: Omit<WorkspaceFileExecModuleOptions, 'journal' | 'service'>;
  plugins?: readonly { manifest: PluginManifest; bindings: PluginBindings }[];
  /** Authenticate independently of request payload. A bound caller is provided for per-request authorization. */
  authorizeRequest?: ConstructorParameters<typeof AgentService>[0]['authorize'];
  /** Trusted endpoint/credential connections, configured before startup opens admission. */
  providers?: readonly AgentProviderConfig[];
}
export interface AgentApplication {
  readonly service: AgentServiceEndpoint;
  /** Bind only after the Host has authenticated the caller; never pass model arguments here. */
  bindAuthenticatedCaller(caller: AgentServiceCaller): AgentServiceEndpoint;
  start(): Promise<AgentServiceStatusSnapshot>;
  ready(): Promise<AgentServiceReadySnapshot>;
  /** Host-only live replacement. Existing Task pins and active Sessions can reject it. */
  reloadPlugin(plugin: {
    manifest: PluginManifest;
    bindings: PluginBindings;
  }): Promise<PluginReplacement>;
  /** Host-only provider and model catalog update; credentials never enter the service protocol. */
  updateModelCatalog(
    providers: readonly AgentProviderConfig[],
    models: NonNullable<AgentRuntimeOptions['modelCatalog']>,
  ): void;
  /** Host-only lifecycle operation; the callback replaces the durable record atomically. */
  retireSession<T>(
    target: { workspaceId: string; agentId: string; sessionId: string },
    commit: (unresolved: boolean) => T,
  ): Promise<T>;
  close(): Promise<void>;
}

/** Complete native assembly; callers retain only the immutable protocol boundary. */
export function createAgentApplication(options: AgentApplicationOptions): AgentApplication {
  const input = options.runtime,
    env = input.env ?? {};
  let runtime!: AgentRuntime;
  let fileExec!: ReturnType<typeof createWorkspaceFileExecModule>;
  const modelStack = createModelStack({
    env,
    now: input.now ?? Date.now,
    fetch: input.fetch,
    retry: input.retry,
    modelCatalog: input.modelCatalog,
    faux: input.faux ?? false,
    fauxOptions: input.fauxOptions,
    sink: input.modelCallSink,
    authProvider: input.authProvider,
    enrich: (scope) => runtime?.modelCallAttribution(scope) ?? {},
    emit: (record) => runtime?.publishModelCall(record),
  });
  if (options.providers)
    modelStack.applyProviderCatalog([...options.providers], [...(input.modelCatalog ?? [])]);
  runtime = new AgentRuntime(
    {
      ...input,
      env,
      modelStack,
      agentRegistry: input.agentRegistry ?? options.persistence.identities,
      store: options.persistence.sessions,
      runReports: options.persistence.reports,
      harnessStore: options.persistence.harness,
      ...(options.harness ? { harness: options.harness } : {}),
      ...(options.deliveries ? { deliveries: options.deliveries } : {}),
      ...(options.harnessAuthorityMode
        ? { harnessAuthorityMode: options.harnessAuthorityMode }
        : {}),
      toolResultAuthority: (session) =>
        fileExec.toolResultAuthority(() => runtime.getExecutionBinding(session.id)),
    },
    { nativeFileReadOwnedByApplication: true },
  );
  fileExec = createWorkspaceFileExecModule({
    ...options.fileExec,
    ...(options.fileExec?.authority || options.fileExec?.authorize
      ? {}
      : { authorize: async () => false }),
    journal: runtime.nativeOperationJournal(),
  });
  runtime.attachExecutionResources(fileExec);
  const releaseTools = runtime.tools.registerOwned(
    'miao.native',
    fileExec.createTools(() => runtime.getCurrentExecutionBinding(), {
      images: () => runtime.currentInvocationAcceptsImages(),
    }),
  );
  const service = new AgentService({
    runtime,
    requests: options.persistence.requests,
    authorize: options.authorizeRequest,
    finalize: async () => {
      releaseTools();
      await fileExec.close();
    },
    initialize: async () => {
      for (const plugin of options.plugins ?? []) {
        runtime.plugins.register(plugin.manifest, plugin.bindings);
        await runtime.plugins.activate(plugin.manifest.id);
      }
    },
  });
  const invoke = async (
    name: 'service.start' | 'service.ready',
    kind: 'command' | 'query',
    generation: string | null,
  ) => {
    const response = await service.handle({
      protocol: 1,
      kind,
      name,
      requestId: randomUUID(),
      generation,
      payload: {},
    } as Parameters<AgentService['handle']>[0]);
    if (!response.ok)
      throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result;
  };
  const endpoint: AgentServiceEndpoint = Object.freeze<AgentServiceEndpoint>({
    handle: (request) => service.handle(request),
    subscribe: (input, listener) => service.subscribe(input, listener),
  });
  return {
    service: endpoint,
    bindAuthenticatedCaller: (caller) => service.bindAuthenticatedCaller(caller),
    start: () => invoke('service.start', 'command', null) as Promise<AgentServiceStatusSnapshot>,
    ready: () =>
      invoke('service.ready', 'query', service.generation) as Promise<AgentServiceReadySnapshot>,
    reloadPlugin: (plugin) => runtime.reloadPlugin(plugin.manifest, plugin.bindings),
    updateModelCatalog: (providers, models) => {
      if (service.status().state !== 'ready')
        throw Object.assign(new Error('Agent service is not ready.'), {
          code: 'AGENT_SERVICE_UNAVAILABLE',
        });
      if (runtime.manager.hasActiveExecutions())
        throw Object.assign(
          new Error('Model settings cannot be applied while Agent runs are active.'),
          { code: 'MODEL_CATALOG_BUSY' },
        );
      runtime.applyProviderCatalog(structuredClone([...providers]), structuredClone([...models]));
    },
    retireSession: async (target, commit) => {
      const { workspaceId, agentId, sessionId } = target;
      const record = await runtime.manager.persistedSessionSnapshot(sessionId);
      if (!record || record.workspaceId !== workspaceId || record.agentId !== agentId)
        throw new Error('SESSION_BINDING_MISMATCH');
      const owner = 'retire:' + randomUUID();
      runtime.manager.inputs.holdAuto(sessionId, owner);
      try {
        const task = runtime.harness.currentTask(sessionId);
        let unresolved = false;
        if (task && !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(task.status)) {
          const settlement = await runtime.stopTaskWork(task.id, { includeChildren: false });
          unresolved =
            !settlement.drained ||
            settlement.pendingOperations !== 0 ||
            Boolean(settlement.unknownOperationIds?.length);
        }
        if (task && runtime.harness.unresolvedEffects(task.id).length) unresolved = true;
        return await runtime.manager.retireSession(workspaceId, agentId, sessionId, () =>
          commit(unresolved),
        );
      } finally {
        if (runtime.manager.hasSession(sessionId))
          await runtime.manager.inputs.releaseAuto(sessionId, owner, true);
        else runtime.manager.inputs.delete(sessionId);
      }
    },
    close: async () => {
      if (service.status().state !== 'ready') {
        await service.close('cancel');
        return;
      }
      let response: Awaited<ReturnType<typeof service.handle>>;
      try {
        response = await service.handle({
          protocol: 1,
          kind: 'command',
          name: 'service.close',
          requestId: randomUUID(),
          generation: service.generation,
          payload: { mode: 'cancel', reason: 'Host closing Agent service.' },
        });
      } catch (error) {
        await service.close('cancel');
        throw error;
      }
      if (!response.ok) {
        // A failed durable close receipt is never reported as success; still release local resources.
        await service.close('cancel');
        throw Object.assign(new Error(response.error.message), { code: response.error.code });
      }
    },
  };
}
