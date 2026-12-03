import { serialize, deserialize } from 'node:v8';
import { prepareRequestImages, projectRequestImages } from './images';
import type { ContextResultStore } from './spill';
import type { AgentMessage, AgentTool, AgentToolResult } from '../core/protocol';
import { convertToLlm } from '../core/messages';
import { projectMessageImages } from '../model/native/image-projection';
import { captureAuthorizedTool as captureTool } from '../core/prepared-request';
import type { AssistantMessage, Context, Model, ModelThinkingLevel } from '../model/native/types';
import type {
  AsyncTextTokenCounter,
  ContextBudget,
  ContextContributionProvider,
  ContextManifestEntry,
  ContextReadInput,
  ModelUsage,
  RequestTokenCounter,
  RunBinding,
  TextTokenCounter,
} from '../contracts';
import { toContextModelDescriptor, type ModelIdentity } from '../contracts/model';
import { HarnessContextRegistry } from '../harness/contexts';
import {
  ContextManager,
  type ContextManagerOptions,
  type PendingCompactionRequest,
} from './context-manager';
import type { CompactionPolicy, CompactionRouteSnapshot } from './settings';
import { readProjection, transcriptHash, type ContextProjection } from './projection';
import { contextHash } from './fingerprint';
import {
  estimateRequestTokens,
  RequestPressureMeter,
  type RequestFingerprint,
  type RequestRoute,
} from './request-pressure';
import { contextOutputBudget, requestAdmission, type RequestAdmission } from './admission-policy';
import {
  assembleContext,
  assertContextToolPairs,
  ContextPreparationError,
  inlineContextSources,
  contextWireData,
  type ContextAssemblySource,
  type InlineContextContribution,
  type PreparedContextSource,
} from './context-assembly';
export { ContextPreparationError } from './context-assembly';
export type {
  InlineContextContribution,
  SourcedContextContribution,
  PreparedContextSource,
} from './context-assembly';

/** Keep archived entries addressable for snapshot verification and a boundary
 * change, without keeping a second expanded history in the preparation queue. */
function captureTranscript(source: readonly AgentMessage[], boundary: number): AgentMessage[] {
  const snapshot: AgentMessage[] = new Array(source.length);
  for (let i = 0; i < source.length; i++) {
    if (i < boundary) {
      const encoded = serialize(source[i]);
      Object.defineProperty(snapshot, i, {
        enumerable: true,
        configurable: true,
        get: () => deserialize(encoded),
      });
    } else snapshot[i] = structuredClone(source[i]!);
  }
  return snapshot;
}

export interface ContextRequestBudget
  extends ContextBudget, Omit<RequestAdmission, 'pressureTokens'> {}
export interface ContextServiceSnapshot {
  schema: 'miao.context.prepared/1';
  bindingHash: string;
  /** Session ownership is separate from an execution attempt; absent in early snapshots. */
  ownerHash?: string;
  modelHash: string;
  sourceHash: string;
  systemHash: string;
  toolSchemaHash: string;
  settingsHash: string;
  transcriptCount: number;
  transcriptHash: string;
  contextHash: string;
  manifest: ContextManifestEntry[];
  sources: PreparedContextSource[];
  budget: ContextRequestBudget;
  /** Effective trigger for this preparation; absent in older snapshots. Null means unavailable. */
  compactionTriggerTokens?: number | null;
  projection?: ContextProjection;
  /** Exact preparation binding, retained for inspection. Historical snapshots may omit it. */
  taskId?: string | null;
  executionId?: string | null;
  preparedAt?: number;
  model?: ModelIdentity;
  policy?: { id: string; version: string | number };
  imageProjection?: { retained: string[]; omitted: string[] };
  integrityHash: string;
}
export interface PreparedContext {
  binding: RunBinding;
  model: Model;
  /** The executor consumes this payload directly; it must not project the transcript again. */
  context: Context;
  /** Descriptors are bound only to this preparation's already-authorized handlers. */
  tools: AgentTool[];
  manifest: ContextManifestEntry[];
  sources: PreparedContextSource[];
  budget: ContextRequestBudget;
  maxOutputTokens: number;
  thinkingLevel: ModelThinkingLevel;
  fingerprints: {
    model: string;
    sources: string;
    system: string;
    tools: string;
    transcript: string;
    context: string;
  };
  snapshot: ContextServiceSnapshot;
}
export interface PrepareContextInput {
  binding: RunBinding;
  model: Model;
  transcript: readonly AgentMessage[];
  systemPrompt?: string;
  tools?: readonly AgentTool[];
  authorizedTools?: readonly AgentTool[];
  contributions?: readonly InlineContextContribution[];
  providerIds?: readonly string[];
  /** Registry adapter versions; real adopted source versions remain in the manifest. */
  providerVersions?: Readonly<Record<string, number>>;
  maxOutputTokens?: number;
  thinkingLevel?: ModelThinkingLevel;
  /** Snapshot of the effective externally owned projection policy for this request. */
  policy?: { id: string; version: string | number };
  signal?: AbortSignal;
  restore?: ContextServiceSnapshot;
  /** Imports projection state only, after owner/source/policy/transcript checks. No old handlers or usage are adopted. */
  restoreProjection?: ContextServiceSnapshot;
  forceCompact?: boolean;
  compact?: PendingCompactionRequest;
}
export interface ContextToolResultInput {
  binding: RunBinding;
  result: AgentToolResult<unknown>;
  toolName: string;
  maxInlineTokens?: number;
  signal?: AbortSignal;
}
export interface ContextServiceOptions {
  imageStore?: ContextResultStore;
  manager?: ContextManager;
  registry?: HarnessContextRegistry<ContextReadInput>;
  policy?: { id: string; version: string | number };
  /** Used only when a manager or legacy projection hook was not supplied. */
  managerOptions?: Omit<
    ContextManagerOptions,
    'contextWindow' | 'maxOutputTokens' | 'requestOverheadTokens' | 'requestPressureTokens'
  >;
  /** Stable identity for a manager-owned policy when the manager is supplied separately. */
  compactionPolicy?: CompactionPolicy;
  /** Compatibility projection, selected instead of constructing another manager. */
  project?(messages: readonly AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]>;
  resolveTextTokenizer?(
    model: Model,
    signal?: AbortSignal,
  ):
    | TextTokenCounter
    | AsyncTextTokenCounter
    | undefined
    | Promise<TextTokenCounter | AsyncTextTokenCounter | undefined>;
  resolveRequestTokenizer?(
    model: Model,
    signal?: AbortSignal,
    route?: CompactionRouteSnapshot,
  ): RequestTokenCounter | undefined | Promise<RequestTokenCounter | undefined>;
  /** Reuse the existing spill/truncation policy; absent storage/policy means keep the full result. */
  resultPolicy?(input: ContextToolResultInput): Promise<AgentToolResult<unknown> | undefined>;
}

