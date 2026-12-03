// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { type ModelCallPurpose, type ModelCallRecord } from '../contracts/agent/model-call';
import { type MiaoUsage } from '../contracts/agent/usage';

import type { ExecutionJson } from '../contracts/execution/index';

import { systemClock, type Clock } from '../host/clock';
import { createIdSource, type IdSource } from '../host/ids';

import { hashOf } from './hash';

import { observeModelFetch } from './observe';

/**
 * One model call, as evidence.
 *
 * `request` is the reconstructable canonical input and `wirePayloads` are the
 * provider bodies that were actually sent, one per attempt. Neither ever holds a
 * credential: the transport owns authentication.
 */
export interface ModelCallEntry {
  record: ModelCallRecord;
  request: ExecutionJson;
  wirePayloads: ExecutionJson[];
  response?: ExecutionJson;
}

/**
 * Persistence for model-call records.
 *
 * Injected: the Harness/Host owns the database, encryption and retention.
 * `write` failing is a diagnostic failure and must never fail model work.
 */
export interface ModelCallStore {
  /** Observe raw HTTP bodies without keeping an additional parsed copy in write(). */
  observeWireBodyOnly?: boolean;
  /** Bound the optional in-process recent-call view; write() still receives every record. */
  recentRecordLimit?: number;
  write(entry: ModelCallEntry): Promise<void>;
  observe?(record: ModelCallRecord, event: string, data: unknown): void;
}

export interface ModelCallScope {
  sessionId: string;
  workspaceId: string;
  runId?: string;
  purpose: ModelCallPurpose;
  parentToolCallId?: string;
}

export interface ModelCallRoute {
  providerId: string;
  modelId: string;
  protocol: string;
}

export interface ModelCallJournalOptions {
  store?: ModelCallStore;
  emit?: (record: ModelCallRecord) => void;
  clock?: Clock;
  ids?: IdSource;
  enrich?: (scope: ModelCallScope) => { taskId?: string; executionId?: string };
}

export interface BeginModelCallInput {
  scope: ModelCallScope;
  route: ModelCallRoute;
  request: ExecutionJson;
  configurationHash?: string;
  toolSchemaHash?: string;
  projectionHash?: string;
  requestFormatVersion?: 1;
}

export interface CompleteModelCallInput {
  status: 'succeeded' | 'failed' | 'cancelled';
  usage?: MiaoUsage;
  billedCostUsd?: number | null;
  estimatedCostUsd?: number | null;
  errorCode?: string;
  providerRequestIds?: readonly string[];
  response?: ExecutionJson;
}

/**
 * In-memory model-call journal.
 *
 * It owns the record lifecycle, hashes and publication; `store` owns durability.
 * A store that hangs or throws cannot delay or fail the model call itself.
 */
export class ModelCallJournal {
  private readonly records = new Map<string, ModelCallRecord>();
  private readonly pendingWrites = new Set<Promise<void>>();
  private readonly clock: Clock;
  private readonly ids: IdSource;

  constructor(private readonly options: ModelCallJournalOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.ids = options.ids ?? createIdSource();
  }

  begin(input: BeginModelCallInput): ModelCallEntry {
    const { scope, route } = input;
    const requestHash = hashOf(input.request);
    const record: ModelCallRecord = {
      ...scope,
      ...this.options.enrich?.(scope),
      providerId: route.providerId,
      modelId: route.modelId,
      protocol: route.protocol,
      requestId: this.nextRequestId(),
      requestFormatVersion: input.requestFormatVersion ?? 1,
      configurationHash: input.configurationHash ?? hashOf(route),
      ...(input.toolSchemaHash ? { toolSchemaHash: input.toolSchemaHash } : {}),
      projectionHash: input.projectionHash ?? requestHash,
      requestHash,
      startedAt: this.clock.now(),
      status: 'started',
      billedCostUsd: null,
      estimatedCostUsd: null,
      providerRequestIds: [],
      attempts: 0,
    };
    const entry: ModelCallEntry = { record, request: input.request, wirePayloads: [] };
    this.remember(entry);
    this.publish(entry);
    return entry;
  }

  appendHttpBody(entry: ModelCallEntry, body: string): void {
    if (this.options.store?.observeWireBodyOnly && this.options.store.observe) {
      entry.record.attempts++;
      this.remember(entry);
    } else this.appendWirePayload(entry, JSON.parse(body) as ExecutionJson);
  }

