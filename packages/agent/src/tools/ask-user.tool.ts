import { createHash } from 'node:crypto';
import { Type } from '../model/native/index';
import type { AgentTool } from '../core';
import {
  ASK_MAX_OPTIONS,
  ASK_USER_TOOL,
  type MiaoPendingAsk,
} from '../foundation/contracts/agent/ask';
import {
  type HarnessBinding,
  type HarnessOwnerRequest,
} from '../foundation/contracts/agent/harness';
import { AgentRuntimeError } from '../errors/agent-errors';
import { allHarnessRecords, HarnessConflictError, type HarnessStore } from '../harness/store';

export interface ListedOwnerAsk extends MiaoPendingAsk {
  taskId?: string;
  executionId?: string;
  status?: HarnessOwnerRequest['status'];
  resumeState?: HarnessOwnerRequest['resumeState'];
}

export interface AskRegistryOptions {
  store?: HarnessStore;
  /** Host-owned write path; reads may still use the injected store. */
  ownerRequests?: {
    put(record: HarnessOwnerRequest, expectedRevision: number | null): void;
    transaction<T>(work: () => T): T;
  };
  now?: () => number;
  context?: (sessionId: string) => {
    binding: HarnessBinding;
    taskId: string;
    executionId: string;
  } | null;
  checkpoint?: (sessionId: string, toolCallId: string) => Promise<void>;
  onRecoveryAnswered?: (request: HarnessOwnerRequest) => Promise<void> | void;
  onRecoveryError?: (request: HarnessOwnerRequest, error: unknown) => void;
  onChanged?: (request: HarnessOwnerRequest) => void;
  /** Host task state is checked inside the same synchronous acceptance boundary. */
  canAnswer?: (request: HarnessOwnerRequest) => boolean;
  /** Domain constraints apply to live and recovered answers through the same acceptance boundary. */
  validateAnswer?: (request: MiaoPendingAsk | HarnessOwnerRequest, answer: string) => void;
}

interface LiveWaiter {
  ask: MiaoPendingAsk;
  answer: Promise<string>;
  resolve(answer: string): void;
  reject(error: Error): void;
  ready: Promise<void>;
  resolveReady(): void;
  rejectReady(error: Error): void;
  signal?: AbortSignal;
  onAbort: () => void;
}

function invalidQuestion(): AgentRuntimeError {
  return new AgentRuntimeError(
    'INVALID_COMMAND',
    'This question is no longer waiting for an answer.',
  );
}

function cancelled(request: HarnessOwnerRequest): HarnessOwnerRequest {
  return {
    ...request,
    revision: request.revision + 1,
    updatedAt: request.updatedAt,
    status: 'cancelled',
    answer: null,
    answeredAt: null,
    answerChannel: null,
    resumeState: request.resumeState === 'live' ? 'live' : 'recovery_needed',
  };
}

/**
 * Owner questions have durable request records, while their tool-call Promises
 * remain process-local. A recovered request can accept an answer, but its old
 * tool call is never recreated or replayed.
 */
export class AskRegistry {
  private readonly waiting = new Map<string, LiveWaiter>();
  private readonly recovered = new Map<string, HarnessOwnerRequest>();
  private readonly recoveryCallbacks = new Set<string>();
  private suspended = false;
  private readonly store?: HarnessStore;
  private readonly ownerRequests?: AskRegistryOptions['ownerRequests'];
  private readonly now: () => number;
  private readonly context?: AskRegistryOptions['context'];
  private readonly checkpoint?: AskRegistryOptions['checkpoint'];
  private readonly onRecoveryAnswered?: AskRegistryOptions['onRecoveryAnswered'];
  private readonly onRecoveryError?: AskRegistryOptions['onRecoveryError'];
  private readonly onChanged?: AskRegistryOptions['onChanged'];
  private readonly canAnswer?: AskRegistryOptions['canAnswer'];
  private readonly validateAnswer?: AskRegistryOptions['validateAnswer'];