function freezeData<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeData(child);
    Object.freeze(value);
  }
  return value;
}
function abort(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}
async function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    abort(signal);
  }
  let remove = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('CONTEXT_PREPARATION_CANCELLED'));
        signal.addEventListener('abort', onAbort, { once: true });
        remove = () => signal.removeEventListener('abort', onAbort);
        if (signal.aborted) onAbort();
      }),
    ]);
  } finally {
    remove();
  }
}
function validCount(value: number, id: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new ContextPreparationError(
      'CONTEXT_TOKENIZER_INVALID',
      `Tokenizer returned an invalid count: ${id}`,
    );
  return value;
}
function bindingHash(binding: RunBinding): string {
  if (
    !binding ||
    !binding.workspaceId?.trim() ||
    !binding.sessionId?.trim() ||
    !(binding.agentId === null || (typeof binding.agentId === 'string' && binding.agentId.trim()))
  )
    throw new ContextPreparationError(
      'CONTEXT_BINDING_INVALID',
      'Context must name its exact workspace, session and nullable Agent identity.',
    );
  if (
    (binding.taskId !== undefined &&
      binding.taskId !== null &&
      (typeof binding.taskId !== 'string' || !binding.taskId.trim())) ||
    (binding.executionId !== undefined &&
      binding.executionId !== null &&
      (typeof binding.executionId !== 'string' || !binding.executionId.trim())) ||
    (binding.generation !== undefined &&
      !(typeof binding.generation === 'string'
        ? !!binding.generation.trim()
        : typeof binding.generation === 'number' && Number.isFinite(binding.generation)))
  )
    throw new ContextPreparationError(
      'CONTEXT_BINDING_INVALID',
      'Task, execution and generation identities must be explicit and valid when supplied.',
    );
  return contextHash(contextWireData(binding, 'run binding'));
}
function modelHash(model: Model): string {
  if (!model?.id?.trim() || !model.provider?.trim() || !model.api?.trim())
    throw new ContextPreparationError(
      'CONTEXT_MODEL_INVALID',
      'A prepared request requires an explicit model route.',
    );
  return contextHash(contextWireData(model, 'model route'));
}
function snapshotPayload(snapshot: ContextServiceSnapshot) {
  const { integrityHash: _hash, ...payload } = snapshot;
  return payload;
}
function snapshotIntegrity(snapshot: ContextServiceSnapshot): boolean {
  return (
    snapshot.schema === 'miao.context.prepared/1' &&
    typeof snapshot.integrityHash === 'string' &&
    snapshot.integrityHash === contextHash(snapshotPayload(snapshot))
  );
}
/** Read-only verification for inspection; it never adopts or rewrites a snapshot. */
export function readContextServiceSnapshot(value: unknown): ContextServiceSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const snapshot = value as ContextServiceSnapshot;
  const budget = snapshot.budget;
  if (
    !budget ||
    typeof budget !== 'object' ||
    !Number.isFinite(budget.pressureTokens) ||
    !Number.isFinite(budget.estimatedTokens) ||
    (snapshot.compactionTriggerTokens !== undefined &&
      snapshot.compactionTriggerTokens !== null &&
      (!Number.isSafeInteger(snapshot.compactionTriggerTokens) ||
        snapshot.compactionTriggerTokens < 0)) ||
    !Array.isArray(snapshot.manifest) ||
    !Array.isArray(snapshot.sources) ||
    typeof snapshot.bindingHash !== 'string' ||
    typeof snapshot.modelHash !== 'string' ||
    typeof snapshot.sourceHash !== 'string' ||
    typeof snapshot.systemHash !== 'string' ||
    typeof snapshot.toolSchemaHash !== 'string' ||
    typeof snapshot.transcriptHash !== 'string' ||
    typeof snapshot.contextHash !== 'string'
  )
    return undefined;
  return snapshotIntegrity(snapshot) ? structuredClone(snapshot) : undefined;
}
function textContent(context: Context): string {
  return [
    context.systemPrompt ?? '',
    JSON.stringify(context.tools ?? []),
    ...context.messages.flatMap((message) => {
      if (typeof message.content === 'string') return [message.content];
      return message.content.flatMap((part) =>
        part.type === 'text'
          ? [part.text]
          : part.type === 'thinking'
            ? [part.thinking]
            : part.type === 'toolCall'
              ? [part.name, JSON.stringify(part.arguments)]
              : [],
      );
    }),
  ].join('\n');
}

