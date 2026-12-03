import {
  validateToolArguments,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type ImageContent,
  type ToolCall,
  type ToolResultMessage,
  type UserMessage,
} from '../model/native/index';
import { classifyAgentError, type MiaoAgentError } from '../foundation/contracts/agent/errors';
import { convertToLlm } from './messages';
import {
  bindPreparedAgentRequest,
  captureToolAuthorizations,
  toolAuthorizationMatches,
  type ToolAuthorization,
} from './prepared-request';
import type {
  AgentContext,
  AgentEvent,
  AgentMessage,
  AgentOptions,
  AgentState,
  AgentTool,
  AgentToolResult,
  BeforeToolCallResult,
  InvokeTool,
  QueueMode,
  ShouldStopAfterTurnContext,
} from './protocol';

interface PreparedCall {
  call: ToolCall;
  tool?: AgentTool;
  args: unknown;
  result?: AgentToolResult;
  isError: boolean;
  terminate: boolean;
  retainedResult?: AgentToolResult;
  dispatched: boolean;
}
interface ToolOutcome {
  message: ToolResultMessage;
  terminate: boolean;
}

/** Miao owns transcript state, scheduling and tool lifecycle. Provider streaming is injected. */
export class Agent {
  readonly state: AgentState;
  private readonly listeners = new Set<
    (event: AgentEvent, signal: AbortSignal) => void | Promise<void>
  >();
  private readonly steering: AgentMessage[] = [];
  private readonly followUps: AgentMessage[] = [];
  private active: AbortController | null = null;
  private idle: Promise<void> = Promise.resolve();
  private readonly maxParallelToolCalls: number;
  private listenerErrors: unknown[] = [];
  private requestTools?: AgentTool[];
  private requestToolAuthorizations?: ReadonlyMap<string, ToolAuthorization>;
  private requestSystemPrompt?: string;

  constructor(private readonly options: AgentOptions) {
    this.state = {
      systemPrompt: options.initialState.systemPrompt ?? '',
      model: options.initialState.model,
      tools: [...(options.initialState.tools ?? [])],
      messages: [...(options.initialState.messages ?? [])],
      thinkingLevel: options.initialState.thinkingLevel ?? 'off',
      isStreaming: false,
      pendingToolCalls: new Set(),
    };
    const limit = options.maxParallelToolCalls ?? 4;
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error('maxParallelToolCalls must be a positive integer');
    this.maxParallelToolCalls = limit;
  }