  constructor(options: AskRegistryOptions = {}) {
    this.store = options.store;
    this.ownerRequests = options.ownerRequests;
    this.now = options.now ?? Date.now;
    this.context = options.context;
    this.checkpoint = options.checkpoint;
    this.onRecoveryAnswered = options.onRecoveryAnswered;
    this.onRecoveryError = options.onRecoveryError;
    this.onChanged = options.onChanged;
    this.canAnswer = options.canAnswer;
    this.validateAnswer = options.validateAnswer;

    if (this.store) {
      // Any pending `live` record belongs to the previous process. Keep the
      // owner-visible request, but explicitly mark that its old Promise is gone.
      for (const request of this.listRequests()) {
        if (request.status === 'pending' && request.checkpointReady) {
          const recoveredRequest: HarnessOwnerRequest =
            request.resumeState === 'recovery_needed'
              ? request
              : {
                  ...request,
                  revision: request.revision + 1,
                  updatedAt: this.now(),
                  resumeState: 'recovery_needed',
                };
          if (recoveredRequest !== request) {
            try {
              this.put(recoveredRequest, request.revision);
            } catch {
              /* another registry won recovery */
            }
          }
          const current = this.getRequest(request.id);
          if (current?.status === 'pending' && current.checkpointReady)
            this.recovered.set(current.id, current);
        } else if (request.status === 'pending' && !request.checkpointReady) {
          // A checkpoint that did not complete is not safe to answer.
          const expired = {
            ...request,
            revision: request.revision + 1,
            updatedAt: this.now(),
            status: 'expired' as const,
          };
          try {
            this.put(expired, request.revision);
          } catch {
            /* another registry resolved it */
          }
        } else if (
          request.status === 'answered' &&
          request.checkpointReady &&
          (request.resumeState === 'live' ||
            request.resumeState === 'resuming' ||
            request.resumeState === 'recovery_needed')
        ) {
          const recoveredRequest =
            request.resumeState !== 'recovery_needed'
              ? {
                  ...request,
                  revision: request.revision + 1,
                  updatedAt: this.now(),
                  resumeState: 'recovery_needed' as const,
                }
              : request;
          if (recoveredRequest !== request) {
            try {
              this.put(recoveredRequest, request.revision);
            } catch {
              /* another registry updated recovery state */
            }
          }
          const current = this.getRequest(request.id);
          if (
            current?.status === 'answered' &&
            current.checkpointReady &&
            current.resumeState === 'recovery_needed'
          ) {
            this.recovered.set(current.id, current);
          }
        }
      }
    }
    this.expireEndedTaskAsks();
  }

  private put(record: HarnessOwnerRequest, expectedRevision: number | null): void {
    if (this.ownerRequests) {
      this.ownerRequests.put(record, expectedRevision);
      return;
    }
    if (!this.store) throw new Error('OWNER_REQUEST_STORE_UNAVAILABLE');
    this.store.put(record, expectedRevision);
  }

  private transaction<T>(work: () => T): T {
    if (this.ownerRequests) return this.ownerRequests.transaction(work);
    if (!this.store) throw new Error('OWNER_REQUEST_STORE_UNAVAILABLE');
    return this.store.transaction(work);
  }

  /**
   * A question belongs to a task. Once that task has succeeded, failed or been cancelled, nothing is waiting for
   * the answer any more: it is expired instead of being shown (and kept answerable) for ever. A task that is only
   * interrupted can still resume, so its question stays.
   */
  private expireEndedTaskAsks(): void {
    if (!this.store) return;
    for (const request of this.listRequests()) {
      if (request.status !== 'pending' || !request.checkpointReady || this.waiting.has(request.id))
        continue;
      const task = request.taskId ? this.store.get('task', request.taskId) : null;
      if (!task || !['succeeded', 'failed', 'cancelled'].includes(task.status)) continue;
      const expired: HarnessOwnerRequest = {
        ...request,
        revision: request.revision + 1,
        updatedAt: this.now(),
        status: 'expired',
      };
      try {
        this.put(expired, request.revision);
        this.recovered.delete(request.id);
        this.changed(expired);
      } catch (error) {
        if (!(error instanceof HarnessConflictError)) throw error;
      }
    }
  }