/** One request-preparation boundary over the existing projection/compaction authority. */
export class ContextService {
  readonly registry: HarnessContextRegistry<ContextReadInput>;
  private readonly manager?: ContextManager;
  private readonly pressure = new RequestPressureMeter();
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private active?: AbortController;
  private readonly resultProjections = new Set<AbortController>();
  private current?: { input: PrepareContextInput; assembly: ReturnType<typeof assembleContext> };
  private epoch?: string;
  private ownerHash?: string;
  private prepared?: PreparedContext;
  private usageRecordedFor?: PreparedContext;
  private lastAssembly?: ReturnType<typeof assembleContext>;
  private lastRoute?: RequestRoute;
  private lastImageSupport?: boolean;

  constructor(private readonly options: ContextServiceOptions = {}) {
    this.options = {
      ...options,
      ...(options.managerOptions
        ? {
            managerOptions: {
              ...options.managerOptions,
              ...(options.managerOptions.budget
                ? { budget: { ...options.managerOptions.budget } }
                : {}),
              ...(options.managerOptions.compaction
                ? { compaction: structuredClone(options.managerOptions.compaction) }
                : {}),
            },
          }
        : {}),
      ...(options.policy ? { policy: { ...options.policy } } : {}),
    };
    this.registry = options.registry ?? new HarnessContextRegistry<ContextReadInput>();
    const summarize = options.managerOptions?.summarize;
    this.manager =
      options.manager ??
      (options.project
        ? undefined
        : new ContextManager({
            ...options.managerOptions,
            compaction: this.options.compactionPolicy ?? this.options.managerOptions?.compaction,
            ...(summarize
              ? {
                  summarize: (
                    messages: readonly AgentMessage[],
                    previous: string | undefined,
                    signal?: AbortSignal,
                    request?: import('./context-manager').CompactionSummaryRequest,
                  ) => {
                    abort(signal);
                    const work = Promise.resolve(summarize(messages, previous, signal, request));
                    return signal ? cancellable(work, signal) : work;
                  },
                }
              : {}),
            contextWindow: () => this.current?.input.model.contextWindow ?? 0,
            maxOutputTokens: () =>
              this.current
                ? contextOutputBudget(
                    this.current.input.model.contextWindow,
                    this.current.input.maxOutputTokens ?? this.current.input.model.maxTokens,
                    this.current.input.model.maxTokens,
                  )
                : 0,
            requestOverheadTokens: () => this.getRequestOverheadTokens() ?? 0,
            requestPressureTokens: (messages) => this.getProjectedPressureTokens(messages),
          }));
  }

