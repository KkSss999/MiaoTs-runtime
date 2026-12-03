import type {
  AgentEvent,
  AgentTool,
  AgentToolResult,
  BeforeToolCallContext,
  BeforeToolCallResult,
  ToolResultAuthority,
} from '../core/protocol';
import type {
  PluginEvent,
  PluginEventDescriptor,
  PluginEventDispatchResult,
} from '../contracts/plugin-events';
import { Check } from 'typebox/value';
import { contextHash } from '../context/fingerprint';
import type {
  PluginManifest,
  PluginBindings,
  PluginCallContext,
  PluginAdoption,
  PluginReplacement,
  PluginSnapshot,
  PluginVersionPin,
  PluginToolDescriptor,
  PluginEffectVerification,
  PluginEffectVerificationInput,
} from '../contracts/plugin';
import type { RunBinding } from '../contracts/identity';
import type { CapabilityReference, PluginToolInvocationMetadata } from '../contracts/capabilities';
import { ToolRegistry } from '../tools/tool-registry';
import { HarnessContextRegistry } from '../harness/contexts';

interface Registration {
  manifest: Readonly<PluginManifest>;
  bindings: PluginBindings;
  adoption: PluginAdoption;
  state: PluginSnapshot['state'];
  controller: AbortController;
  calls: Set<Promise<unknown>>;
  release?: () => void;
  transition?: Promise<void>;
  disposal?: Promise<void>;
}
export interface PluginRuntimeOptions<Input> {
  tools: ToolRegistry;
  contexts: HarnessContextRegistry<Input>;
  /** Resolves the actual running invocation. Model parameters never supply this identity. */
  invocation(callId: string): { binding: RunBinding; generation: string | number };
  contextInvocation(input: Input): { binding: RunBinding; generation: string | number };
  /** A trusted authority checks the manifest's requirements on every call. */
  authorize(input: {
    adoption: PluginAdoption;
    binding: Readonly<RunBinding>;
    required: readonly string[];
    generation: string | number;
    signal: AbortSignal;
  }): Promise<readonly CapabilityReference[]>;
  /** Application boundary can refuse replacement while durable Tasks pin this implementation. */
  beforeReplace?(pluginId: string): void | Promise<void>;
  /** Reports observer failures without changing Agent execution or tool receipts. */
  onEventError?(error: PluginEventDispatchResult['errors'][number]): void;
  /** Host authority verifies the effect receipt against its own business operation record. */
  verifyEffect?(input: PluginEffectVerificationInput): Promise<PluginEffectVerification | null>;
}
const reserved = new Set(['exec', 'file_read', 'file_write', 'file_edit']);
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function copyJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))
      )
        throw new Error('PLUGIN_MANIFEST_NOT_JSON');
      return item;
    }),
  );
}
function validate(manifest: PluginManifest, bindings: PluginBindings): void {
  const id = (value: unknown) =>
    typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(value);
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    manifest.protocol !== 1 ||
    !id(manifest.id) ||
    typeof manifest.version !== 'string' ||
    !manifest.version.trim() ||
    (manifest.implementationHash !== undefined &&
      !/^[a-f0-9]{64}$/.test(manifest.implementationHash)) ||
    !bindings ||
    typeof bindings.actions !== 'object' ||
    !bindings.actions
  )
    throw new Error('PLUGIN_MANIFEST_INVALID');
  const tools = manifest.tools ?? [],
    contexts = manifest.contexts ?? [],
    events = manifest.events ?? [];
  if (
    !Array.isArray(tools) ||
    !Array.isArray(contexts) ||
    !Array.isArray(events) ||
    tools.some((tool) => !tool || typeof tool !== 'object') ||
    contexts.some((provider) => !provider || typeof provider !== 'object') ||
    new Set(tools.map((tool) => tool.name)).size !== tools.length ||
    new Set(contexts.map((provider) => provider.id)).size !== contexts.length ||
    (manifest.capabilities !== undefined &&
      (!Array.isArray(manifest.capabilities) || manifest.capabilities.some((value) => !id(value))))
  )
    throw new Error('PLUGIN_MANIFEST_INVALID');
  for (const tool of tools) {
    if (
      !id(tool.name) ||
      reserved.has(tool.name) ||
      typeof tool.description !== 'string' ||
      !tool.description.trim() ||
      typeof tool.schemaVersion !== 'string' ||
      !tool.schemaVersion.trim() ||
      !id(tool.actionRef) ||
      (tool.resultSchemaId !== undefined && !id(tool.resultSchemaId)) ||
      (tool.resultVersion !== undefined &&
        (!Number.isSafeInteger(tool.resultVersion) || tool.resultVersion < 1)) ||
      (tool.effect !== undefined && !['read', 'write', 'unknown'].includes(tool.effect)) ||
      !Object.hasOwn(bindings.actions, tool.actionRef) ||
      typeof bindings.actions[tool.actionRef] !== 'function' ||
      !tool.parameters ||
      typeof tool.parameters !== 'object' ||
      !['undefined', 'parallel', 'sequential'].includes(String(tool.executionMode)) ||
      (tool.subtools !== undefined &&
        (!Array.isArray(tool.subtools) ||
          tool.subtools.length > 32 ||
          tool.subtools.some((name: unknown) => !id(name) || name === tool.name))) ||
      !['undefined', 'safe', 'never'].includes(String(tool.replay))
    )
      throw new Error('PLUGIN_TOOL_INVALID: ' + tool.name);
  }
  for (const provider of contexts) {
    if (
      !id(provider.id) ||
      !id(provider.actionRef) ||
      !bindings.contexts ||
      !Object.hasOwn(bindings.contexts, provider.actionRef) ||
      typeof bindings.contexts[provider.actionRef] !== 'function' ||
      (provider.order !== undefined && !Number.isFinite(provider.order))
    )
      throw new Error('PLUGIN_CONTEXT_INVALID');
  }
  const eventTypes = new Set([
    'agent_start',
    'agent_end',
    'turn_start',
    'turn_end',
    'message_start',
    'message_end',
    'message_update',
    'tool_execution_start',
    'tool_execution_update',
    'tool_execution_end',
    'before_tool_call',
  ]);
  if (new Set(events.map((listener) => listener?.id)).size !== events.length)
    throw new Error('PLUGIN_EVENT_INVALID');
  for (const listener of events) {
    if (
      !listener ||
      !id(listener.id) ||
      !eventTypes.has(listener.event) ||
      !id(listener.actionRef) ||
      (listener.toolNames !== undefined &&
        (![
          'before_tool_call',
          'tool_execution_start',
          'tool_execution_update',
          'tool_execution_end',
        ].includes(listener.event) ||
          !Array.isArray(listener.toolNames) ||
          listener.toolNames.length === 0 ||
          listener.toolNames.some((name: unknown) => !id(name)))) ||
      !bindings.events ||
      !Object.hasOwn(bindings.events, listener.actionRef) ||
      typeof bindings.events[listener.actionRef] !== 'function' ||
      (listener.order !== undefined && !Number.isFinite(listener.order))
    )
      throw new Error('PLUGIN_EVENT_INVALID');
  }
  if (
    manifest.dependencies !== undefined &&
    (!manifest.dependencies ||
      Array.isArray(manifest.dependencies) ||
      Object.entries(manifest.dependencies).some(
        ([name, version]) =>
          !id(name) || name === manifest.id || typeof version !== 'string' || !version.trim(),
      ))
  )
    throw new Error('PLUGIN_DEPENDENCIES_INVALID');
}

