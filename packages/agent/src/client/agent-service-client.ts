import { createHash } from 'node:crypto';
import {
  AGENT_SERVICE_PROTOCOL,
  type AgentServiceCommandMap,
  type AgentServiceCommandName,
  type AgentServiceQueryMap,
  type AgentServiceQueryName,
  type AgentServiceRequest,
  type AgentServiceResponse,
  type AgentServiceEvent,
  type AgentServiceTransport,
  type AgentServiceSubscription,
  type AgentServiceErrorSnapshot,
} from '../contracts/agent-service';
import type { ProcessGeneration } from '../contracts/identity';
import {
  AgentServiceProtocolError,
  isServiceGeneration,
  readAgentServiceEvent,
  readAgentServiceRequest,
  readAgentServiceResponse,
  serviceRequestFingerprint,
} from './protocol';

export class AgentServiceClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly requestId?: string,
    readonly generation?: ProcessGeneration | null,
    readonly outcomeUnknown = false,
    readonly remote?: AgentServiceErrorSnapshot,
  ) {
    super(message);
    this.name = 'AgentServiceClientError';
  }
}
interface RequestEntry {
  readonly request: AgentServiceRequest;
  readonly fingerprint: string;
  promise: Promise<unknown>;
  response?: AgentServiceResponse;
  uncertain: boolean;
  settled: boolean;
  bootstrapEpoch?: number;
}
interface QueryAttempt {
  readonly digest: string;
  readonly promise: Promise<unknown>;
}
const fingerprintDigest = (fingerprint: string) =>
  createHash('sha256').update(fingerprint).digest('hex');