  register(provider: ContextContributionProvider): () => void {
    return this.registry.register({
      id: provider.id,
      version: 1,
      source: provider.source,
      order: provider.order,
      description: `Context contribution: ${provider.id}`,
      read: async (input, request) => ({
        contributions: await provider.read({ ...input, signal: request.signal ?? input.signal }),
      }),
    });
  }
  get lastPrepared(): PreparedContext | undefined {
    return this.prepared;
  }
  get snapshot(): ContextServiceSnapshot | undefined {
    return this.prepared ? structuredClone(this.prepared.snapshot) : undefined;
  }
  getBoundaryIndex(): number {
    return this.manager?.getBoundaryIndex() ?? 0;
  }
  getState() {
    return this.manager?.getState();
  }
  compactNow(): void {
    this.manager?.compactNow();
  }
  reset(): void {
    this.generation++;
    this.active?.abort(
      new ContextPreparationError('CONTEXT_PREPARATION_STALE', 'Context ownership was reset.'),
    );
    for (const controller of this.resultProjections)
      controller.abort(
        new ContextPreparationError('CONTEXT_PREPARATION_STALE', 'Context ownership was reset.'),
      );
    this.manager?.reset();
    this.pressure.reset();
    this.epoch = undefined;
    this.ownerHash = undefined;
    this.prepared = undefined;
    this.usageRecordedFor = undefined;
    this.current = undefined;
    this.lastAssembly = undefined;
    this.lastRoute = undefined;
    this.lastImageSupport = undefined;
    this.requestImages = undefined;
  }
  startAt(messageIndex: number): void {
    this.generation++;
    this.active?.abort(
      new ContextPreparationError('CONTEXT_PREPARATION_STALE', 'Context boundary changed.'),
    );
    for (const controller of this.resultProjections)
      controller.abort(
        new ContextPreparationError('CONTEXT_PREPARATION_STALE', 'Context boundary changed.'),
      );
    this.manager?.startAt(messageIndex);
    this.pressure.reset();
    this.prepared = undefined;
    this.usageRecordedFor = undefined;
    this.current = undefined;
    this.lastAssembly = undefined;
    this.lastRoute = undefined;
  }
  /** The existing summary path sees this preparation's exact assembly without reading providers again. */
  private requestImages?: Awaited<ReturnType<typeof prepareRequestImages>>;
  /**
   * The projection as a Context, sharing message content with the caller.
   *
   * Measuring a projection needs its content, not a private copy of it: sealing costs one
   * whole-projection stringify and parse, and a single preparation measures the same projection
   * several times. Callers that hand the Context to a tokenizer or to the model use
   * `getProjectionContext`, which seals.
   */
  private projectionContext(messages: readonly AgentMessage[]): Context | undefined {
    const assembly = this.current?.assembly ?? this.lastAssembly;
    if (!assembly) return undefined;
    return {
      ...(assembly.systemPrompt ? { systemPrompt: assembly.systemPrompt } : {}),
      messages: projectMessageImages(
        this.requestImages
          ? projectRequestImages(
              convertToLlm([...assembly.messages, ...messages]),
              this.requestImages,
            )
          : convertToLlm([...assembly.messages, ...messages]),
        this.current?.input.model.input.includes('image') ?? this.lastImageSupport ?? true,
      ),
      ...(assembly.descriptors.length ? { tools: assembly.descriptors } : {}),
    };
  }
  getProjectionContext(messages: readonly AgentMessage[]): Context | undefined {
    const context = this.projectionContext(messages);
    return context ? sealImageContext(context, 'projection context') : undefined;
  }
  getRequestOverheadTokens(): number | undefined {
    const context = this.projectionContext([]);
    return context ? estimateRequestTokens(context) : undefined;
  }
  getProjectedPressureTokens(messages: readonly AgentMessage[]): number | undefined {
    const context = this.projectionContext(messages);
    const route = this.current
      ? this.route(
          this.current.input.model,
          this.current.input.maxOutputTokens,
          this.current.input.thinkingLevel,
        )
      : this.lastRoute;
    return context && route
      ? this.pressure.measureFingerprint(this.pressure.fingerprintOf(context, route)).pressureTokens
      : undefined;
  }
  measure(
    context: Context,
    model: Model,
    maxOutputTokens?: number,
    thinkingLevel?: ModelThinkingLevel,
    current?: RequestFingerprint,
  ) {
    const active = this.current?.input;
    const sameRoute = (candidate?: Model) =>
      candidate?.provider === model.provider &&
      candidate?.id === model.id &&
      candidate?.api === model.api;
    const effectiveThinking =
      thinkingLevel ??
      (sameRoute(active?.model)
        ? active?.thinkingLevel
        : sameRoute(this.prepared?.model)
          ? this.prepared?.thinkingLevel
          : undefined) ??
      'off';
    const route = this.route(model, maxOutputTokens, effectiveThinking);
    return this.pressure.measureFingerprint(current ?? this.pressure.fingerprintOf(context, route));
  }
  private route(
    model: Model,
    maxOutputTokens?: number,
    thinkingLevel: ModelThinkingLevel = 'off',
  ): RequestRoute {
    return {
      providerId: model.provider,
      modelId: model.id,
      api: model.api,
      maxTokens: contextOutputBudget(
        model.contextWindow,
        maxOutputTokens ?? model.maxTokens,
        model.maxTokens,
      ),
      reasoning: thinkingLevel,
    };
  }

  prepare(input: PrepareContextInput): Promise<PreparedContext> {
    // Capture caller-owned mutable inputs before asynchronous/queued reads begin.
    let captured: PrepareContextInput;
    try {
      captured = {
        ...input,
        binding: freezeData(contextWireData(input.binding, 'run binding')),
        thinkingLevel: input.thinkingLevel ?? 'off',
        model: freezeData(contextWireData(input.model, 'model route')),
        transcript: captureTranscript(input.transcript, this.getBoundaryIndex()),
        tools: (input.tools ?? []).map(captureTool),
        ...(input.authorizedTools
          ? { authorizedTools: input.authorizedTools.map(captureTool) }
          : {}),
        ...(input.contributions
          ? {
              contributions: inlineContextSources(input.contributions).flatMap((source) =>
                source.contributions.map((contribution) => ({
                  ...contribution,
                  source: contextWireData(source.source, 'context source'),
                  providerId: source.providerId,
                  providerOrder: source.order,
                })),
              ),
            }
          : {}),
        ...(input.providerIds ? { providerIds: [...input.providerIds] } : {}),
        ...(input.providerVersions ? { providerVersions: { ...input.providerVersions } } : {}),
        ...(input.restore ? { restore: contextWireData(input.restore, 'prepared snapshot') } : {}),
        ...(input.restoreProjection
          ? { restoreProjection: contextWireData(input.restoreProjection, 'projection snapshot') }
          : {}),
        ...(input.compact ? { compact: { ...input.compact } } : {}),
        ...(input.policy ? { policy: contextWireData(input.policy, 'projection policy') } : {}),
      };
    } catch (error) {
      return Promise.reject(error);
    }
    const generation = this.generation;
    const operation = this.queue.then(() => this.prepareOnce(captured, generation));
    this.queue = operation.catch(() => undefined);
    return input.signal ? cancellable(operation, input.signal) : operation;
  }
  restore(
    snapshot: ContextServiceSnapshot,
    input: Omit<PrepareContextInput, 'restore'>,
  ): Promise<PreparedContext> {
    return this.prepare({ ...input, restore: snapshot });
  }