function toolMetadata(
  entry: Registration,
  descriptor: PluginToolDescriptor,
): PluginToolInvocationMetadata {
  return Object.freeze({
    pluginId: entry.manifest.id,
    pluginVersion: entry.manifest.version,
    implementationHash: entry.manifest.implementationHash ?? null,
    manifestHash: entry.adoption.manifestHash,
    actionRef: descriptor.actionRef,
    toolSchemaVersion: descriptor.schemaVersion,
    resultSchemaId:
      descriptor.resultSchemaId ??
      `plugin.result.${contextHash({ pluginId: entry.manifest.id, toolName: descriptor.name, schema: descriptor.resultSchema ?? null })}`,
    resultVersion: descriptor.resultVersion ?? 1,
    effectClass: descriptor.effect ?? 'unknown',
  });
}

function verificationMatches(
  value: PluginEffectVerification | null,
  context: PluginCallContext,
): value is PluginEffectVerification {
  const receipt = value?.receipt,
    tool = context.tool;
  if (
    !value ||
    !tool ||
    !receipt ||
    !['not_dispatched', 'dispatched'].includes(value.dispatch) ||
    receipt.id !== context.callId ||
    receipt.tool !== tool.name ||
    receipt.schemaId !== tool.resultSchemaId ||
    receipt.resultVersion !== tool.resultVersion ||
    receipt.valid !== true ||
    receipt.businessOutcome !== 'unverified' ||
    !/^[a-f0-9]{64}$/.test(receipt.dataDigest) ||
    !Array.isArray(receipt.issues) ||
    !receipt.issues.every((issue) => typeof issue === 'string') ||
    !['returned', 'failed', 'partial', 'unknown', 'pending'].includes(receipt.status) ||
    !['observed', 'committed', 'selected', 'queued', 'not_applied', 'partial', 'unknown'].includes(
      receipt.effect,
    )
  )
    return false;
  if (value.dispatch === 'not_dispatched')
    return receipt.effect === 'not_applied' && receipt.status === 'failed';
  return receipt.effect !== 'not_applied';
}