  /** Record one provider payload and count it as an attempt. */
  appendWirePayload(entry: ModelCallEntry, payload: ExecutionJson): void {
    entry.wirePayloads.push(payload);
    entry.record.attempts += 1;
    this.remember(entry);
  }

  /** Attach the provider response evidence without changing the outcome. */
  attachResponse(entry: ModelCallEntry, response: ExecutionJson): void {
    entry.response = response;
    this.remember(entry);
  }

  addProviderRequestId(entry: ModelCallEntry, id: string | undefined): void {
    if (!id || entry.record.providerRequestIds.includes(id)) return;
    entry.record.providerRequestIds.push(id);
    this.remember(entry);
  }

  complete(entry: ModelCallEntry, input: CompleteModelCallInput): void {
    entry.record.status = input.status;
    entry.record.endedAt = this.clock.now();
    if (input.usage) entry.record.usage = input.usage;
    entry.record.billedCostUsd = input.billedCostUsd ?? null;
    entry.record.estimatedCostUsd = input.estimatedCostUsd ?? null;
    if (input.errorCode) entry.record.errorCode = input.errorCode;
    for (const id of input.providerRequestIds ?? []) this.addProviderRequestId(entry, id);
    if (input.response !== undefined) entry.response = input.response;
    this.remember(entry);
    this.publish(entry);
  }

  /**
   * Publish the current state without waiting for persistence.
   *
   * A slow or broken store must not delay or fail the model call it describes;
   * `waitForIdle` is the explicit barrier for a caller that does care.
   */
  publish(entry: ModelCallEntry): void {
    const snapshot: ModelCallEntry = {
      record: structuredClone(entry.record),
      request: entry.request,
      wirePayloads: [...entry.wirePayloads],
      ...(entry.response !== undefined ? { response: entry.response } : {}),
    };
    const write = (async () => {
      try {
        await this.options.store?.write(snapshot);
      } catch {
        /* A diagnostic sink must not fail the model call it describes. */
      }
    })();
    this.pendingWrites.add(write);
    void write.finally(() => this.pendingWrites.delete(write));
    try {
      this.options.emit?.(structuredClone(snapshot.record));
    } catch {
      /* Isolate observers. */
    }
  }

  /** Await every write that has been started. Used by tests and shutdown paths. */
  async waitForIdle(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites]);
    }
  }

  /** Report a transport-level event to the store's observer, never throwing. */
  observe(entry: ModelCallEntry, event: string, data: unknown): void {
    try {
      this.options.store?.observe?.(structuredClone(entry.record), event, data);
    } catch {
      /* Isolate diagnostics. */
    }
  }

  /** Wrap a fetch so request bodies, response bytes and statuses are recorded. */
  instrumentFetch(base: typeof fetch, entry: ModelCallEntry): typeof fetch {
    if (!this.options.store?.observe) return base;
    return observeModelFetch(base, (event, data) => this.observe(entry, event, data));
  }

  list(sessionId?: string): ModelCallRecord[] {
    return [...this.records.values()]
      .filter((record) => !sessionId || record.sessionId === sessionId)
      .map((record) => structuredClone(record));
  }

  /**
   * Request identities are addressable evidence.
   *
   * The Harness evidence store names its encrypted file after the request id and
   * validates the `mc_<uuid>` form, so the id is generated here and cannot be
   * supplied by a caller or a provider.
   */
  private nextRequestId(): string {
    const raw = this.ids.next('mc');
    return 'mc_' + (raw.startsWith('mc-') ? raw.slice(3) : raw);
  }

  private remember(entry: ModelCallEntry): void {
    this.records.delete(entry.record.requestId);
    this.records.set(entry.record.requestId, structuredClone(entry.record));
    const limit = this.options.store?.recentRecordLimit;
    if (limit !== undefined && this.records.size > limit)
      this.records.delete(this.records.keys().next().value!);
  }
}

/** In-memory store for tests and for a runtime that has not been given a durable sink yet. */
export function createMemoryModelCallStore(): ModelCallStore & { entries: ModelCallEntry[] } {
  const entries: ModelCallEntry[] = [];
  return {
    entries,
    async write(entry) {
      entries.push(structuredClone(entry));
    },
  };
}