  /** Wait for an owner choice. Only the returned Promise is process-local. */
  wait(ask: MiaoPendingAsk, signal?: AbortSignal): Promise<string> {
    if (this.suspended || signal?.aborted)
      return Promise.reject(
        new AgentRuntimeError('ABORTED', 'The question was withdrawn before the user answered.'),
      );
    if (this.waiting.has(ask.id) || this.getRequest(ask.id)) {
      return Promise.reject(
        new AgentRuntimeError('INVALID_COMMAND', 'This question already exists.'),
      );
    }

    let resolveAnswer!: (answer: string) => void;
    let rejectAnswer!: (error: Error) => void;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const answer = new Promise<string>((resolve, reject) => {
      resolveAnswer = resolve;
      rejectAnswer = reject;
    });
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Avoid an unhandled rejection when a caller answers before checkpointing
    // finishes and the checkpoint then fails.
    void ready.catch(() => undefined);

    let settled = false;
    const onAbort = () => {
      if (settled) return;
      const error = new AgentRuntimeError(
        'ABORTED',
        'The question was withdrawn before the user answered.',
      );
      rejectReady(error);
      waiter.reject(error);
      void this.cancel(ask.id);
    };
    const waiter: LiveWaiter = {
      ask: { ...ask, options: [...ask.options] },
      answer,
      ready,
      resolve: (value) => {
        if (settled) return;
        settled = true;
        resolveAnswer(value);
        this.cleanup(waiter);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        rejectAnswer(error);
        this.cleanup(waiter);
      },
      resolveReady,
      rejectReady,
      signal,
      onAbort,
    };
    this.waiting.set(ask.id, waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
    void this.publish(waiter).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      void this.cancel(ask.id);
      waiter.rejectReady(failure);
      waiter.reject(failure);
    });
    return answer;
  }

  /** Publish a durable question without retaining the model's tool-call Promise. */
  async post(ask: MiaoPendingAsk, signal?: AbortSignal): Promise<HarnessOwnerRequest> {
    if (this.suspended || signal?.aborted)
      throw new AgentRuntimeError('ABORTED', 'The question was withdrawn before publication.');
    if (!this.store || !this.context)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Nonblocking questions require durable task state.',
      );
    const context = this.context(ask.sessionId);
    if (!context)
      throw new AgentRuntimeError(
        'INVALID_COMMAND',
        'Owner request persistence requires task and execution context.',
      );
    const key = typeof ask.questionKey === 'string' ? ask.questionKey : undefined;
    const existing =
      this.getRequest(ask.id) ??
      (key
        ? allHarnessRecords(this.store, 'owner_request', { taskId: context.taskId }).find(
            (request) => request.questionKey === key,
          )
        : undefined);
    if (
      existing &&
      existing.sessionId === ask.sessionId &&
      existing.taskId === context.taskId &&
      existing.workspaceId === context.binding.workspaceId &&
      existing.agentId === context.binding.agentId &&
      (existing.questionKey === key || (!existing.questionKey && existing.id === ask.id)) &&
      existing.question === ask.question &&
      JSON.stringify(existing.options) === JSON.stringify(ask.options) &&
      existing.checkpointReady
    )
      return existing;
    if (this.waiting.has(ask.id) || existing)
      throw new AgentRuntimeError('INVALID_COMMAND', 'This question already exists.');
    const request: HarnessOwnerRequest = {
      ...ask,
      ...context.binding,
      id: ask.id,
      revision: 0,
      createdAt: ask.askedAt,
      updatedAt: this.now(),
      kind: 'owner_request',
      taskId: context.taskId,
      executionId: context.executionId,
      toolCallId: ask.id,
      question: ask.question,
      options: [...ask.options],
      status: 'pending',
      answer: null,
      answeredAt: null,
      answerChannel: null,
      resumeState: 'recovery_needed',
      checkpointReady: false,
      deliveryMode: 'nonblocking',
    };
    const registered = this.transaction(() => {
      const sameKey =
        key &&
        allHarnessRecords(this.store!, 'owner_request', { taskId: context.taskId }).find(
          (item) => item.questionKey === key,
        );
      if (sameKey) {
        if (
          sameKey.sessionId !== ask.sessionId ||
          sameKey.workspaceId !== context.binding.workspaceId ||
          sameKey.agentId !== context.binding.agentId ||
          sameKey.question !== ask.question ||
          JSON.stringify(sameKey.options) !== JSON.stringify(ask.options) ||
          !sameKey.checkpointReady
        )
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'This question key already belongs to another request.',
          );
        return sameKey;
      }
      this.put(request, null);
      return request;
    });
    if (registered !== request) return registered;
    try {
      await this.checkpoint?.(ask.sessionId, ask.id);
      if (this.suspended || signal?.aborted)
        throw new AgentRuntimeError('ABORTED', 'The question was withdrawn before publication.');
      const current = this.getRequest(ask.id);
      if (!current || current.status !== 'pending') throw invalidQuestion();
      const ready = {
        ...current,
        revision: current.revision + 1,
        updatedAt: this.now(),
        checkpointReady: true,
      };
      this.put(ready, current.revision);
      this.recovered.set(ready.id, ready);
      this.changed(ready);
      return ready;
    } catch (error) {
      await this.cancel(ask.id);
      throw error;
    }
  }

  /** Accept an answer exactly once; equal retries are idempotent. */
  async answer(
    sessionId: string,
    askId: string,
    answer: string,
    channel = 'owner',
    expectedRevision?: number,
  ): Promise<HarnessOwnerRequest | void> {
    const waiter = this.waiting.get(askId);
    if (!this.store) {
      const ask = waiter?.ask;
      if (!ask || ask.sessionId !== sessionId) throw invalidQuestion();
      if (!answer.trim() || answer.length > 4000) {
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'That is not one of the question’s options.',
        );
      }
      this.validateAnswer?.(ask, answer);
      await waiter.ready;
      if (waiter.signal?.aborted || this.waiting.get(askId) !== waiter) throw invalidQuestion();
      waiter.resolve(answer);
      return;
    }

    if (waiter) await waiter.ready;
    const accepted = this.transaction(() => {
      const current = this.getRequest(askId);
      if (!current || current.sessionId !== sessionId) throw invalidQuestion();
      if (
        expectedRevision !== undefined &&
        current.revision !== expectedRevision &&
        !(
          current.status === 'answered' &&
          current.revision === expectedRevision + 1 &&
          current.answer === answer
        )
      )
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'This owner question changed. Refresh before answering.',
        );
      if (!answer.trim() || answer.length > 4000) {
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'That is not one of the question’s options.',
        );
      }
      this.validateAnswer?.(current, answer);
      if (current.status === 'answered') {
        if (current.answer !== answer) throw invalidQuestion();
        return { request: current, newlyAnswered: false };
      }
      if (current.status !== 'pending' || !current.checkpointReady) throw invalidQuestion();
      if (this.suspended || this.canAnswer?.(current) === false) throw invalidQuestion();

      const request: HarnessOwnerRequest = {
        ...current,
        revision: current.revision + 1,
        updatedAt: this.now(),
        status: 'answered',
        answer,
        answeredAt: this.now(),
        answerChannel: channel,
        resumeState: current.resumeState === 'recovery_needed' ? 'resuming' : 'live',
      };
      try {
        this.put(request, current.revision);
      } catch (error) {
        if (error instanceof HarnessConflictError) {
          const winner = this.getRequest(askId);
          if (
            winner?.sessionId === sessionId &&
            winner.status === 'answered' &&
            winner.answer === answer
          ) {
            return { request: winner, newlyAnswered: false };
          }
        }
        throw error;
      }
      return { request, newlyAnswered: true };
    });

    const request = accepted.request;
    if (accepted.newlyAnswered) {
      this.changed(request);
      if (request.resumeState === 'live') waiter?.resolve(answer);
    }
    if (
      request.status === 'answered' &&
      (request.resumeState === 'resuming' || request.resumeState === 'recovery_needed') &&
      (accepted.newlyAnswered || request.resumeState === 'recovery_needed')
    ) {
      try {
        await this.resumeOnce(request);
      } catch {
        /* keep the accepted answer and retry recovery later */
      }
    }
    return request;
  }

  /** Retry durable, accepted answers whose interrupted execution has not resumed. */
  async recoverAnswered(): Promise<void> {
    if (!this.store || !this.onRecoveryAnswered) return;
    const requests = this.listRequests().filter(
      (request) =>
        request.status === 'answered' &&
        request.checkpointReady &&
        (request.resumeState === 'resuming' || request.resumeState === 'recovery_needed'),
    );
    for (const request of requests) {
      try {
        await this.resumeOnce(request);
      } catch {
        /* retain recovery_needed for the next retry */
      }
    }
  }

  /** A nonblocking answer is settled only after its exact input is in the transcript. */
  observed(sessionId: string, requestId: string, toolCallId: string): void {
    const current = this.getRequest(requestId);
    if (
      !this.store ||
      !current ||
      current.sessionId !== sessionId ||
      current.toolCallId !== toolCallId ||
      current.deliveryMode !== 'nonblocking' ||
      current.status !== 'answered' ||
      current.resumeState === 'resumed'
    )
      return;
    const resumed: HarnessOwnerRequest = {
      ...current,
      revision: current.revision + 1,
      updatedAt: this.now(),
      resumeState: 'resumed',
    };
    this.put(resumed, current.revision);
    this.recovered.delete(resumed.id);
    this.changed(resumed);
  }

  /** Cancel unanswered requests and stop outstanding recovery for one session. */
  async withdrawSession(sessionId: string): Promise<void> {
    const error = new AgentRuntimeError(
      'ABORTED',
      'The question was withdrawn before the user answered.',
    );
    const live = [...this.waiting.values()].filter((waiter) => waiter.ask.sessionId === sessionId);
    for (const waiter of live) {
      waiter.rejectReady(error);
      waiter.reject(error);
      await this.cancel(waiter.ask.id);
    }

    if (!this.store) return;
    for (const request of this.listRequests().filter((item) => item.sessionId === sessionId)) {
      if (request.status === 'pending') {
        await this.cancel(request.id);
        this.recovered.delete(request.id);
      } else if (
        request.status === 'answered' &&
        (request.resumeState === 'resuming' || request.resumeState === 'recovery_needed')
      ) {
        const superseded: HarnessOwnerRequest = {
          ...request,
          revision: request.revision + 1,
          updatedAt: this.now(),
          resumeState: 'superseded',
        };
        try {
          this.put(superseded, request.revision);
          this.recovered.delete(request.id);
          this.changed(superseded);
        } catch (error) {
          if (!(error instanceof HarnessConflictError)) throw error;
        }
      }
    }
  }

  /** Detach live waiters during process shutdown while preserving ready requests for recovery. */
  async suspend(): Promise<void> {
    this.suspended = true;
    const error = new AgentRuntimeError(
      'ABORTED',
      'The Runtime stopped while the question was waiting.',
    );
    for (const waiter of [...this.waiting.values()]) {
      waiter.rejectReady(error);
      waiter.reject(error); // cleanup removes the abort listener without cancelling its durable request
    }
    if (!this.store) return;
    for (const request of this.listRequests()) {
      if (request.status !== 'pending' || request.checkpointReady) continue;
      const expired: HarnessOwnerRequest = {
        ...request,
        revision: request.revision + 1,
        updatedAt: this.now(),
        status: 'expired',
      };
      try {
        this.put(expired, request.revision);
        this.changed(expired);
      } catch (error) {
        if (!(error instanceof HarnessConflictError)) throw error;
      }
    }
  }

  has(askId: string): boolean {
    if (this.waiting.has(askId) || this.recovered.get(askId)?.status === 'pending') return true;
    const request = this.getRequest(askId);
    return request?.status === 'pending' && request.checkpointReady === true;
  }

  list(): ListedOwnerAsk[] {
    if (!this.store) {
      return [...this.waiting.values()].map(({ ask }) => ({ ...ask, options: [...ask.options] }));
    }
    this.expireEndedTaskAsks();
    const records = new Map<string, HarnessOwnerRequest>();
    for (const request of this.listRequests()) {
      if (request.status === 'pending' && request.checkpointReady) records.set(request.id, request);
    }
    return [...records.values()].map((request) => ({
      id: request.id,
      sessionId: request.sessionId,
      question: request.question,
      options: [...request.options],
      askedAt: request.createdAt,
      taskId: request.taskId || undefined,
      executionId: request.executionId || undefined,
      status: request.status,
      resumeState: request.resumeState,
    }));
  }

  private async publish(waiter: LiveWaiter): Promise<void> {
    let request: HarnessOwnerRequest | undefined;
    if (this.store) {
      const context = this.context?.(waiter.ask.sessionId);
      if (!context)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'Owner request persistence requires task and execution context.',
        );
      const createdAt = waiter.ask.askedAt;
      request = {
        ...waiter.ask,
        ...context.binding,
        id: waiter.ask.id,
        revision: 0,
        createdAt,
        updatedAt: this.now(),
        kind: 'owner_request',
        taskId: context.taskId,
        executionId: context.executionId,
        toolCallId: waiter.ask.id,
        question: waiter.ask.question,
        options: [...waiter.ask.options],
        status: 'pending',
        answer: null,
        answeredAt: null,
        answerChannel: null,
        resumeState: 'live',
        checkpointReady: false,
      };
      this.put(request, null);
    }

    await this.checkpoint?.(waiter.ask.sessionId, waiter.ask.id);
    if (waiter.signal?.aborted || this.waiting.get(waiter.ask.id) !== waiter) return;
    if (request && this.store) {
      const current = this.getRequest(request.id);
      if (!current || current.status !== 'pending') return;
      request = {
        ...current,
        revision: current.revision + 1,
        updatedAt: this.now(),
        checkpointReady: true,
      };
      this.put(request, current.revision);
      this.changed(request);
    }
    waiter.resolveReady();
  }

  private async cancel(askId: string): Promise<void> {
    const waiter = this.waiting.get(askId);
    if (waiter) this.cleanup(waiter);
    if (!this.store) return;
    const request = this.getRequest(askId);
    if (request?.status !== 'pending') return;
    const update = { ...cancelled(request), updatedAt: this.now() };
    try {
      this.put(update, request.revision);
      this.changed(update);
    } catch {
      /* a simultaneous answer or cancellation won the CAS */
    }
  }

  private cleanup(waiter: LiveWaiter): void {
    waiter.signal?.removeEventListener('abort', waiter.onAbort);
    if (this.waiting.get(waiter.ask.id) === waiter) this.waiting.delete(waiter.ask.id);
  }

  private changed(request: HarnessOwnerRequest): void {
    try {
      this.onChanged?.(request);
    } catch {
      /* projections cannot invalidate durable state */
    }
  }

  private getRequest(id: string): HarnessOwnerRequest | null {
    const record = this.store?.get('owner_request', id);
    return record?.kind === 'owner_request' ? record : null;
  }

  private listRequests(): HarnessOwnerRequest[] {
    return this.store ? allHarnessRecords(this.store, 'owner_request') : [];
  }

  private async resumeOnce(request: HarnessOwnerRequest): Promise<void> {
    if (!this.onRecoveryAnswered || !this.store) return;
    if (this.recoveryCallbacks.has(request.id)) return;
    this.recoveryCallbacks.add(request.id);
    try {
      let current = this.getRequest(request.id);
      if (
        current?.status !== 'answered' ||
        current.answer !== request.answer ||
        !current.checkpointReady ||
        (current.resumeState !== 'resuming' && current.resumeState !== 'recovery_needed')
      )
        return;
      if (current.resumeState === 'recovery_needed') {
        const resuming = {
          ...current,
          revision: current.revision + 1,
          updatedAt: this.now(),
          resumeState: 'resuming' as const,
        };
        this.put(resuming, current.revision);
        current = resuming;
        this.recovered.set(current.id, current);
        this.changed(current);
      }
      await this.onRecoveryAnswered(current);
      const latest = this.getRequest(current.id);
      if (
        latest?.status === 'answered' &&
        latest.answer === current.answer &&
        latest.resumeState === 'resuming' &&
        latest.deliveryMode !== 'nonblocking'
      ) {
        const resumed = {
          ...latest,
          revision: latest.revision + 1,
          updatedAt: this.now(),
          resumeState: 'resumed' as const,
        };
        this.put(resumed, latest.revision);
        this.recovered.delete(resumed.id);
        this.changed(resumed);
      }
    } catch (error) {
      try {
        this.onRecoveryError?.(request, error);
      } catch {
        /* diagnostics never change recovery */
      }
      const current = this.getRequest(request.id);
      if (
        current?.status === 'answered' &&
        current.answer === request.answer &&
        current.resumeState === 'resuming'
      ) {
        const retryable = {
          ...current,
          revision: current.revision + 1,
          updatedAt: this.now(),
          resumeState: 'recovery_needed' as const,
        };
        try {
          this.put(retryable, current.revision);
          this.recovered.set(retryable.id, retryable);
          this.changed(retryable);
        } catch {
          /* preserve whichever concurrent recovery state won */
        }
      }
      throw error;
    } finally {
      this.recoveryCallbacks.delete(request.id);
    }
  }
}