/** Trusted in-process extensions. A manifest never grants host OS capabilities. */
export class PluginRuntime<Input> {
  private readonly registrations = new Map<string, Registration>();
  private readonly verifiedResults = new WeakMap<
    object,
    {
      callId: string;
      toolName: string;
      bindingHash: string;
      generation: string | number;
      signal: AbortSignal;
      dispatch: PluginEffectVerification['dispatch'];
    }
  >();
  private sequence = 0;
  private closed = false;
  private closing?: Promise<void>;
  private readonly replacements = new Map<string, Promise<PluginReplacement>>();
  constructor(private readonly options: PluginRuntimeOptions<Input>) {}

  register(input: PluginManifest, bindings: PluginBindings): PluginAdoption {
    if (this.closed) throw new Error('PLUGIN_RUNTIME_CLOSED');
    const manifest = freeze(copyJson(input));
    validate(manifest, bindings);
    if (this.registrations.has(manifest.id))
      throw new Error('PLUGIN_ALREADY_REGISTERED: ' + manifest.id);
    const adoption = freeze({
      id: manifest.id,
      version: manifest.version,
      generation: ++this.sequence,
      manifestHash: contextHash(manifest),
    });
    this.registrations.set(manifest.id, {
      manifest,
      adoption,
      bindings: Object.freeze({
        ...bindings,
        events: Object.freeze({ ...bindings.events }),
        actions: Object.freeze({ ...bindings.actions }),
        contexts: Object.freeze({ ...bindings.contexts }),
      }),
      state: 'registered',
      controller: new AbortController(),
      calls: new Set(),
    });
    return { ...adoption };
  }

  /** Replace one loaded implementation after draining its calls. The Host must protect durable Task pins. */
  replace(input: PluginManifest, bindings: PluginBindings): Promise<PluginReplacement> {
    const pending = this.replacements.get(input?.id);
    if (pending) return pending.then(() => this.replace(input, bindings));
    const replacement = this.replaceOnce(input, bindings);
    if (input && typeof input.id === 'string') this.replacements.set(input.id, replacement);
    void replacement
      .finally(() => {
        if (this.replacements.get(input.id) === replacement) this.replacements.delete(input.id);
      })
      .catch(() => undefined);
    return replacement;
  }