  /** A new attempt reuses only the same Session's verified summary/cutoff, then prepares a fresh request. */
  adoptProjection(
    snapshot: ContextServiceSnapshot,
    input: Omit<PrepareContextInput, 'restore' | 'restoreProjection'>,
  ): Promise<PreparedContext> {
    return this.prepare({ ...input, restoreProjection: snapshot });
  }

  private async prepareOnce(
    input: PrepareContextInput,
    generation: number,
  ): Promise<PreparedContext> {
    const controller = new AbortController();
    this.active = controller;
    const onAbort = () => controller.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    const signal = controller.signal;
    const assertCurrent = () => {
      abort(signal);
      if (generation !== this.generation)
        throw new ContextPreparationError(
          'CONTEXT_PREPARATION_STALE',
          'Context changed while it was being prepared.',
        );
    };
    try {
      assertCurrent();
      const boundHash = bindingHash(input.binding),
        selectedModelHash = modelHash(input.model);
      if (
        !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(
          input.thinkingLevel ?? 'off',
        )
      )
        throw new ContextPreparationError(
          'CONTEXT_THINKING_LEVEL_INVALID',
          'The requested thinking level is invalid.',
        );
      const providerIds = input.providerIds ?? this.registry.list().map((provider) => provider.id);
      const read = await this.registry.readAsync(
        providerIds,
        input.providerVersions ?? this.registry.versions(),
        {
          binding: input.binding,
          model: freezeData(toContextModelDescriptor(input.model)),
          signal,
        },
        { signal },
      );
      assertCurrent();
      const registered: ContextAssemblySource[] = read.sections.map((section) => ({
        providerId: section.id,
        source: section.source,
        adapterVersion: section.version,
        revision: section.revision,
        order: this.registry.list().find((provider) => provider.id === section.id)?.order ?? 0,
        contributions: section.contributions,
      }));
      const assembly = assembleContext({
        systemPrompt: input.systemPrompt,
        tools: input.tools ?? [],
        authorizedTools: input.authorizedTools,
        sources: [...registered, ...inlineContextSources(input.contributions ?? [])],
      });
      this.requestImages = undefined;
      if (this.options.imageStore && input.model.input.includes('image')) {
        this.requestImages = await prepareRequestImages(
          (function* () {
            for (const group of [assembly.messages, input.transcript])
              for (const message of group) yield* convertToLlm([message]);
          })(),
          this.options.imageStore,
          50,
          20 * 1024 * 1024,
          (input.restore ?? input.restoreProjection ?? this.prepared?.snapshot)?.imageProjection
            ?.omitted,
        );
        assertCurrent();
      }
      const ownerHash = contextHash({
        workspaceId: input.binding.workspaceId,
        agentId: input.binding.agentId,
        sessionId: input.binding.sessionId,
      });
      const epoch = contextHash({
        owner: ownerHash,
        route: this.route(input.model, input.maxOutputTokens, input.thinkingLevel),
        model: selectedModelHash,
        settings: this.settingsHash(input),
        sourceVersions: assembly.sourceVersionHash,
      });
      if (input.restore && input.restoreProjection)
        throw new ContextPreparationError(
          'CONTEXT_RESTORE_AMBIGUOUS',
          'Choose exact restore or projection adoption.',
        );
      const restoring = input.restore ?? input.restoreProjection;
      if (restoring)
        this.validateSnapshot(
          restoring,
          input,
          assembly,
          boundHash,
          selectedModelHash,
          Boolean(input.restoreProjection),
        );
      if (restoring) {
        if (restoring.projection) {
          const boundary = restoring.projection.startIndex;
          const projection =
            Number.isInteger(boundary) && boundary >= 0 && boundary <= input.transcript.length
              ? readProjection(restoring.projection, input.transcript, boundary)
              : undefined;
          if (!this.manager || !projection)
            throw new ContextPreparationError(
              'CONTEXT_RESTORE_PROJECTION_MISMATCH',
              'The saved projection does not match its raw transcript.',
            );
          this.manager.startAt(boundary);
          if (!this.manager.restore(projection, input.transcript))
            throw new ContextPreparationError(
              'CONTEXT_RESTORE_PROJECTION_MISMATCH',
              'The saved projection could not be restored.',
            );
        } else this.manager?.reset();
        this.pressure.reset();
      } else if (this.epoch !== undefined && this.epoch !== epoch) {
        if (this.manager) {
          // A model/source switch invalidates summaries, not the user's explicit archive cutoff.
          if (this.ownerHash === ownerHash)
            this.manager.startAt(this.manager.snapshot(input.transcript).startIndex);
          else this.manager.reset();
        }
        this.pressure.reset();
      }
      this.epoch = epoch;
      this.ownerHash = ownerHash;
      this.current = { input, assembly };
      if (input.compact || input.forceCompact)
        this.manager?.compactNow(input.compact ?? { reason: 'manual' });
      const route: CompactionRouteSnapshot = {
        providerId: input.model.provider,
        modelId: input.model.id,
        api: input.model.api,
        contextWindow: input.model.contextWindow,
        maxOutputTokens: contextOutputBudget(
          input.model.contextWindow,
          input.maxOutputTokens ?? input.model.maxTokens,
          input.model.maxTokens,
        ),
        thinkingLevel: input.thinkingLevel ?? 'off',
      };
      const requestTokenizer = await cancellable(
        Promise.resolve(this.options.resolveRequestTokenizer?.(input.model, signal, route)),
        signal,
      );
      if (
        requestTokenizer &&
        (!requestTokenizer.id?.trim() ||
          requestTokenizer.providerId !== input.model.provider ||
          requestTokenizer.modelId !== input.model.id)
      )
        throw new ContextPreparationError(
          'CONTEXT_TOKENIZER_IDENTITY_MISMATCH',
          'The complete-request tokenizer belongs to a different model.',
        );
      assertCurrent();
      const counts = new Map<string, number>();
      const countRequest = requestTokenizer
        ? async (context: Context) => {
            const fingerprint = contextHash(context),
              cached = counts.get(fingerprint);
            if (cached !== undefined) return cached;
            const count = validCount(
              await cancellable(
                Promise.resolve(requestTokenizer.countRequest(structuredClone(context), signal)),
                signal,
              ),
              requestTokenizer.id,
            );
            assertCurrent();
            counts.set(fingerprint, count);
            return count;
          }
        : undefined;
      const project = async () =>
        this.manager
          ? cancellable(
              this.manager.transform(
                input.transcript,
                signal,
                route,
                countRequest
                  ? async (messages) => countRequest(this.getProjectionContext(messages)!)
                  : undefined,
                // The request image projection already bounds historical pixels and preserves recovery.
                this.requestImages !== undefined,
              ),
              signal,
            )
          : this.options.project
            ? cancellable(Promise.resolve(this.options.project(input.transcript, signal)), signal)
            : [...input.transcript];
      let projected = await project();
      assertCurrent();
      const compose = (): Context => this.getProjectionContext(projected)!;
      let context = compose();
      assertContextToolPairs(context.messages);
      // The same projection is measured for the budget and recorded for the next usage anchor.
      const pressureRoute = this.route(input.model, input.maxOutputTokens, input.thinkingLevel);
      let pressure = this.pressure.fingerprintOf(context, pressureRoute);
      let budget = await this.count(
        context,
        input.model,
        input.maxOutputTokens,
        signal,
        requestTokenizer,
        countRequest,
        pressure,
      );
      assertCurrent();
      if (!budget.admitted && this.manager && !input.forceCompact) {
        this.manager.compactNow({ reason: 'overflow' });
        projected = await project();
        assertCurrent();
        context = compose();
        assertContextToolPairs(context.messages);
        pressure = this.pressure.fingerprintOf(context, pressureRoute);
        budget = await this.count(
          context,
          input.model,
          input.maxOutputTokens,
          signal,
          requestTokenizer,
          countRequest,
          pressure,
        );
        assertCurrent();
      }
      if (!budget.admitted)
        throw new ContextPreparationError(
          'CONTEXT_TOO_LARGE',
          'The prepared request and output allowance exceed the model window.',
        );
      const rawHash = transcriptHash(input.transcript),
        requestHash = contextHash(context);
      const payload: Omit<ContextServiceSnapshot, 'integrityHash'> = contextWireData(
        {
          schema: 'miao.context.prepared/1',
          ...(this.requestImages
            ? {
                imageProjection: {
                  retained: [...this.requestImages]
                    .filter(([, value]) => typeof value !== 'string')
                    .map(([id]) => id),
                  omitted: [...this.requestImages]
                    .filter(([, value]) => typeof value === 'string')
                    .map(([id]) => id),
                },
              }
            : {}),
          bindingHash: boundHash,
          ownerHash,
          modelHash: selectedModelHash,
          sourceHash: assembly.sourceHash,
          systemHash: assembly.systemHash,
          toolSchemaHash: assembly.toolSchemaHash,
          settingsHash: this.settingsHash(input),
          transcriptCount: input.transcript.length,
          transcriptHash: rawHash,
          contextHash: requestHash,
          manifest: assembly.manifest,
          sources: assembly.sources,
          budget,
          ...(this.manager
            ? { compactionTriggerTokens: this.manager.getCompactionTriggerTokens() }
            : {}),
          ...(input.binding.taskId !== undefined ? { taskId: input.binding.taskId } : {}),
          ...(input.binding.executionId !== undefined
            ? { executionId: input.binding.executionId }
            : {}),
          preparedAt: input.restore?.preparedAt ?? Date.now(),
          model: {
            providerId: input.model.provider,
            modelId: input.model.id,
            ...(input.model.api ? { api: input.model.api } : {}),
          },
          ...((input.policy ?? this.options.policy)
            ? { policy: structuredClone(input.policy ?? this.options.policy!) }
            : {}),
          ...(this.manager ? { projection: this.manager.snapshot(input.transcript) } : {}),
        },
        'prepared snapshot',
      );
      const snapshot = { ...payload, integrityHash: contextHash(payload) };
      const prepared: PreparedContext = {
        binding: input.binding,
        model: input.model,
        context,
        tools: assembly.tools,
        manifest: assembly.manifest,
        sources: assembly.sources,
        budget,
        maxOutputTokens: budget.outputTokens,
        thinkingLevel: input.thinkingLevel ?? 'off',
        fingerprints: {
          model: selectedModelHash,
          sources: assembly.sourceHash,
          system: assembly.systemHash,
          tools: assembly.toolSchemaHash,
          transcript: rawHash,
          context: requestHash,
        },
        snapshot,
      };
      this.pressure.beginWith(pressure);
      freezeData(prepared.context);
      freezeData(prepared.binding);
      freezeData(prepared.model);
      freezeData(prepared.manifest);
      freezeData(prepared.sources);
      freezeData(prepared.budget);
      freezeData(prepared.snapshot);
      this.lastAssembly = assembly;
      this.lastRoute = this.route(input.model, input.maxOutputTokens, input.thinkingLevel);
      this.lastImageSupport = input.model.input.includes('image');
      freezeData(prepared.tools);
      freezeData(prepared);
      this.prepared = prepared;
      return prepared;
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (this.active === controller) {
        this.active = undefined;
        this.current = undefined;
      }
    }
  }