  subscribe(
    listener: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  prompt(
    prompt: string | AgentMessage | readonly AgentMessage[],
    images: readonly ImageContent[] = [],
  ): Promise<void> {
    const messages =
      typeof prompt === 'string'
        ? [this.userMessage(prompt, images)]
        : Array.isArray(prompt)
          ? [...prompt]
          : [prompt as AgentMessage];
    return this.start(messages);
  }

  continue(): Promise<void> {
    return this.start([]);
  }
  steer(message: AgentMessage): void {
    this.steering.push(message);
  }
  followUp(message: AgentMessage): void {
    this.followUps.push(message);
  }
  takePendingSteer(matches: (message: AgentMessage) => boolean): boolean {
    const index = this.steering.findIndex(matches);
    if (index < 0) return false;
    this.steering.splice(index, 1);
    return true;
  }
  clearSteeringQueue(): void {
    this.steering.length = 0;
  }
  clearFollowUpQueue(): void {
    this.followUps.length = 0;
  }
  clearAllQueues(): void {
    this.clearSteeringQueue();
    this.clearFollowUpQueue();
  }
  hasQueuedMessages(): boolean {
    return this.steering.length > 0 || this.followUps.length > 0;
  }
  waitForIdle(): Promise<void> {
    return this.idle;
  }
  abort(): void {
    this.active?.abort();
  }
  isRunning(): boolean {
    return this.active !== null;
  }
  reset(): void {
    if (this.active) throw new Error('AGENT_ALREADY_RUNNING');
    this.state.messages = [];
    this.state.errorMessage = undefined;
    this.state.streamingMessage = undefined;
    this.state.pendingToolCalls.clear();
    this.clearAllQueues();
  }
  dispose(): void {
    this.abort();
    this.clearAllQueues();
    this.listeners.clear();
  }

  private start(initial: readonly AgentMessage[]): Promise<void> {
    if (this.active) return Promise.reject(new Error('AGENT_ALREADY_RUNNING'));
    const controller = new AbortController();
    this.active = controller;
    this.state.isStreaming = true;
    this.state.errorMessage = undefined;
    this.listenerErrors = [];
    // Defer the first event so waitForIdle is already bound when subscribers run.
    const done = Promise.resolve().then(() => this.run(initial, controller));
    this.idle = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  private userMessage(text: string, images: readonly ImageContent[]): UserMessage {
    return {
      role: 'user',
      content: images.length ? [{ type: 'text', text }, ...images] : text,
      timestamp: Date.now(),
    };
  }

  private context(): AgentContext {
    return {
      systemPrompt: this.requestSystemPrompt ?? this.state.systemPrompt,
      messages: this.state.messages,
      tools: this.requestTools ?? this.state.tools,
    };
  }

  private async emit(event: AgentEvent, signal: AbortSignal): Promise<void> {
    for (const listener of [...this.listeners]) {
      try {
        await listener(event, signal);
      } catch (error) {
        // Persistence and observer failures stop new work, but must never discard
        // already-started tool results or prevent the remaining listeners settling.
        this.listenerErrors.push(error);
        this.state.errorMessage ??= error instanceof Error ? error.message : String(error);
        this.active?.abort(error);
      }
    }
  }

  private async addMessage(
    message: AgentMessage,
    signal: AbortSignal,
    added: AgentMessage[],
  ): Promise<void> {
    this.state.messages.push(message);
    added.push(message);
    await this.emit({ type: 'message_start', message }, signal);
    await this.emit({ type: 'message_end', message }, signal);
  }

  private drain(queue: AgentMessage[], mode: QueueMode = 'all'): AgentMessage[] {
    return queue.splice(0, mode === 'one-at-a-time' ? Math.min(1, queue.length) : queue.length);
  }

  private async prepareNext(turn: ShouldStopAfterTurnContext, signal: AbortSignal): Promise<void> {
    const update = this.options.prepareNextTurnWithContext
      ? await this.options.prepareNextTurnWithContext(
          { ...turn, context: this.context(), newMessages: [...turn.newMessages] },
          signal,
        )
      : await this.options.prepareNextTurn?.(signal);
    if (update?.context) {
      this.state.systemPrompt = update.context.systemPrompt;
      this.state.tools = [...(update.context.tools ?? [])];
      if (!this.options.prepareRequest) this.state.messages = update.context.messages;
    }
    if (update?.model) this.state.model = update.model;
    if (update?.thinkingLevel !== undefined) this.state.thinkingLevel = update.thinkingLevel;
  }

  private async run(initial: readonly AgentMessage[], controller: AbortController): Promise<void> {
    const signal = controller.signal;
    const added: AgentMessage[] = [];
    let failure: MiaoAgentError | undefined;
    let contextRecoveryAttempts = 0;
    try {
      await this.emit({ type: 'agent_start' }, signal);
      for (const message of initial) await this.addMessage(message, signal, added);
      const initialQueued = this.drain(this.steering, this.options.steeringMode);
      if (!initial.length && !initialQueued.length)
        initialQueued.push(...this.drain(this.followUps, this.options.followUpMode));
      for (const message of initialQueued) await this.addMessage(message, signal, added);
      while (!signal.aborted) {
        await this.emit({ type: 'turn_start' }, signal);
        signal.throwIfAborted();
        let context: Context;
        let maxOutputTokens: number | undefined;
        const requestModel = this.options.prepareRequest
          ? structuredClone(this.state.model)
          : this.state.model;
        const requestThinkingLevel = this.state.thinkingLevel;
        if (this.options.prepareRequest) {
          const authorized = captureToolAuthorizations(this.state.tools);
          const prepared = bindPreparedAgentRequest(
            await this.options.prepareRequest(
              {
                model: requestModel,
                thinkingLevel: requestThinkingLevel,
                systemPrompt: this.state.systemPrompt,
                messages: structuredClone(this.state.messages),
                tools: [...this.state.tools],
              },
              signal,
            ),
            authorized,
          );
          signal.throwIfAborted();
          context = prepared.context;
          this.requestTools = prepared.tools;
          this.requestToolAuthorizations = authorized;
          this.requestSystemPrompt = context.systemPrompt ?? '';
          maxOutputTokens = prepared.maxOutputTokens;
          if (
            maxOutputTokens !== undefined &&
            Number.isFinite(requestModel.maxTokens) &&
            requestModel.maxTokens > 0
          )
            maxOutputTokens = Math.min(
              maxOutputTokens,
              Math.max(1, Math.floor(requestModel.maxTokens)),
            );
        } else {
          const transformed = this.options.transformContext
            ? await this.options.transformContext([...this.state.messages], signal)
            : [...this.state.messages];
          context = {
            systemPrompt: this.state.systemPrompt,
            messages: await (this.options.convertToLlm ?? convertToLlm)(transformed),
            tools: this.state.tools,
          };
        }
        signal.throwIfAborted();
        await this.options.onRequestStart?.(requestModel, context);
        const apiKey = await this.options.getApiKey?.(requestModel.provider);
        signal.throwIfAborted();
        const stream = await this.options.streamFn(requestModel, context, {
          signal,
          apiKey,
          sessionId: this.options.sessionId,
          ...(maxOutputTokens !== undefined ? { maxTokens: maxOutputTokens } : {}),
          reasoning: requestThinkingLevel,
        });
        const assistant = await this.readStream(stream, signal);
        this.state.messages.push(assistant);
        added.push(assistant);
        await this.emit({ type: 'message_end', message: assistant }, signal);
        const calls = assistant.content.filter(
          (part): part is ToolCall => part.type === 'toolCall',
        );
        const failed = assistant.stopReason === 'error' || assistant.stopReason === 'aborted';
        const outcomes = failed
          ? []
          : await this.executeToolCalls(
              assistant,
              calls,
              signal,
              (outcome) => this.addMessage(outcome.message, signal, added),
              assistant.stopReason === 'length'
                ? new Error(
                    'TOOL_CALL_TRUNCATED: The response hit the output token limit. Re-issue the tool call with complete arguments.',
                  )
                : undefined,
            );
        const toolResults = outcomes.map((outcome) => outcome.message);
        await this.emit({ type: 'turn_end', message: assistant, toolResults }, signal);
        const turn: ShouldStopAfterTurnContext = {
          message: assistant,
          toolResults,
          context: this.context(),
          newMessages: [...added],
          model: requestModel,
          thinkingLevel: requestThinkingLevel,
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        };
        if (failed) {
          const retry =
            contextRecoveryAttempts < 1 && (await this.options.retryAfterError?.(turn, signal));
          if (retry && !signal.aborted) {
            contextRecoveryAttempts++;
            this.state.errorMessage = undefined;
            const queued = this.drain(this.steering, this.options.steeringMode);
            if (!queued.length)
              queued.push(...this.drain(this.followUps, this.options.followUpMode));
            for (const message of queued) await this.addMessage(message, signal, added);
            await this.prepareNext({ ...turn, newMessages: [...added] }, signal);
            continue;
          }
          this.state.errorMessage = assistant.errorMessage;
          break;
        }
        if (signal.aborted || (await this.options.shouldStopAfterTurn?.(turn, signal))) break;
        if (assistant.stopReason === 'length' && calls.length === 0) {
          const retry =
            contextRecoveryAttempts < 1 && (await this.options.retryAfterLength?.(turn, signal));
          if (retry && !signal.aborted) {
            contextRecoveryAttempts++;
            const queued = this.drain(this.steering, this.options.steeringMode);
            if (!queued.length)
              queued.push(...this.drain(this.followUps, this.options.followUpMode));
            for (const message of queued) await this.addMessage(message, signal, added);
            await this.prepareNext({ ...turn, newMessages: [...added] }, signal);
            continue;
          }
        }
        const continueTools = calls.length > 0 && !outcomes.every((outcome) => outcome.terminate);
        const queued = this.drain(this.steering, this.options.steeringMode);
        if (!continueTools && !queued.length)
          queued.push(...this.drain(this.followUps, this.options.followUpMode));
        if (!continueTools && !queued.length) break;
        for (const message of queued) await this.addMessage(message, signal, added);
        await this.prepareNext({ ...turn, newMessages: [...added] }, signal);
      }
    } catch (error) {
      if (!signal.aborted) {
        failure = classifyAgentError(error);
        this.state.errorMessage = failure.message;
        throw error;
      }
    } finally {
      this.state.isStreaming = false;
      this.state.pendingToolCalls.clear();
      this.state.streamingMessage = undefined;
      this.requestTools = undefined;
      this.requestToolAuthorizations = undefined;
      this.requestSystemPrompt = undefined;
      try {
        await this.emit({ type: 'agent_end', messages: added, error: failure }, signal);
      } finally {
        this.active = null;
      }
    }
    if (this.listenerErrors.length) throw this.listenerErrors[0];
  }

  private async readStream(
    stream: AssistantMessageEventStream,
    signal: AbortSignal,
  ): Promise<AssistantMessage> {
    let started = false;
    for await (const event of stream) {
      if (event.type === 'start') {
        started = true;
        this.state.streamingMessage = event.partial;
        await this.emit({ type: 'message_start', message: event.partial }, signal);
      } else if ('partial' in event) {
        const message = event.partial;
        if (message) {
          this.state.streamingMessage = message;
          await this.emit(
            { type: 'message_update', message, assistantMessageEvent: event },
            signal,
          );
        }
      }
    }
    const message = await stream.result();
    if (!started) await this.emit({ type: 'message_start', message }, signal);
    this.state.streamingMessage = undefined;
    return message;
  }

  private failure(error: unknown): AgentToolResult {
    const message = error instanceof Error ? error.message : String(error);
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return {
      content: [{ type: 'text', text: message }],
      details: { error: message, ...(code ? { code } : {}) },
    };
  }

  private async prepareCall(
    assistant: AssistantMessage,
    call: ToolCall,
    signal: AbortSignal,
    preflightFailure?: Error,
  ): Promise<PreparedCall> {
    let tool = (this.requestTools ?? this.state.tools).find(
      (candidate) => candidate.name === call.name,
    );
    const authorization = this.requestToolAuthorizations?.get(call.name);
    if (tool && authorization) {
      const current = this.state.tools.find((candidate) => candidate.name === call.name);
      if (!current || !toolAuthorizationMatches(current, authorization)) tool = undefined;
    }
    const prepared: PreparedCall = {
      call,
      tool,
      args: call.arguments,
      isError: false,
      terminate: false,
      dispatched: false,
    };
    this.state.pendingToolCalls.add(call.id);
    await this.emit(
      {
        type: 'tool_execution_start',
        toolCallId: call.id,
        toolName: call.name,
        args: call.arguments,
      },
      signal,
    );
    try {
      signal.throwIfAborted();
      if (preflightFailure) throw preflightFailure;
      if (call.invalidArguments !== undefined)
        throw Object.assign(
          new Error(
            `TOOL_ARGUMENTS_INVALID: ${call.invalidArguments}. The tool was not executed; provide complete valid JSON arguments in a new tool call.`,
          ),
          { code: 'TOOL_ARGUMENTS_INVALID' },
        );
      if (!tool) throw new Error(`Unknown tool: ${call.name}`);
      const args = tool.prepareArguments ? tool.prepareArguments(call.arguments) : call.arguments;
      prepared.args = validateToolArguments(tool, {
        ...call,
        arguments: args as ToolCall['arguments'],
      });
      const decision: BeforeToolCallResult | undefined = await this.options.beforeToolCall?.(
        {
          assistantMessage: assistant,
          toolCall: call,
          args: prepared.args,
          context: this.context(),
        },
        signal,
      );
      if (decision?.block) {
        prepared.terminate = decision.terminate === true;
        throw Object.assign(new Error(decision.reason ?? 'Tool blocked by policy'), {
          code: 'TOOL_BLOCKED',
        });
      }
    } catch (error) {
      prepared.isError = true;
      prepared.result = this.failure(error);
    }
    return prepared;
  }

  private async executeToolCalls(
    assistant: AssistantMessage,
    calls: readonly ToolCall[],
    signal: AbortSignal,
    commitResult: (outcome: ToolOutcome) => Promise<void>,
    preflightFailure?: Error,
  ): Promise<ToolOutcome[]> {
    const outcomes: ToolOutcome[] = [];
    const inFlight = new Map<number, Promise<number>>();
    const completed = new Map<number, PreparedCall>();
    const resources = new Set<string>();
    let next = 0,
      committed = 0,
      exclusive = false;
    let waiting: { item: PreparedCall; resource?: string; sequential: boolean } | undefined;
    const commitReady = async () => {
      while (completed.has(committed)) {
        const item = completed.get(committed)!;
        const outcome = await this.finishCall(assistant, item, signal);
        completed.delete(committed++);
        outcomes.push(outcome);
        await commitResult(outcome);
      }
    };
    try {
      while (next < calls.length || inFlight.size) {
        while (next < calls.length && inFlight.size < this.maxParallelToolCalls && !exclusive) {
          const call = calls[next]!;
          const sequential =
            waiting?.sequential ??
            (this.options.toolExecution === 'sequential' ||
              (this.requestTools ?? this.state.tools).some(
                (tool) =>
                  tool.name === call.name &&
                  (tool.executionMode === 'sequential' || Boolean(tool.subtools)),
              ));
          if (sequential && inFlight.size) break;
          const item =
            waiting?.item ?? (await this.prepareCall(assistant, call, signal, preflightFailure));
          let resource = waiting?.resource;
          if (!waiting && !item.result) {
            try {
              resource = item.tool?.executionResource?.(item.args);
            } catch (error) {
              item.isError = true;
              item.result = this.failure(error);
            }
          }
          if (resource && resources.has(resource)) {
            waiting = { item, resource, sequential };
            break;
          }
          waiting = undefined;
          const index = next++;
          if (item.result) {
            completed.set(index, item);
            await commitReady();
            continue;
          }
          if (sequential) exclusive = true;
          if (resource) resources.add(resource);
          const work = this.executeCall(item, signal, assistant)
            .then(() => {
              completed.set(index, item);
              return index;
            })
            .finally(() => {
              if (resource) resources.delete(resource);
              if (sequential) exclusive = false;
            });
          inFlight.set(index, work);
          if (sequential) break;
        }
        if (inFlight.size) {
          const index = await Promise.race(inFlight.values());
          inFlight.delete(index);
        }
        await commitReady();
      }
    } finally {
      // Even an unexpected observer/hook failure cannot release the run while
      // an already-started tool still owns its side effect or resource barrier.
      await Promise.allSettled(inFlight.values());
    }
    return outcomes;
  }

  private async executeCall(
    item: PreparedCall,
    signal: AbortSignal,
    assistant?: AssistantMessage,
  ): Promise<void> {
    if (item.result) return;
    const { call } = item;
    let updates = Promise.resolve();
    let updateError: unknown;
    let acceptingUpdates = true;
    let child: ReturnType<InvokeTool> | undefined;
    let childCount = 0;
    let childStopped = false;
    const allowed = new Set(item.tool?.subtools);
    const invokeTool: InvokeTool | undefined =
      assistant && allowed.size
        ? async (name, args, additionalSignal) => {
            const childSignal = additionalSignal
              ? AbortSignal.any([signal, additionalSignal])
              : signal;
            childSignal.throwIfAborted();
            if (
              !acceptingUpdates ||
              child ||
              childStopped ||
              childCount >= 32 ||
              !allowed.has(name) ||
              name === call.name ||
              (this.requestTools ?? this.state.tools).find((tool) => tool.name === name)?.subtools
            )
              throw new Error('SUBTOOL_INVOCATION_REFUSED');
            const id = `sub_${call.id}_${++childCount}`;
            const pending = (async () => {
              const prepared = await this.prepareCall(
                assistant,
                { type: 'toolCall', id, name, arguments: args },
                childSignal,
              );
              await this.executeCall(prepared, childSignal);
              const outcome = await this.finishCall(assistant, prepared, childSignal);
              item.terminate ||= outcome.terminate;
              childStopped = outcome.message.isError || outcome.terminate;
              return {
                result: { ...outcome.message, details: outcome.message.details },
                isError: outcome.message.isError,
                terminate: outcome.terminate,
              };
            })();
            child = pending;
            try {
              return await pending;
            } catch (error) {
              childStopped = true;
              throw error;
            } finally {
              child = undefined;
            }
          }
        : undefined;
    try {
      signal.throwIfAborted();
      const authorization = this.requestToolAuthorizations?.get(call.name);
      if (authorization) {
        const current = this.state.tools.find((tool) => tool.name === call.name);
        if (
          !current ||
          !item.tool ||
          !toolAuthorizationMatches(current, authorization) ||
          !toolAuthorizationMatches(item.tool, authorization)
        )
          throw new Error('CONTEXT_PREPARATION_TOOL_REVOKED: ' + call.name);
      }
      item.dispatched = true;
      const result = await item.tool!.execute(
        call.id,
        item.args,
        signal,
        (partialResult) => {
          if (!acceptingUpdates) return;
          updates = updates
            .then(() =>
              this.emit(
                {
                  type: 'tool_execution_update',
                  toolCallId: call.id,
                  toolName: call.name,
                  args: item.args,
                  partialResult,
                },
                signal,
              ),
            )
            .catch((error) => {
              updateError = error;
            });
        },
        invokeTool,
      );
      item.result = result
        ? { ...result, content: result.content ?? [] }
        : this.failure(new Error('TOOL_RESULT_MISSING'));
      if (result) {
        const retained = this.options.toolResultAuthority?.retainResult(result, {
          toolCallId: call.id,
          toolName: call.name,
        });
        if (retained) item.result = item.retainedResult = retained;
      }
      if (!result) item.isError = true;
    } catch (error) {
      item.isError = true;
      const retained = this.options.toolResultAuthority?.retainFailure(error, {
        toolCallId: call.id,
        toolName: call.name,
      });
      item.result = retained ?? this.failure(error);
      if (retained) item.retainedResult = retained;
    } finally {
      acceptingUpdates = false;
      if (child) await Promise.allSettled([child]);
    }
    await updates;
    item.result ??= this.failure(new Error('TOOL_RESULT_MISSING'));
    if (updateError) {
      item.isError = true;
      item.result = {
        ...item.result,
        content: [...item.result.content, ...this.failure(updateError).content],
      };
    }
  }

  private async finishCall(
    assistant: AssistantMessage,
    item: PreparedCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const { call } = item;
    let result = item.result ?? this.failure(new Error('TOOL_RESULT_MISSING'));
    let isError = item.isError;
    let terminate = item.terminate;
    try {
      const override = await this.options.afterToolCall?.(
        {
          assistantMessage: assistant,
          toolCall: call,
          args: item.args,
          result,
          isError,
          dispatched: item.dispatched,
          context: this.context(),
          ...(item.retainedResult ? { retainedResult: item.retainedResult } : {}),
        },
        signal,
      );
      if (override) {
        if (override.content !== undefined) result = { ...result, content: override.content };
        if ('details' in override) result = { ...result, details: override.details };
        if (override.usage !== undefined) result = { ...result, usage: override.usage };
        if (override.isError !== undefined) isError = override.isError;
        if (override.terminate !== undefined) terminate = override.terminate;
      }
    } catch (error) {
      // A failed normalization hook cannot erase the executed tool's receipt or unknown effect.
      isError = true;
      result = { ...result, content: [...result.content, ...this.failure(error).content] };
    }
    if (item.retainedResult) {
      // Receipt provenance and complete failure evidence survive even an older
      // normalization hook. Presentation changes require the authority's own adapter.
      result = item.retainedResult;
      isError ||= item.isError;
    }
    terminate ||= result.terminate === true;
    this.state.pendingToolCalls.delete(call.id);
    await this.emit(
      { type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result, isError },
      signal,
    );
    return {
      message: {
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        ...result,
        content: result.content ?? [],
        isError,
        timestamp: Date.now(),
      },
      terminate,
    };
  }
}

export { Agent as MiaoAgentLoop };
export type {
  AgentTool as MiaoTool,
  AgentState as MiaoAgentState,
  AgentEvent as MiaoAgentEvent,
  AgentOptions as MiaoAgentLoopOptions,
} from './protocol';