  private async replaceOnce(
    input: PluginManifest,
    bindings: PluginBindings,
  ): Promise<PluginReplacement> {
    if (this.closed) throw new Error('PLUGIN_RUNTIME_CLOSED');
    await this.options.beforeReplace?.(input.id);
    if (this.closed) throw new Error('PLUGIN_RUNTIME_CLOSED');
    const manifest = freeze(copyJson(input));
    validate(manifest, bindings);
    const previous = this.entry(manifest.id);
    if (previous.state !== 'active') throw new Error('PLUGIN_REPLACEMENT_REQUIRES_ACTIVE_PLUGIN');
    if (manifest.version === previous.manifest.version)
      throw new Error('PLUGIN_REPLACEMENT_REQUIRES_VERSION_BUMP');
    if (
      [...this.registrations.values()].some(
        (other) => other.state === 'active' && other.manifest.dependencies?.[manifest.id],
      )
    )
      throw new Error('PLUGIN_DEPENDENTS_ACTIVE: ' + manifest.id);

    await this.deactivate(manifest.id);
    this.registrations.delete(manifest.id);
    let adoption: PluginAdoption;
    try {
      adoption = this.register(manifest, bindings);
      await this.activate(manifest.id);
    } catch (error) {
      const candidate = this.registrations.get(manifest.id);
      if (candidate) {
        await this.dispose(manifest.id).catch(() => undefined);
        this.registrations.delete(manifest.id);
      }
      // Re-adopt the old code under a fresh Registration object. Captured handlers
      // from the prior generation must stay revoked even when activation rolls back.
      previous.state = 'disposed';
      this.register(previous.manifest, previous.bindings);
      await this.activate(manifest.id).catch((restoreError) => {
        throw new AggregateError([error, restoreError], 'PLUGIN_REPLACEMENT_AND_RESTORE_FAILED');
      });
      throw error;
    }

    let cleanupError: string | undefined;
    try {
      await previous.bindings.dispose?.();
    } catch (error) {
      cleanupError = error instanceof Error ? error.message : String(error);
    }
    previous.state = 'disposed';
    return { adoption, ...(cleanupError ? { cleanupError } : {}) };
  }

  snapshots(): PluginSnapshot[] {
    return [...this.registrations.values()]
      .sort((left, right) => left.adoption.id.localeCompare(right.adoption.id))
      .map((entry) => ({ ...entry.adoption, state: entry.state }));
  }
  adopted(): PluginAdoption[] {
    return this.snapshots()
      .filter((entry) => entry.state === 'active')
      .map(({ state: _state, ...entry }) => entry);
  }
  pinnedVersions(): PluginVersionPin[] {
    return this.adopted().map(({ generation: _generation, ...pin }) => pin);
  }
  contextIds(): string[] {
    return [...this.registrations.values()]
      .filter((entry) => entry.state === 'active')
      .flatMap((entry) =>
        (entry.manifest.contexts ?? []).map(
          (provider) => `plugin:${entry.manifest.id}:${provider.id}`,
        ),
      );
  }
  assertAdopted(expected: readonly PluginVersionPin[]): void {
    // A fresh process may register the same manifests in a different order. Only loaded exact versions qualify.
    const pins = expected
      .map((pin) => ({ id: pin.id, version: pin.version, manifestHash: pin.manifestHash }))
      .sort((left, right) => left.id.localeCompare(right.id));
    if (contextHash(pins) !== contextHash(this.pinnedVersions()))
      throw new Error('PLUGIN_ADOPTION_CHANGED');
  }
  private entry(id: string): Registration {
    const entry = this.registrations.get(id);
    if (!entry) throw new Error('PLUGIN_UNAVAILABLE: ' + id);
    return entry;
  }
  private active(entry: Registration): void {
    if (this.closed || entry.state !== 'active' || entry.controller.signal.aborted)
      throw new Error('PLUGIN_INACTIVE: ' + entry.manifest.id);
  }
  private track<T>(entry: Registration, action: () => Promise<T>): Promise<T> {
    this.active(entry);
    const pending = Promise.resolve().then(action);
    entry.calls.add(pending);
    void pending.finally(() => entry.calls.delete(pending)).catch(() => undefined);
    return pending;
  }
  private async callContext(
    entry: Registration,
    callId: string,
    identity: { binding: RunBinding; generation: string | number },
    signal?: AbortSignal,
    tool?: PluginCallContext['tool'],
  ): Promise<PluginCallContext> {
    this.active(entry);
    const combined = signal
      ? AbortSignal.any([signal, entry.controller.signal])
      : entry.controller.signal;
    combined.throwIfAborted();
    const binding = freeze(copyJson(identity.binding));
    if (
      !binding.workspaceId ||
      !binding.sessionId ||
      !(
        binding.agentId === null ||
        (typeof binding.agentId === 'string' && binding.agentId.length > 0)
      ) ||
      !(
        (typeof identity.generation === 'string' && identity.generation.length > 0) ||
        (typeof identity.generation === 'number' && Number.isFinite(identity.generation))
      ) ||
      (binding.generation !== undefined && binding.generation !== identity.generation)
    )
      throw new Error('PLUGIN_INVOCATION_INVALID');
    const capabilities = await this.options.authorize({
      adoption: { ...entry.adoption },
      binding,
      required: entry.manifest.capabilities ?? [],
      generation: identity.generation,
      signal: combined,
    });
    combined.throwIfAborted();
    this.active(entry);
    if (!Array.isArray(capabilities)) throw new Error('PLUGIN_AUTHORIZATION_INVALID');
    return Object.freeze({
      plugin: Object.freeze({ id: entry.manifest.id, version: entry.manifest.version }),
      binding,
      generation: identity.generation,
      callId,
      capabilities: freeze(copyJson(capabilities)),
      signal: combined,
      ...(tool ? { tool: Object.freeze({ ...tool }) } : {}),
    });
  }