  private validateSnapshot(
    snapshot: ContextServiceSnapshot,
    input: PrepareContextInput,
    assembly: ReturnType<typeof assembleContext>,
    boundHash: string,
    selectedModelHash: string,
    projectionOnly = false,
  ): void {
    if (
      (this.options.manager || this.options.project || this.options.managerOptions?.summarize) &&
      !(input.policy ?? this.options.policy)
    )
      throw new ContextPreparationError(
        'CONTEXT_POLICY_IDENTITY_REQUIRED',
        'Restoring an injected context policy requires its explicit identity and version.',
      );
    if (!snapshotIntegrity(snapshot))
      throw new ContextPreparationError(
        'CONTEXT_RESTORE_INTEGRITY_MISMATCH',
        'The prepared-context snapshot is corrupt or unsupported.',
      );
    const ownerHash = contextHash({
      workspaceId: input.binding.workspaceId,
      agentId: input.binding.agentId,
      sessionId: input.binding.sessionId,
    });
    if (
      (projectionOnly ? snapshot.ownerHash !== ownerHash : snapshot.bindingHash !== boundHash) ||
      snapshot.modelHash !== selectedModelHash ||
      snapshot.settingsHash !== this.settingsHash(input) ||
      (!projectionOnly &&
        (snapshot.sourceHash !== assembly.sourceHash ||
          snapshot.systemHash !== assembly.systemHash ||
          snapshot.toolSchemaHash !== assembly.toolSchemaHash ||
          contextHash(snapshot.manifest) !== contextHash(assembly.manifest) ||
          contextHash(snapshot.sources) !== contextHash(assembly.sources)))
    )
      throw new ContextPreparationError(
        'CONTEXT_RESTORE_IDENTITY_MISMATCH',
        'The snapshot binding, model or adopted context sources changed.',
      );
    if (
      !Number.isInteger(snapshot.transcriptCount) ||
      snapshot.transcriptCount < 0 ||
      snapshot.transcriptCount > input.transcript.length ||
      snapshot.transcriptHash !== transcriptHash(input.transcript, snapshot.transcriptCount)
    )
      throw new ContextPreparationError(
        'CONTEXT_RESTORE_TRANSCRIPT_MISMATCH',
        'The authoritative transcript prefix changed.',
      );
  }