/** Trusted host augmentation of a question; durable metadata is never taken from model parameters directly. */
export interface PreparedDomainAsk {
  question?: string;
  metadata?: Record<string, unknown>;
  release?(): Promise<void>;
  result?(answer: string): { text?: string; details?: Record<string, unknown> };
}

export interface AskDomainAdapter {
  parameters?: Record<string, unknown>;
  description?: string;
  prepare?(
    parameters: Record<string, unknown>,
    ask: { id: string; question: string; options: string[] },
  ): Promise<PreparedDomainAsk>;
}

export function createAskUserTool(input: {
  sessionId: string;
  registry: AskRegistry;
  now(): number;
  /** Host-owned identity check, performed again before any question side effect. */
  authorize?: () => void | Promise<void>;
  domain?: AskDomainAdapter;
  nonblocking?: boolean;
}): AgentTool {
  return {
    name: ASK_USER_TOOL,
    label: 'Ask the user',
    executionMode: 'sequential',
    description:
      (input.nonblocking
        ? 'Show one clear question without waiting. Continue independent work and do not assume an answer; the actual answer will arrive later. '
        : 'Show one clear question and wait for the user’s submitted answer. ') +
      'Use the user’s language and provide one to four short options; the user can also write an answer. Ask for information or decisions needed to continue, and do not repeat the same question in prose. ' +
      (input.nonblocking
        ? 'Set questionKey to the same short stable identifier when checking the same question in this task. Use a different key for a different decision. '
        : '') +
      (input.domain?.description ?? ''),
    parameters: Type.Object({
      question: Type.String({ minLength: 2, maxLength: 600 }),
      options: Type.Array(Type.String({ minLength: 1, maxLength: 40 }), {
        minItems: 1,
        maxItems: ASK_MAX_OPTIONS,
      }),
      ...(input.nonblocking
        ? { questionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })) }
        : {}),
      ...Object.fromEntries(
        Object.entries(input.domain?.parameters ?? {}).map(([key, value]) => [
          key,
          Type.Unsafe(value as Record<string, unknown>),
        ]),
      ),
    }),
    execute: async (toolCallId, params, signal) => {
      await input.authorize?.();
      const raw = params as Record<string, unknown>;
      if (
        raw.questionKey !== undefined &&
        (typeof raw.questionKey !== 'string' ||
          !raw.questionKey.trim() ||
          raw.questionKey.length > 120)
      )
        throw new AgentRuntimeError('INVALID_COMMAND', 'Invalid question key.');
      const ask = {
        id: toolCallId,
        question: typeof raw.question === 'string' ? raw.question.trim().slice(0, 600) : '',
        options: Array.isArray(raw.options)
          ? raw.options
              .filter((value): value is string => typeof value === 'string' && !!value.trim())
              .map((value) => value.trim().slice(0, 40))
              .slice(0, ASK_MAX_OPTIONS)
          : [],
        ...(input.nonblocking
          ? {
              questionKey:
                typeof raw.questionKey === 'string' && raw.questionKey.trim()
                  ? raw.questionKey.trim()
                  : `ask:${createHash('sha256').update(toolCallId).digest('hex')}`,
            }
          : {}),
      };
      if (!ask.question || !ask.options.length)
        throw new AgentRuntimeError(
          'INVALID_COMMAND',
          'ask_user needs a question and at least one option.',
        );
      const prepared = await input.domain?.prepare?.(raw, ask);
      if (input.nonblocking) {
        if (prepared?.result || prepared?.release) {
          await prepared.release?.();
          throw new AgentRuntimeError(
            'INVALID_COMMAND',
            'This question requires a blocking domain adapter.',
          );
        }
        const request = await input.registry.post(
          {
            ...prepared?.metadata,
            ...ask,
            ...(prepared?.question !== undefined ? { question: prepared.question } : {}),
            sessionId: input.sessionId,
            askedAt: input.now(),
          },
          signal,
        );
        return {
          content: [
            {
              type: 'text',
              text:
                (request.status === 'answered'
                  ? `This question was already answered: ${request.answer}.`
                  : request.status === 'pending'
                    ? 'The question is pending and has not been answered. Continue independent work; do not assume an answer. The actual answer will arrive as a later message.'
                    : `This question is ${request.status}.`) +
                ` Question key: ${request.questionKey}.`,
            },
          ],
          details: {
            status: request.toolCallId === toolCallId ? request.status : 'returned',
            questionStatus: request.status,
            questionId: request.toolCallId,
            questionKey: request.questionKey,
          },
        };
      }
      let answer: string;
      try {
        answer = await input.registry.wait(
          {
            ...prepared?.metadata,
            ...ask,
            ...(prepared?.question !== undefined ? { question: prepared.question } : {}),
            sessionId: input.sessionId,
            askedAt: input.now(),
          },
          signal,
        );
      } catch (error) {
        // A checkpointed request survives shutdown; release only a withdrawn question.
        if (signal?.aborted || !input.registry.has(toolCallId))
          await prepared?.release?.().catch(() => undefined);
        throw error;
      }
      const result = prepared?.result?.(answer);
      return {
        content: [{ type: 'text', text: `The user answered: ${answer}${result?.text ?? ''}` }],
        details: { answer, ...result?.details },
      };
    },
  };
}