  /** Recognizes only results verified by the Host authority for this exact run and call. */
  resultAuthority(getBinding: () => RunBinding): ToolResultAuthority {
    return {
      retainFailure: () => undefined,
      retainResult: (result, invocation) => {
        const proof =
          result && typeof result === 'object' ? this.verifiedResults.get(result) : undefined;
        if (
          !proof ||
          proof.callId !== invocation.toolCallId ||
          proof.toolName !== invocation.toolName ||
          (proof.signal.aborted && proof.dispatch !== 'not_dispatched')
        )
          return undefined;
        try {
          const binding = getBinding();
          return binding.generation === proof.generation &&
            contextHash(binding) === proof.bindingHash
            ? result
            : undefined;
        } catch {
          return undefined;
        }
      },
    };
  }

  private listeners(
    type: PluginEvent['type'],
    toolName?: string,
  ): Array<{ entry: Registration; listener: PluginEventDescriptor }> {
    return [...this.registrations.values()]
      .filter((entry) => entry.state === 'active')
      .flatMap((entry) =>
        (entry.manifest.events ?? [])
          .filter(
            (listener) =>
              listener.event === type &&
              (!listener.toolNames ||
                (toolName !== undefined && listener.toolNames.includes(toolName))),
          )
          .map((listener) => ({ entry, listener })),
      )
      .sort((left, right) => (left.listener.order ?? 0) - (right.listener.order ?? 0));
  }

  /** Observations are isolated copies. Failures never replace an actual tool receipt. */
  async dispatch(
    event: AgentEvent,
    callId: string,
    signal?: AbortSignal,
  ): Promise<PluginEventDispatchResult> {
    const errors: PluginEventDispatchResult['errors'] = [];
    for (const { entry, listener } of this.listeners(
      event.type,
      'toolName' in event ? event.toolName : undefined,
    )) {
      // A preceding listener may have yielded while this registration was revoked.
      if (entry.state !== 'active') continue;
      try {
        await this.track(entry, async () => {
          const context = await this.callContext(
            entry,
            callId,
            this.options.invocation(callId),
            signal,
          );
          await entry.bindings.events![listener.actionRef]!(freeze(copyJson(event)), context);
        });
      } catch (error) {
        const failure = {
          pluginId: entry.manifest.id,
          listenerId: listener.id,
          message: error instanceof Error ? error.message : 'PLUGIN_EVENT_FAILED',
        };
        errors.push(failure);
        try {
          this.options.onEventError?.(failure);
        } catch {
          /* Reporting cannot change agent execution. */
        }
      }
    }
    return { errors };
  }

  /** An explicit block or a failed security gate denies dispatch; an empty decision permits it. */
  async beforeToolCall(
    value: BeforeToolCallContext,
    signal?: AbortSignal,
  ): Promise<BeforeToolCallResult | undefined> {
    for (const { entry, listener } of this.listeners('before_tool_call', value.toolCall.name)) {
      try {
        const decision = await this.track(entry, async () => {
          const context = await this.callContext(
            entry,
            value.toolCall.id,
            this.options.invocation(value.toolCall.id),
            signal,
          );
          // Context tool implementations are deliberately omitted from the serializable plugin payload.
          const payload = {
            ...value,
            context: { systemPrompt: value.context.systemPrompt, messages: value.context.messages },
          };
          const result = await entry.bindings.events![listener.actionRef]!(
            freeze(copyJson({ type: 'before_tool_call', value: payload })),
            context,
          );
          context.signal.throwIfAborted();
          this.active(entry);
          return result;
        });
        if (decision?.block === true)
          return { block: true, reason: decision.reason, terminate: decision.terminate };
      } catch {
        return { block: true, reason: `Plugin gate failed: ${entry.manifest.id}/${listener.id}` };
      }
    }
    return undefined;
  }