  private settingsHash(input: PrepareContextInput): string {
    const {
      summarize: _summarize,
      now: _now,
      ...managerPolicy
    } = this.options.managerOptions ?? {};
    const policy = input.policy ?? this.options.policy;
    if (
      policy &&
      (!policy.id?.trim() ||
        !(typeof policy.version === 'string'
          ? !!policy.version.trim()
          : typeof policy.version === 'number' && Number.isFinite(policy.version)))
    )
      throw new ContextPreparationError(
        'CONTEXT_POLICY_IDENTITY_INVALID',
        'Projection policy identity and version must be valid.',
      );
    return contextHash(
      contextWireData(
        {
          output: contextOutputBudget(
            input.model.contextWindow,
            input.maxOutputTokens ?? input.model.maxTokens,
            input.model.maxTokens,
          ),
          thinkingLevel: input.thinkingLevel ?? 'off',
          managerPolicy,
          compactionPolicy: this.options.compactionPolicy,
          policyDeclared: Boolean(policy),
          policy: policy ?? {
            id: this.options.manager
              ? 'miao.context.injected-manager'
              : this.options.project
                ? 'miao.context.legacy-project'
                : this.options.managerOptions?.summarize
                  ? 'miao.context.custom-summary'
                  : 'miao.context-manager',
            version: 1,
          },
        },
        'context policy',
      ),
    );
  }