export interface AgentServiceClientOptions {
  generation?: ProcessGeneration;
}
export interface AgentServiceCallOptions {
  signal?: AbortSignal;
}
export interface AgentServiceEventOptions extends Omit<AgentServiceSubscription, 'generation'> {
  onError?(error: AgentServiceClientError): void;
}
function aborted(request: AgentServiceRequest, uncertain: boolean): AgentServiceClientError {
  return new AgentServiceClientError(
    uncertain ? 'AGENT_SERVICE_OUTCOME_UNKNOWN' : 'AGENT_SERVICE_WAIT_CANCELLED',
    uncertain
      ? 'Waiting stopped after the request may have reached the service; query its requestId before any retry.'
      : 'Waiting stopped before this request was sent.',
    request.requestId,
    request.generation,
    uncertain,
  );
}
/** Cancellation changes only the caller's wait; it never sends an unconfirmed stop operation. */
function waitFor<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  request: AgentServiceRequest,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(aborted(request, request.kind === 'command'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(aborted(request, request.kind === 'command'));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

/** Client-side transport bookkeeping only. Durable state and request outcomes belong to the service. */
export class AgentServiceClient {
  private currentGeneration?: ProcessGeneration;
  private serviceClosed = false;
  private disposed = false;
  private bootstrapEpoch = 0;
  private readonly requests = new Map<string, RequestEntry>();
  private readonly queries = new Map<string, QueryAttempt>();
  // Only a fixed-size digest, so a completed query cannot pin its payload or response.
  private readonly queryIdentities = new Map<string, string>();
  private readonly subscriptions = new Set<() => void>();

  constructor(
    private readonly transport: AgentServiceTransport,
    options: AgentServiceClientOptions = {},
  ) {
    if (options.generation !== undefined && !isServiceGeneration(options.generation))
      throw new AgentServiceClientError(
        'AGENT_SERVICE_GENERATION_INVALID',
        'The initial service generation is invalid.',
      );
    this.currentGeneration = options.generation;
  }
  get generation(): ProcessGeneration | undefined {
    return this.currentGeneration;
  }
  private requireGeneration(): ProcessGeneration {
    if (this.currentGeneration === undefined)
      throw new AgentServiceClientError(
        'AGENT_SERVICE_NOT_STARTED',
        'Start the Agent service before sending requests.',
      );
    return this.currentGeneration;
  }
  command<N extends AgentServiceCommandName>(
    name: N,
    payload: AgentServiceCommandMap[N]['input'],
    requestId: string,
    options: AgentServiceCallOptions = {},
  ): Promise<AgentServiceCommandMap[N]['output']> {
    let generation: ProcessGeneration | null;
    try {
      generation = name === 'service.start' ? null : this.requireGeneration();
    } catch (error) {
      return Promise.reject(error);
    }
    return this.send(
      { protocol: AGENT_SERVICE_PROTOCOL, kind: 'command', name, requestId, generation, payload },
      options,
    ) as Promise<AgentServiceCommandMap[N]['output']>;
  }
  query<N extends AgentServiceQueryName>(
    name: N,
    payload: AgentServiceQueryMap[N]['input'],
    requestId: string = globalThis.crypto.randomUUID(),
    options: AgentServiceCallOptions = {},
  ): Promise<AgentServiceQueryMap[N]['output']> {
    let generation: ProcessGeneration;
    try {
      generation = this.requireGeneration();
    } catch (error) {
      return Promise.reject(error);
    }
    return this.send(
      { protocol: AGENT_SERVICE_PROTOCOL, kind: 'query', name, requestId, generation, payload },
      options,
    ) as Promise<AgentServiceQueryMap[N]['output']>;
  }
  start(requestId: string, options: AgentServiceCallOptions = {}) {
    return this.command('service.start', {}, requestId, options);
  }
  inspectContext(
    target: AgentServiceQueryMap['context.inspect']['input']['target'],
    requestId: string,
    options: Omit<AgentServiceQueryMap['context.inspect']['input'], 'target'> = {},
    callOptions: AgentServiceCallOptions = {},
  ) {
    return this.query('context.inspect', { target, ...options }, requestId, callOptions);
  }
  ready(requestId: string, options: AgentServiceCallOptions = {}) {
    return this.query('service.ready', {}, requestId, options);
  }
  close(
    requestId: string,
    payload: AgentServiceCommandMap['service.close']['input'],
    options: AgentServiceCallOptions = {},
  ) {
    return this.command('service.close', payload, requestId, options);
  }
  stopTask(
    requestId: string,
    payload: AgentServiceCommandMap['task.stop']['input'],
    options: AgentServiceCallOptions = {},
  ) {
    return this.command('task.stop', payload, requestId, options);
  }
  stopChild(
    requestId: string,
    payload: AgentServiceCommandMap['child.stop']['input'],
    options: AgentServiceCallOptions = {},
  ) {
    return this.command('child.stop', payload, requestId, options);
  }

  private send<T extends { requestId: string; generation: ProcessGeneration | null }>(
    raw: T,
    options: AgentServiceCallOptions,
  ): Promise<unknown> {
    if (this.disposed)
      return Promise.reject(
        new AgentServiceClientError('AGENT_SERVICE_CLIENT_DISPOSED', 'The client is disposed.'),
      );
    let request: AgentServiceRequest;
    try {
      request = readAgentServiceRequest(raw);
    } catch {
      return Promise.reject(
        new AgentServiceClientError(
          'AGENT_SERVICE_REQUEST_INVALID',
          'The request does not match the Agent service contract.',
          raw.requestId,
          raw.generation,
        ),
      );
    }
    const fingerprint = serviceRequestFingerprint(request),
      digest = request.kind === 'query' ? fingerprintDigest(fingerprint) : undefined,
      saved = this.requests.get(request.requestId);
    // Request ids stay one namespace even though completed read-only queries are not retained.
    if (request.kind === 'query' && saved)
      return Promise.reject(
        new AgentServiceClientError(
          'AGENT_SERVICE_REQUEST_ID_CONFLICT',
          'This requestId already identifies different content or a different service generation.',
          request.requestId,
          request.generation,
        ),
      );
    if (
      request.kind === 'command' &&
      (this.queries.has(request.requestId) || this.queryIdentities.has(request.requestId))
    )
      return Promise.reject(
        new AgentServiceClientError(
          'AGENT_SERVICE_REQUEST_ID_CONFLICT',
          'This requestId already identifies different content or a different service generation.',
          request.requestId,
          request.generation,
        ),
      );
    if (saved) {
      if (saved.fingerprint !== fingerprint)
        return Promise.reject(
          new AgentServiceClientError(
            'AGENT_SERVICE_REQUEST_ID_CONFLICT',
            'This requestId already identifies different content or a different service generation.',
            request.requestId,
            request.generation,
          ),
        );
      if (request.generation !== null && request.generation !== this.currentGeneration)
        return Promise.reject(
          new AgentServiceClientError(
            'AGENT_SERVICE_GENERATION_MISMATCH',
            'The request belongs to an older service generation.',
            request.requestId,
            request.generation,
            saved.uncertain,
          ),
        );
      if (request.kind === 'command' || !saved.settled)
        return waitFor(saved.promise, options.signal, request);
      // A query has no durable mutation outcome to replay: the same correlation may refresh its snapshot.
    }
    if (request.kind === 'query') {
      const active = this.queries.get(request.requestId),
        known = active?.digest ?? this.queryIdentities.get(request.requestId);
      if (known !== undefined && known !== digest)
        return Promise.reject(
          new AgentServiceClientError(
            'AGENT_SERVICE_REQUEST_ID_CONFLICT',
            'This requestId already identifies different content or a different service generation.',
            request.requestId,
            request.generation,
          ),
        );
      if (known !== undefined && request.generation !== this.currentGeneration)
        return Promise.reject(
          new AgentServiceClientError(
            'AGENT_SERVICE_GENERATION_MISMATCH',
            'The request belongs to an older service generation.',
            request.requestId,
            request.generation,
          ),
        );
      if (active) return waitFor(active.promise, options.signal, request);
    }
    if (options.signal?.aborted) return Promise.reject(aborted(request, false));
    if (
      this.serviceClosed &&
      request.name !== 'service.start' &&
      request.name !== 'service.status' &&
      request.name !== 'request.get'
    )
      return Promise.reject(
        new AgentServiceClientError(
          'AGENT_SERVICE_CLOSED',
          'The Agent service has confirmed closure.',
          request.requestId,
          request.generation,
        ),
      );
    const entry: RequestEntry = {
      request,
      fingerprint,
      promise: Promise.resolve(),
      uncertain: false,
      settled: false,
      ...(request.name === 'service.start' ? { bootstrapEpoch: ++this.bootstrapEpoch } : {}),
    };
    // Register before dispatch so synchronous re-entry shares this exact attempt.
    entry.promise = Promise.resolve().then(async () => {
      if (request.generation !== null && request.generation !== this.currentGeneration)
        throw new AgentServiceClientError(
          'AGENT_SERVICE_GENERATION_MISMATCH',
          'The service generation changed before dispatch.',
          request.requestId,
          request.generation,
        );
      let rawResponse: unknown;
      try {
        // A caller's AbortSignal never becomes an implicit service cancellation.
        rawResponse = await this.transport.request(request);
      } catch {
        entry.uncertain = request.kind === 'command';
        throw new AgentServiceClientError(
          entry.uncertain ? 'AGENT_SERVICE_OUTCOME_UNKNOWN' : 'AGENT_SERVICE_TRANSPORT_FAILED',
          entry.uncertain
            ? 'The command outcome is unknown; reconcile this exact requestId with the service.'
            : 'The Agent service query transport failed.',
          request.requestId,
          request.generation,
          entry.uncertain,
        );
      }
      let response: AgentServiceResponse;
      try {
        response = readAgentServiceResponse(rawResponse, request);
      } catch (error) {
        entry.uncertain = request.kind === 'command';
        throw new AgentServiceClientError(
          error instanceof AgentServiceProtocolError
            ? error.code
            : 'AGENT_SERVICE_PROTOCOL_INVALID',
          'The reply could not confirm this request and its generation.',
          request.requestId,
          request.generation,
          entry.uncertain,
        );
      }
      if (request.generation !== null && response.generation !== this.currentGeneration) {
        entry.uncertain = request.kind === 'command';
        throw new AgentServiceClientError(
          'AGENT_SERVICE_GENERATION_MISMATCH',
          'A late reply belongs to an older service generation.',
          request.requestId,
          request.generation,
          entry.uncertain,
        );
      }
      if (request.name === 'service.start' && entry.bootstrapEpoch !== this.bootstrapEpoch) {
        entry.uncertain = true;
        throw new AgentServiceClientError(
          'AGENT_SERVICE_GENERATION_MISMATCH',
          'A newer service handshake superseded this reply.',
          request.requestId,
          response.generation,
          true,
        );
      }
      if (entry.response) {
        // A durable request.get confirmation may arrive before a delayed original reply.
        // The late transport cannot replace that authoritative reconciliation.
        if (!entry.response.ok)
          throw new AgentServiceClientError(
            entry.response.error.code,
            entry.response.error.message,
            request.requestId,
            entry.response.generation,
            false,
            entry.response.error,
          );
        return entry.response.result;
      }
      entry.response = response;
      entry.uncertain = false;
      if (!response.ok)
        throw new AgentServiceClientError(
          response.error.code,
          response.error.message,
          request.requestId,
          response.generation,
          false,
          response.error,
        );
      if (request.name === 'service.start') {
        if (this.currentGeneration !== undefined && this.currentGeneration !== response.generation)
          for (const unbind of [...this.subscriptions]) unbind();
        this.currentGeneration = response.generation;
        this.serviceClosed = false;
      }
      if (request.name === 'service.close') this.serviceClosed = true;
      return response.result;
    });
    if (request.kind === 'query') {
      const attempt: QueryAttempt = { digest: digest!, promise: entry.promise };
      if (!this.queryIdentities.has(request.requestId))
        this.queryIdentities.set(request.requestId, digest!);
      this.queries.set(request.requestId, attempt);
      // Release the response and promise as soon as every waiter has the result; the
      // digest above still rejects a different envelope that reuses this requestId.
      void entry.promise.then(
        () => {
          if (this.queries.get(request.requestId) === attempt)
            this.queries.delete(request.requestId);
        },
        () => {
          if (this.queries.get(request.requestId) === attempt)
            this.queries.delete(request.requestId);
        },
      );
      return waitFor(entry.promise, options.signal, request);
    }
    this.requests.set(request.requestId, entry);
    // An aborted waiter does not leave an unobserved transport rejection behind.
    void entry.promise.then(
      () => {
        entry.settled = true;
      },
      () => {
        entry.settled = true;
      },
    );
    return waitFor(entry.promise, options.signal, request);
  }

  /** Query durable outcome without replaying the original operation or inferring it from notifications. */
  async reconcile(
    requestId: string,
    queryRequestId: string,
    options: AgentServiceCallOptions = {},
  ): Promise<AgentServiceResponse | null> {
    const original = this.requests.get(requestId);
    if (!original || original.request.kind !== 'command')
      throw new AgentServiceClientError(
        'AGENT_SERVICE_REQUEST_NOT_TRACKED',
        'Reconciliation requires this client’s exact original command; request.get remains available for explicit record inspection.',
        requestId,
      );
    const snapshot = await this.query(
      'request.get',
      { requestId, originalGeneration: original.request.generation },
      queryRequestId,
      options,
    );
    if (!snapshot) return null;
    if (
      snapshot.requestId !== requestId ||
      (original.request.generation !== null && snapshot.generation !== original.request.generation)
    )
      throw new AgentServiceClientError(
        'AGENT_SERVICE_PROTOCOL_INVALID',
        'The durable request record belongs to another request or generation.',
        requestId,
        this.currentGeneration,
        true,
      );
    if (snapshot.status === 'pending' || !snapshot.response) return null;
    const response = readAgentServiceResponse(snapshot.response, original.request);
    if (!response.ok) {
      original.response = response;
      original.uncertain = false;
      original.promise = Promise.reject(
        new AgentServiceClientError(
          response.error.code,
          response.error.message,
          requestId,
          response.generation,
          false,
          response.error,
        ),
      );
      void original.promise.catch(() => undefined);
    } else {
      original.response = response;
      original.uncertain = false;
      original.promise = Promise.resolve(response.result);
      if (
        original.request.name === 'service.close' &&
        response.generation === this.currentGeneration
      )
        this.serviceClosed = true;
    }
    return response;
  }

  subscribe(
    listener: (event: AgentServiceEvent) => void,
    options: AgentServiceEventOptions = {},
  ): () => void {
    if (this.disposed)
      throw new AgentServiceClientError('AGENT_SERVICE_CLIENT_DISPOSED', 'The client is disposed.');
    if (!this.transport.subscribe)
      throw new AgentServiceClientError(
        'AGENT_SERVICE_EVENTS_UNAVAILABLE',
        'This transport does not expose service events.',
      );
    const generation = this.requireGeneration();
    if (
      options.afterSequence !== undefined &&
      (!Number.isSafeInteger(options.afterSequence) || options.afterSequence < 0)
    )
      throw new AgentServiceClientError(
        'AGENT_SERVICE_CURSOR_INVALID',
        'The event cursor must be a nonnegative integer.',
      );
    let last = options.afterSequence;
    let ended = false;
    let unbind: (() => void) | undefined;
    const stop = () => {
      if (ended) return;
      ended = true;
      unbind?.();
      this.subscriptions.delete(stop);
    };
    const fail = (code: string, message: string) => {
      stop();
      try {
        options.onError?.(new AgentServiceClientError(code, message, undefined, generation));
      } catch {
        /* local observers do not change transport ownership */
      }
    };
    const subscription: AgentServiceSubscription = {
      generation,
      ...(options.afterSequence !== undefined ? { afterSequence: options.afterSequence } : {}),
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.agentId ? { agentId: options.agentId } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    };
    this.subscriptions.add(stop);
    try {
      unbind = this.transport.subscribe(
        subscription,
        (raw) => {
          if (ended) return;
          let event: AgentServiceEvent;
          try {
            event = readAgentServiceEvent(raw);
          } catch {
            fail('AGENT_SERVICE_PROTOCOL_INVALID', 'The event stream contains an invalid frame.');
            return;
          }
          if (event.generation !== generation || this.currentGeneration !== generation) {
            fail(
              'AGENT_SERVICE_GENERATION_MISMATCH',
              'The event stream belongs to another service generation.',
            );
            return;
          }
          if (last !== undefined && event.sequence <= last) return;
          if (
            last !== undefined &&
            event.previousSequence !== undefined &&
            event.previousSequence !== last
          ) {
            fail(
              'AGENT_SERVICE_EVENT_GAP',
              'Refresh authoritative snapshots before resuming this event stream.',
            );
            return;
          }
          last = event.sequence;
          // Notifications are projections only: they never complete a pending command.
          try {
            listener(event);
          } catch {
            /* a local observer cannot change service state */
          }
        },
        () =>
          fail(
            'AGENT_SERVICE_EVENT_TRANSPORT_FAILED',
            'The event transport disconnected; refresh service state before resuming.',
          ),
      );
      if (ended) unbind();
    } catch {
      fail(
        'AGENT_SERVICE_EVENT_TRANSPORT_FAILED',
        'The event subscription could not be established.',
      );
    }
    return stop;
  }
  /** Release only this client's listeners. Service shutdown remains an acknowledged close command. */
  dispose(): void {
    this.disposed = true;
    for (const unbind of [...this.subscriptions]) unbind();
  }
}