  activate(id: string): Promise<void> {
    const entry = this.entry(id);
    if (this.closed) return Promise.reject(new Error('PLUGIN_RUNTIME_CLOSED'));
    if (entry.transition) return entry.transition.then(() => this.activate(id));
    if (entry.state === 'active') return Promise.resolve();
    if (entry.state === 'disposed') return Promise.reject(new Error('PLUGIN_DISPOSED'));
    const transition = (async () => {
      for (const [dependency, version] of Object.entries(entry.manifest.dependencies ?? {})) {
        const adopted = this.registrations.get(dependency);
        if (adopted?.state !== 'active' || adopted.manifest.version !== version)
          throw new Error('PLUGIN_DEPENDENCY_UNAVAILABLE: ' + dependency);
      }
      entry.controller = new AbortController();
      const releases: Array<() => void> = [];
      try {
        await entry.bindings.activate?.(entry.controller.signal);
        if (this.closed) throw new Error('PLUGIN_RUNTIME_CLOSED');
        // Dependencies may have changed while an asynchronous activation hook ran.
        for (const [dependency, version] of Object.entries(entry.manifest.dependencies ?? {})) {
          const adopted = this.registrations.get(dependency);
          if (adopted?.state !== 'active' || adopted.manifest.version !== version)
            throw new Error('PLUGIN_DEPENDENCY_UNAVAILABLE: ' + dependency);
        }
        const tools: AgentTool[] = (entry.manifest.tools ?? []).map((descriptor) => {
          const metadata = toolMetadata(entry, descriptor);
          const tool = Object.freeze({
            name: descriptor.name,
            actionRef: descriptor.actionRef,
            schemaVersion: descriptor.schemaVersion,
            resultSchemaId: metadata.resultSchemaId,
            resultVersion: metadata.resultVersion,
            effectClass: metadata.effectClass,
          });
          return {
            name: descriptor.name,
            label: descriptor.name,
            description: descriptor.description,
            parameters: descriptor.parameters,
            auditMetadata: metadata,
            executionMode: descriptor.subtools
              ? 'sequential'
              : (descriptor.executionMode ?? 'sequential'),
            ...(descriptor.subtools ? { subtools: descriptor.subtools } : {}),
            replay: descriptor.replay ?? 'never',
            execute: (callId, args, signal, _update, invokeTool) =>
              this.track(entry, async () => {
                const context = await this.callContext(
                  entry,
                  callId,
                  this.options.invocation(callId),
                  signal,
                  tool,
                );
                if (!Check(descriptor.parameters, args))
                  throw new Error('PLUGIN_ARGUMENTS_INVALID');
                const result = await entry.bindings.actions[descriptor.actionRef]!(
                  copyJson(args),
                  invokeTool
                    ? Object.freeze({
                        ...context,
                        invokeTool: (name: string, args: Record<string, unknown>) =>
                          invokeTool(name, args, context.signal),
                      })
                    : context,
                );
                // Keep actual results after cancellation; the action's trusted service owns effect truth.
                if (
                  !result ||
                  !Array.isArray(result.content) ||
                  (descriptor.resultSchema && !Check(descriptor.resultSchema, result.details))
                )
                  throw new Error('PLUGIN_RESULT_INVALID');
                const details =
                  result.details &&
                  typeof result.details === 'object' &&
                  !Array.isArray(result.details)
                    ? (result.details as Record<string, unknown>)
                    : undefined;
                if (!this.options.verifyEffect || !details?.receipt) return result;
                try {
                  const verified = await this.options.verifyEffect({
                    context,
                    receipt: copyJson(details.receipt),
                  });
                  if (
                    !verificationMatches(verified, context) ||
                    (context.signal.aborted && verified.dispatch !== 'not_dispatched')
                  )
                    return result;
                  const retained = freeze(
                    copyJson({ ...result, details: { ...details, receipt: verified.receipt } }),
                  ) as AgentToolResult;
                  this.verifiedResults.set(retained, {
                    callId,
                    toolName: descriptor.name,
                    bindingHash: contextHash(context.binding),
                    generation: context.generation,
                    signal: context.signal,
                    dispatch: verified.dispatch,
                  });
                  return retained;
                } catch {
                  return result;
                }
              }),
          };
        });
        releases.push(
          this.options.tools.registerOwned(
            `plugin:${entry.manifest.id}@${entry.manifest.version}`,
            tools,
          ),
        );
        for (const provider of entry.manifest.contexts ?? [])
          releases.push(
            this.options.contexts.register({
              id: `plugin:${entry.manifest.id}:${provider.id}`,
              version: Number.parseInt(entry.adoption.manifestHash.slice(0, 12), 16) + 1,
              description: `Context from ${entry.manifest.id}@${entry.manifest.version}`,
              order: provider.order,
              source: {
                id: `plugin:${entry.manifest.id}:${provider.id}`,
                version: entry.manifest.version,
                trust: 'plugin',
              },
              read: (input, request) =>
                this.track(entry, async () => {
                  const context = await this.callContext(
                    entry,
                    `context:${provider.id}`,
                    this.options.contextInvocation(input),
                    request.signal,
                  );
                  const contributions =
                    await entry.bindings.contexts![provider.actionRef]!(context);
                  context.signal.throwIfAborted();
                  this.active(entry);
                  return { contributions };
                }),
            }),
          );
        entry.release = () => {
          for (const release of releases.reverse()) release();
        };
        entry.state = 'active';
      } catch (error) {
        for (const release of releases.reverse()) release();
        entry.controller.abort();
        entry.state = 'inactive';
        await entry.bindings.deactivate?.();
        throw error;
      }
    })();
    entry.transition = transition;
    void transition
      .finally(() => {
        if (entry.transition === transition) entry.transition = undefined;
      })
      .catch(() => undefined);
    return transition;
  }