  private async count(
    context: Context,
    model: Model,
    configuredOutput: number | undefined,
    signal: AbortSignal,
    requestTokenizer?: RequestTokenCounter,
    countRequest?: (context: Context) => Promise<number>,
    pressure?: RequestFingerprint,
  ): Promise<ContextRequestBudget> {
    abort(signal);
    const measured = this.measure(context, model, configuredOutput, undefined, pressure);
    const textTokenizer = await cancellable(
      Promise.resolve(this.options.resolveTextTokenizer?.(model, signal)),
      signal,
    );
    const textCount = textTokenizer
      ? await this.countText(textTokenizer, context, model, signal)
      : undefined;
    let requestCount: number | undefined;
    if (requestTokenizer) {
      if (
        !requestTokenizer.id?.trim() ||
        requestTokenizer.providerId !== model.provider ||
        requestTokenizer.modelId !== model.id
      )
        throw new ContextPreparationError(
          'CONTEXT_TOKENIZER_IDENTITY_MISMATCH',
          'The complete-request tokenizer belongs to a different model.',
        );
      requestCount = countRequest
        ? await countRequest(context)
        : validCount(
            await cancellable(
              Promise.resolve(requestTokenizer.countRequest(structuredClone(context), signal)),
              signal,
            ),
            requestTokenizer.id,
          );
    }
    const admission = requestAdmission({
      contextWindow: model.contextWindow,
      configuredOutput: configuredOutput ?? model.maxTokens,
      modelMaxOutput: model.maxTokens,
      estimatedTokens: measured.estimatedTokens,
      measuredPressure: measured.pressureTokens,
      exactRequestTokens: requestCount,
    });
    return {
      ...admission,
      estimatedTokens: measured.estimatedTokens,
      basis: requestCount !== undefined ? 'request-tokenizer' : measured.basis,
      ...(textTokenizer && textCount !== undefined
        ? { textTokenizer: { id: textTokenizer.id, tokens: textCount, exactFor: 'text' as const } }
        : {}),
      ...(requestTokenizer && requestCount !== undefined
        ? {
            requestTokenizer: {
              id: requestTokenizer.id,
              tokens: requestCount,
              exact: true as const,
            },
          }
        : {}),
    };
  }
  private async countText(
    tokenizer: TextTokenCounter | AsyncTextTokenCounter,
    context: Context,
    model: Model,
    signal: AbortSignal,
  ): Promise<number> {
    if (
      !tokenizer.id?.trim() ||
      (tokenizer.providerId !== undefined && tokenizer.providerId !== model.provider) ||
      (tokenizer.modelId !== undefined && tokenizer.modelId !== model.id)
    )
      throw new ContextPreparationError(
        'CONTEXT_TOKENIZER_IDENTITY_MISMATCH',
        'The text tokenizer belongs to a different model.',
      );
    const text = textContent(context);
    return validCount(
      await cancellable(
        Promise.resolve(
          'countText' in tokenizer ? tokenizer.countText(text, signal) : tokenizer.count(text),
        ),
        signal,
      ),
      tokenizer.id,
    );
  }
  recordUsage(prepared: PreparedContext, response: AssistantMessage, usage?: ModelUsage): boolean {
    if (
      this.prepared !== prepared ||
      this.usageRecordedFor === prepared ||
      response.provider !== prepared.model.provider ||
      response.model !== prepared.model.id ||
      response.api !== prepared.model.api
    )
      return false;
    const reported = usage ?? {
      tokens: {
        input: response.usage.input,
        output: response.usage.output,
        cacheRead: response.usage.cacheRead,
        cacheWrite: response.usage.cacheWrite,
        reasoning: response.usage.reasoning ?? 0,
        total: response.usage.totalTokens,
      },
      cost: response.usage.cost,
    };
    this.usageRecordedFor = prepared;
    const usable =
      ['stop', 'length', 'toolUse'].includes(response.stopReason) &&
      [
        reported.tokens.input,
        reported.tokens.output,
        reported.tokens.cacheRead,
        reported.tokens.cacheWrite,
      ].every((value) => Number.isSafeInteger(value) && value >= 0) &&
      reported.tokens.input + reported.tokens.cacheRead + reported.tokens.cacheWrite > 0;
    if (!usable) {
      this.pressure.reset();
      return false;
    }
    this.pressure.complete(reported, response);
    return true;
  }
  observeUsage(usage: ModelUsage, response: AssistantMessage): boolean {
    return this.prepared ? this.recordUsage(this.prepared, response, usage) : false;
  }
  async projectToolResult(
    input: ContextToolResultInput,
  ): Promise<AgentToolResult<unknown> | undefined> {
    const boundHash = bindingHash(input.binding);
    abort(input.signal);
    const generation = this.generation;
    if (this.prepared && bindingHash(this.prepared.binding) !== boundHash)
      throw new ContextPreparationError(
        'CONTEXT_TOOL_RESULT_BINDING_MISMATCH',
        'A tool result belongs to a different prepared execution.',
      );
    if (!this.options.resultPolicy) return undefined;
    const controller = new AbortController();
    const onAbort = () => controller.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    this.resultProjections.add(controller);
    try {
      abort(controller.signal);
      const result = await cancellable(
        this.options.resultPolicy({ ...input, signal: controller.signal }),
        controller.signal,
      );
      abort(controller.signal);
      if (generation !== this.generation)
        throw new ContextPreparationError(
          'CONTEXT_PREPARATION_STALE',
          'Context changed while a tool result was being projected.',
        );
      return result;
    } finally {
      this.resultProjections.delete(controller);
      input.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** Clone/validate the envelope without JSON-copying immutable image strings on every count. */
function sealImageContext(context: Context, label: string): Context {
  const pixels: string[] = [];
  const withoutPixels: Context = {
    ...context,
    messages: context.messages.map((message) =>
      message.role === 'assistant' || typeof message.content === 'string'
        ? message
        : {
            ...message,
            content: message.content.map((part) => {
              if (part.type !== 'image') return part;
              if (typeof part.data !== 'string') throw new Error('CONTEXT_IMAGE_INVALID');
              pixels.push(part.data);
              return { ...part, data: '' };
            }),
          },
    ),
  };
  const sealed = contextWireData(withoutPixels, label);
  let index = 0;
  for (const message of sealed.messages) {
    if (message.role === 'assistant' || typeof message.content === 'string') continue;
    for (const part of message.content) if (part.type === 'image') part.data = pixels[index++]!;
  }
  return sealed;
}