  deactivate(id: string): Promise<void> {
    const entry = this.entry(id);
    if (entry.transition) return entry.transition.then(() => this.deactivate(id));
    if (entry.state !== 'active' && entry.state !== 'deactivating') return Promise.resolve();
    if (
      [...this.registrations.values()].some(
        (other) => other.state === 'active' && other.manifest.dependencies?.[id],
      )
    )
      return Promise.reject(new Error('PLUGIN_DEPENDENTS_ACTIVE: ' + id));
    entry.state = 'deactivating';
    entry.controller.abort(new Error('PLUGIN_DEACTIVATED'));
    entry.release?.();
    entry.release = undefined;
    const transition = (async () => {
      await Promise.allSettled([...entry.calls]);
      await entry.bindings.deactivate?.();
      entry.state = 'inactive';
    })();
    entry.transition = transition;
    void transition
      .finally(() => {
        if (entry.transition === transition) entry.transition = undefined;
      })
      .catch(() => undefined);
    return transition;
  }

  dispose(id: string): Promise<void> {
    const entry = this.entry(id);
    if (entry.disposal) return entry.disposal;
    entry.disposal = (async () => {
      await this.deactivate(id);
      if (entry.state === 'disposed') return;
      await entry.bindings.dispose?.();
      entry.state = 'disposed';
    })();
    // Identity and version remain reserved until this runtime closes.
    return entry.disposal;
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await Promise.allSettled([...this.replacements.values()]);
      await Promise.allSettled([...this.registrations.values()].map((entry) => entry.transition));
      const remaining = new Set(this.registrations.keys());
      while (remaining.size) {
        const leaf = [...remaining].find(
          (id) =>
            ![...remaining].some(
              (other) =>
                this.entry(other).state === 'active' &&
                this.entry(other).manifest.dependencies?.[id],
            ),
        );
        if (!leaf) throw new Error('PLUGIN_DEPENDENCY_CYCLE');
        await this.dispose(leaf);
        remaining.delete(leaf);
      }
    })();
    return this.closing;
  }
}
