import { randomUUID } from 'node:crypto';
import {
  AgentSendSchema,
  AgentMessageSenderSchema,
  AgentHostSenderSchema,
  AGENT_INPUT_LIMITS,
  type AgentInputSender,
  type AgentOwnerAnswer,
  type AgentInputContinuation,
  type AgentMessageSource,
  type AgentImage,
  type AgentInputState,
  type AgentSendInput,
  type AgentSendReceipt,
  type AgentQueuedInput,
  type AgentQueuePause,
} from '../foundation/contracts/index';
import type { AgentPendingSteer } from '../foundation/contracts/agent/input-queue';
import type { AgentInputCancelOutcome } from '../contracts/agent-service';

export type InputDelivery = 'prompt' | 'queue' | 'steer' | 'interrupt';
export type PendingInput =
  | { kind: 'queue'; message: AgentQueuedInput; priority?: true; unknownDelivery?: true }
  | { kind: 'steer'; message: AgentPendingSteer; legacyUncertain?: true };
export interface InputJournal {
  revision?: number;
  state: {
    sessionId: string;
    pending: PendingInput[];
    paused: AgentQueuePause | null;
    writeInFlight: boolean;
  };
  receipts: Record<string, { signature: string; receipt: AgentSendReceipt }>;
  delivered: string[];
  taskAssociations?: Record<string, { taskId: string }>;
  cancellations?: Record<string, InputCancellationRecord>;
  cancelledInputs?: Record<string, string>;
  batches?: Record<string, string[]>;
  dispatch?: { inputId: string; inputIds?: string[]; delivery: InputDelivery };
  /** Answers whose prior dispatch cannot be proved; never returned to the ordinary queue. */
  heldOwnerAnswers?: Record<string, AgentQueuedInput>;
  /**
   * Inputs whose earlier delivery cannot be established, taken out of the queue so later work
   * can proceed. They are not dropped: the journal keeps their evidence, they stay visible, and
   * cancellation cannot prove their historical delivery. They are never replayed.
   */
  quarantinedInputs?: Record<string, AgentQueuedInput>;
  /** Why each quarantined input was set aside, exactly as observed when it was moved. */
  quarantineReasons?: Record<string, 'unknown_delivery' | 'dispatch_unconfirmed'>;
  /** Durable routing for inputs addressed to a Session replaced by a newer Session. */
  inputRedirect?: { requestId: string; targetSessionId: string };
  transfers?: Record<string, AgentInputTransferReceipt>;
  migrationHolds?: Record<string, AgentQueuePause | null>;
}

export interface AgentInputTransferReceipt {
  readonly requestId: string;
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly migrationId: string;
  readonly stoppedTaskId: string | null;
  readonly sourceRevision: number;
  readonly targetRevision: number;
  readonly status: 'transferred';
  readonly inputs: readonly {
    readonly inputId: string;
    readonly originalRequestId: string | null;
    readonly sourceTaskId: string | null;
    readonly message: AgentQueuedInput;
    readonly deliveryState: 'pending' | 'unknown';
    readonly releasedSessionBinding?: true;
  }[];
}

/** Read old persisted journals without claiming a different inter-list order. */
export function migrateInputJournal(value: InputJournal): InputJournal {
  const state = value.state as InputJournal['state'] & Partial<AgentInputState>;
  if (Array.isArray(state.pending)) {
    if (state.queue !== undefined || state.pendingSteers !== undefined)
      fail('AGENT_INPUT_JOURNAL_INVALID');
    const ids = new Set<string>();
    for (const entry of state.pending) {
      if (
        !entry ||
        !['queue', 'steer'].includes(entry.kind) ||
        !entry.message ||
        typeof entry.message.id !== 'string' ||
        !entry.message.id ||
        entry.message.sessionId !== state.sessionId ||
        ids.has(entry.message.id) ||
        !Number.isSafeInteger(entry.message.createdAt) ||
        entry.message.createdAt < 0 ||
        (entry.kind === 'queue' &&
          (!Number.isSafeInteger(entry.message.updatedAt) || entry.message.updatedAt < 0)) ||
        (entry.kind === 'queue' &&
          ((entry.priority !== undefined && entry.priority !== true) ||
            (entry.unknownDelivery !== undefined && entry.unknownDelivery !== true))) ||
        (entry.kind === 'steer' &&
          entry.legacyUncertain !== undefined &&
          entry.legacyUncertain !== true) ||
        (entry.kind === 'steer' &&
          !(entry.message.runId === null || typeof entry.message.runId === 'string'))
      )
        fail('AGENT_INPUT_JOURNAL_INVALID');
      ids.add(entry.message.id);
    }
    return value;
  }
  if (!Array.isArray(state.queue) || !Array.isArray(state.pendingSteers))
    fail('AGENT_INPUT_JOURNAL_INVALID');
  const pending: PendingInput[] = [
    ...state.pendingSteers.map((message) => ({
      kind: 'steer' as const,
      legacyUncertain: true as const,
      message,
    })),
    ...state.queue.map((message) => ({ kind: 'queue' as const, message })),
  ];
  const ids = new Set(pending.map(({ message }) => message.id));
  if (ids.size !== pending.length) fail('AGENT_INPUT_JOURNAL_INVALID');
  return migrateInputJournal({
    ...value,
    state: {
      sessionId: state.sessionId,
      pending,
      paused: state.paused,
      writeInFlight: state.writeInFlight,
    },
  });
}

const queued = (journal: InputJournal) =>
  journal.state.pending.flatMap((item) => (item.kind === 'queue' ? [item.message] : []));
const steers = (journal: InputJournal) =>
  journal.state.pending.flatMap((item) => (item.kind === 'steer' ? [item.message] : []));
const allPending = (journal: InputJournal) => journal.state.pending.map((item) => item.message);
function removePending(journal: InputJournal, id: string): void {
  journal.state.pending = journal.state.pending.filter((item) => item.message.id !== id);
}
function insertSteer(journal: InputJournal, message: AgentPendingSteer): void {
  const firstQueued = journal.state.pending.findIndex((item) => item.kind === 'queue');
  journal.state.pending.splice(firstQueued < 0 ? journal.state.pending.length : firstQueued, 0, {
    kind: 'steer',
    message,
  });
}
export interface InputCancellationRecord {
  inputId: string;
  expectedRevision: number;
  outcome: AgentInputCancelOutcome;
  revision: number;
  taskId: string | null;
  batchInputIds: string[] | null;
}
export interface InputHost {
  /** Host authority checked immediately before starting a queued turn. */
  canAutoDispatch?(sessionId: string): boolean;
  /** Keep retained transcript evidence out of subsequent provider requests. */
  quarantined?(sessionId: string, inputIds: readonly string[]): void;
  state(sessionId: string): {
    running: boolean;
    writeInFlight: boolean;
    runId: string | null;
    compacting?: boolean;
  };
  /** Resolve the Task only when the delivered steer belongs to this exact live run. */
  taskForInput?(sessionId: string, runId: string | null): string | null;
  load(sessionId: string): Promise<InputJournal | undefined>;
  save(sessionId: string, value: InputJournal): Promise<void>;
  transferJournals?(input: {
    sourceSessionId: string;
    expectedSourceRevision: number;
    sourceJournal: InputJournal;
    targetSessionId: string;
    expectedTargetRevision: number;
    targetJournal: InputJournal;
  }): Promise<void>;
  prompt(
    sessionId: string,
    text: string,
    images: AgentImage[],
    delivery: 'prompt' | 'queue' | 'steer' | 'interrupt',
    inputId: string,
    source?: AgentMessageSource,
    sender?: AgentInputSender,
    ownerAnswer?: AgentOwnerAnswer,
    continuation?: AgentInputContinuation,
  ): Promise<void>;
  /** One run with distinct messages; older hosts without batch transport keep single delivery. */
  promptBatch?(
    sessionId: string,
    messages: readonly AgentQueuedInput[],
    delivery: InputDelivery,
  ): Promise<void>;
  /** Legacy adapter: true must be an authoritative, durable acceptance proof. */
  accepted?(sessionId: string, inputId: string): boolean;
  /** Exact durable transcript proof, preferred over an in-memory observation. */
  acceptedDurable?(sessionId: string, inputId: string): Promise<boolean>;
  steer(
    sessionId: string,
    text: string,
    images: AgentImage[],
    inputId?: string,
    source?: AgentMessageSource,
    sender?: AgentInputSender,
    ownerAnswer?: AgentOwnerAnswer,
  ): void;
  takePendingSteer?(sessionId: string, inputId: string): boolean;
  replaceSteers(
    sessionId: string,
    messages: Array<{
      id?: string;
      text: string;
      images: AgentImage[];
      source?: AgentMessageSource;
      sender?: AgentInputSender;
      ownerAnswer?: AgentOwnerAnswer;
    }>,
  ): void;
  clear(sessionId: string): void;
  abort(sessionId: string): Promise<void>;
  idle(sessionId: string): Promise<void>;
  changed(state: AgentInputState): void;
  delivered(sessionId: string, message: AgentQueuedInput, runId: string | null): void;
  validate(sessionId: string, images: AgentImage[]): void;
}
/** Miao's own notices and other Miao's messages share durable delivery but are not user drafts. */
export const isSystemSource = (source: AgentMessageSource | undefined): boolean =>
  source === 'host' || source === 'agent';
/** The message keeps the readable reason; the code is the machine name before its first colon. */
function fail(code: string): never {
  throw Object.assign(new Error(code), { code: code.split(':')[0] });
}
/** Owns durable delivery; the loop steering queue is only its temporary transport. */
export class SessionInputQueue {
  private closed = false;
  openAdmission(): void {
    this.closed = false;
  }
  closeAdmission(): void {
    this.closed = true;
  }
  async drain(): Promise<void> {
    while (this.locks.size || this.compactions.size)
      await Promise.allSettled([...this.locks.values(), ...this.compactions.values()]);
  }
  private journals = new Map<string, InputJournal>();
  private locks = new Map<string, Promise<unknown>>();
  private readonly delivering = new Map<string, ReadonlySet<string>>();
  private readonly restoredDispatches = new Set<string>();
  private readonly autoHolds = new Map<string, Set<string>>();
  private readonly compactions = new Map<string, Promise<void>>();
  /**
   * A compaction waiting for the turn in flight. It keeps the next queued input from starting behind
   * that turn, but unlike an active hold it lets live steers through: an owner's answer must still
   * reach a turn that is waiting for it, or the turn and the compaction would wait on each other.
   */
  private readonly compactionFences = new Map<string, string>();
  constructor(
    private host: InputHost,
    private now = Date.now,
  ) {}
  /** Host lifecycle fences new turns until old execution resources are drained. */
  holdAuto(sessionId: string, ownerId: string): void {
    const owners = this.autoHolds.get(sessionId) ?? new Set<string>();
    owners.add(ownerId);
    this.autoHolds.set(sessionId, owners);
  }
  async releaseAuto(sessionId: string, ownerId: string, preservePause = false): Promise<void> {
    const owners = this.autoHolds.get(sessionId);
    if (!owners?.delete(ownerId) || owners.size) return;
    this.autoHolds.delete(sessionId);
    await this.restart(sessionId, preservePause);
  }
  private restart(sessionId: string, preservePause: boolean): Promise<void> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      if (this.autoHolds.has(sessionId) || this.host.state(sessionId).running) return;
      if (
        !preservePause &&
        journal.state.paused !== 'waiting_for_user' &&
        journal.state.paused !== 'owner'
      )
        journal.state.paused = null;
      await this.publish(journal);
      if (!journal.state.paused) await this.startNext(journal);
    });
  }
  private async accepted(sessionId: string, inputId: string): Promise<boolean> {
    if (this.host.acceptedDurable) return this.host.acceptedDurable(sessionId, inputId);
    return this.host.accepted?.(sessionId, inputId) === true;
  }
  private async serial<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(action);
    this.locks.set(sessionId, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(sessionId) === next) this.locks.delete(sessionId);
    }
  }
  async waitForCompaction(sessionId: string): Promise<void> {
    while (this.compactions.has(sessionId)) await this.compactions.get(sessionId);
  }
  private async maintenance<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    for (;;) {
      const result = await this.serial<
        { kind: 'waiting'; compaction: Promise<void> } | { kind: 'done'; value: T }
      >(sessionId, async () => {
        const compaction = this.compactions.get(sessionId);
        if (compaction) return { kind: 'waiting', compaction };
        return { kind: 'done', value: (await operation()) as T };
      });
      if (result.kind === 'done') return result.value;
      await result.compaction;
    }
  }
  private async journal(sessionId: string): Promise<InputJournal> {
    this.host.state(sessionId); // also checks that the session still exists
    const current = this.journals.get(sessionId);
    if (current) return current;
    const saved = await this.host.load(sessionId);
    const journal: InputJournal = saved
      ? migrateInputJournal(saved)
      : {
          state: { sessionId, pending: [], paused: null, writeInFlight: false },
          receipts: {},
          delivered: [],
          taskAssociations: {},
        };
    if (journal.state.sessionId !== sessionId) fail('AGENT_INPUT_JOURNAL_INVALID');
    journal.taskAssociations ??= {};
    if (journal.dispatch?.inputIds && journal.dispatch.inputIds.length > 1) {
      journal.batches ??= {};
      const ids = [...journal.dispatch.inputIds];
      for (const id of ids) journal.batches[id] ??= ids;
    }
    if (saved && journal.heldOwnerAnswers)
      for (const id of Object.keys(journal.heldOwnerAnswers))
        if (await this.accepted(sessionId, id)) this.markDelivered(journal, id);
    if (saved && journal.dispatch)
      for (const id of this.dispatchIds(journal)) {
        this.restoredDispatches.add(id);
        if (await this.accepted(sessionId, id)) this.markDelivered(journal, id);
        else if (
          this.dispatchMessages(journal).some((message) => message.id === id && message.ownerAnswer)
        )
          this.holdOwnerAnswer(journal, id);
      }
    if (saved && journal.quarantinedInputs)
      this.host.quarantined?.(sessionId, Object.keys(journal.quarantinedInputs));
    if (saved && journal.quarantinedInputs)
      for (const id of Object.keys(journal.quarantinedInputs))
        if (await this.accepted(sessionId, id)) this.markDelivered(journal, id);
    if (saved)
      for (const message of steers(journal))
        if (await this.accepted(sessionId, message.id)) this.markDelivered(journal, message.id);
    if (saved && journal.state.pending.length) {
      journal.state.pending = journal.state.pending.map((entry) =>
        entry.kind === 'steer'
          ? {
              kind: 'queue' as const,
              priority: true as const,
              ...(entry.legacyUncertain ? { unknownDelivery: true as const } : {}),
              message: { ...entry.message, updatedAt: this.now() },
            }
          : entry,
      );
      if (
        !journal.state.paused ||
        journal.state.paused === 'run_failed' ||
        journal.state.paused === 'run_stopped'
      )
        journal.state.paused = 'run_stopped';
    }
    this.journals.set(sessionId, journal);
    await this.publish(journal);
    return journal;
  }
  private visibleState(journal: InputJournal): AgentInputState {
    const visible: AgentInputState = {
      sessionId: journal.state.sessionId,
      queue: structuredClone(
        journal.state.pending.flatMap((entry) =>
          entry.kind === 'queue'
            ? [
                {
                  ...entry.message,
                  ...(entry.unknownDelivery ? { deliveryState: 'unknown' as const } : {}),
                },
              ]
            : [],
        ),
      ),
      pendingSteers: structuredClone(steers(journal)),
      paused: journal.state.paused,
      writeInFlight: journal.state.writeInFlight,
    };
    // Answers remain attached to their question; every ordinary source shares this projection.
    visible.queue = visible.queue.filter((item) => !item.ownerAnswer);
    visible.pendingSteers = visible.pendingSteers.filter((item) => !item.ownerAnswer);
    const inputIds = this.delivering.get(visible.sessionId);
    if (inputIds) visible.queue = visible.queue.filter((item) => !inputIds.has(item.id));
    return visible;
  }
  private async publish(journal: InputJournal) {
    const state = this.host.state(journal.state.sessionId);
    journal.state.writeInFlight = state.writeInFlight;
    // The transport payload stays durable for recovery. A message already being
    // dispatched is not a waiting queue item in the UI.
    const revision = journal.revision ?? 0;
    journal.revision = revision + 1;
    try {
      await this.host.save(journal.state.sessionId, structuredClone(journal));
    } catch (error) {
      journal.revision = revision;
      throw error;
    }
    this.host.changed(this.visibleState(journal));
  }
  snapshot(sessionId: string): Promise<InputJournal> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      let changed = false;
      for (const id of Object.keys(journal.quarantinedInputs ?? {})) {
        if (await this.accepted(sessionId, id)) {
          this.markDelivered(journal, id);
          changed = true;
        }
      }
      if (changed) await this.publish(journal);
      return structuredClone(journal);
    });
  }
  async transfer(
    sourceSessionId: string,
    targetSessionId: string,
    requestId: string,
    expectedSourceRevision: number,
    expectedTargetRevision: number,
    migrationId = requestId,
    stoppedTaskId: string | null = null,
    releaseSessionBindings: readonly { inputId: string; requestId: string }[] = [],
  ): Promise<AgentInputTransferReceipt> {
    if (
      !sourceSessionId ||
      !targetSessionId ||
      sourceSessionId === targetSessionId ||
      !requestId ||
      !migrationId ||
      !Number.isSafeInteger(expectedSourceRevision) ||
      expectedSourceRevision < 0 ||
      !Number.isSafeInteger(expectedTargetRevision) ||
      expectedTargetRevision < 0 ||
      !Array.isArray(releaseSessionBindings) ||
      releaseSessionBindings.length > 10_000 ||
      releaseSessionBindings.some((item) => !item?.inputId || !item.requestId) ||
      new Set(releaseSessionBindings.map((item) => item.inputId)).size !==
        releaseSessionBindings.length ||
      new Set(releaseSessionBindings.map((item) => item.requestId)).size !==
        releaseSessionBindings.length
    )
      fail('INVALID_ARGUMENT');
    const transferJournals = this.host.transferJournals;
    if (!transferJournals) fail('AGENT_INPUT_TRANSFER_UNAVAILABLE');
    const [first, second] = [sourceSessionId, targetSessionId].sort();
    const owner = `input-transfer:${requestId}`;
    this.holdAuto(sourceSessionId, owner);
    this.holdAuto(targetSessionId, owner);
    try {
      await Promise.all([
        this.waitForCompaction(sourceSessionId),
        this.waitForCompaction(targetSessionId),
      ]);
      const result = await this.serial(first, () =>
        this.serial(second, async () => {
          if (this.closed) fail('AGENT_SHUTTING_DOWN');
          const source = structuredClone(await this.journal(sourceSessionId));
          const target = structuredClone(await this.journal(targetSessionId));
          const prior = source.transfers?.[requestId];
          if (prior) {
            const released = prior.inputs
              .filter((item) => item.releasedSessionBinding === true)
              .map((item) => [item.inputId, item.originalRequestId] as const)
              .sort(([a], [b]) => a.localeCompare(b));
            const requested = releaseSessionBindings
              .map((item) => [item.inputId, item.requestId] as const)
              .sort(([a], [b]) => a.localeCompare(b));
            if (
              prior.targetSessionId !== targetSessionId ||
              prior.migrationId !== migrationId ||
              JSON.stringify(released) !== JSON.stringify(requested)
            )
              fail('INVALID_ARGUMENT');
            return structuredClone(prior);
          }
          const sourceLive = this.host.state(sourceSessionId);
          const targetLive = this.host.state(targetSessionId);
          if (
            sourceLive.running ||
            sourceLive.writeInFlight ||
            targetLive.running ||
            targetLive.writeInFlight
          )
            fail('AGENT_INPUT_TRANSFER_BUSY');
          if (
            (source.revision ?? 0) !== expectedSourceRevision ||
            (target.revision ?? 0) !== expectedTargetRevision
          )
            fail('AGENT_INPUT_REVISION_CONFLICT');
          if (source.inputRedirect) fail('AGENT_INPUT_TRANSFER_ALREADY_REDIRECTED');
          if (target.inputRedirect || target.dispatch) fail('AGENT_INPUT_TRANSFER_TARGET_INVALID');
          if (
            source.state.pending.some(
              ({ message }) => message.exactSession !== undefined && message.exactSession !== true,
            )
          )
            fail('AGENT_INPUT_JOURNAL_INVALID');
          const dispatchIds = this.dispatchIds(source);
          const dispatched = new Set(dispatchIds);
          const approved = new Map(
            releaseSessionBindings.map((item) => [item.inputId, item.requestId]),
          );
          for (const [inputId, inputRequestId] of approved) {
            const entry = source.state.pending.find(({ message }) => message.id === inputId);
            const original = source.receipts[inputRequestId]?.receipt;
            const receiptMatches = Object.entries(source.receipts).filter(
              ([, record]) => record.receipt.inputId === inputId,
            );
            if (
              !entry ||
              entry.kind !== 'queue' ||
              entry.message.exactSession !== true ||
              entry.message.source !== 'owner' ||
              entry.message.sender ||
              entry.message.ownerAnswer ||
              entry.message.continuation ||
              entry.unknownDelivery ||
              entry.message.deliveryState === 'unknown' ||
              original?.inputId !== inputId ||
              original.sessionId !== sourceSessionId ||
              receiptMatches.length !== 1 ||
              receiptMatches[0]?.[0] !== inputRequestId ||
              original.source !== 'owner' ||
              original.requested !== 'queue' ||
              original.applied !== 'queue' ||
              dispatched.has(inputId) ||
              source.delivered.includes(inputId) ||
              source.taskAssociations?.[inputId] ||
              source.batches?.[inputId] ||
              source.heldOwnerAnswers?.[inputId] ||
              source.quarantinedInputs?.[inputId]
            )
              fail('AGENT_INPUT_SESSION_RELEASE_FORBIDDEN');
          }
          if (
            source.state.pending.some(
              ({ message }) => message.exactSession && !approved.has(message.id),
            )
          )
            fail('AGENT_INPUT_BOUND_TO_SESSION');
          const sourceIds = new Set([
            ...source.state.pending.map(({ message }) => message.id),
            ...Object.keys(source.heldOwnerAnswers ?? {}),
          ]);
          if (dispatchIds.some((id) => !sourceIds.has(id)))
            fail('AGENT_INPUT_DISPATCH_RECORD_MISSING');
          const heldIds = new Set(Object.keys(source.heldOwnerAnswers ?? {}));
          const oldPending = [
            ...source.state.pending,
            ...Object.values(source.heldOwnerAnswers ?? {}).map((message): PendingInput => ({
              kind: 'queue',
              unknownDelivery: true,
              message,
            })),
          ];
          const migrated: AgentQueuedInput[] = oldPending.map(({ message }) => {
            const copy = structuredClone(message);
            if (approved.has(message.id)) delete copy.exactSession;
            return {
              ...copy,
              sessionId: targetSessionId,
              updatedAt: 'updatedAt' in message ? message.updatedAt : this.now(),
            };
          });
          const ids = new Set([
            ...target.state.pending.map(({ message }) => message.id),
            ...Object.keys(target.heldOwnerAnswers ?? {}),
            ...Object.values(target.receipts).map(({ receipt }) => receipt.inputId),
          ]);
          if (
            migrated.some((message) => ids.has(message.id)) ||
            new Set(migrated.map(({ id }) => id)).size !== migrated.length
          )
            fail('AGENT_INPUT_ID_CONFLICT');
          const inputs = migrated.map((message, index) => {
            const original = oldPending[index]!.message;
            const priorTask = source.taskAssociations?.[original.id];
            const originalRequestId =
              Object.entries(source.receipts).find(
                ([, record]) => record.receipt.inputId === original.id,
              )?.[0] ?? null;
            return {
              inputId: original.id,
              originalRequestId,
              sourceTaskId: priorTask?.taskId ?? null,
              message,
              ...(approved.has(original.id) ? { releasedSessionBinding: true as const } : {}),
              deliveryState:
                dispatched.has(original.id) ||
                Boolean(priorTask) ||
                oldPending[index]!.kind === 'steer' ||
                (oldPending[index]!.kind === 'queue' && oldPending[index]!.unknownDelivery) ||
                heldIds.has(original.id)
                  ? ('unknown' as const)
                  : ('pending' as const),
            };
          });
          const transfer: AgentInputTransferReceipt = {
            requestId,
            sourceSessionId,
            targetSessionId,
            migrationId,
            stoppedTaskId,
            sourceRevision: expectedSourceRevision + 1,
            targetRevision: expectedTargetRevision + 1,
            status: 'transferred',
            inputs,
          };
          const sourceNext = structuredClone(source);
          const targetNext = structuredClone(target);
          sourceNext.state.pending = [];
          if (sourceNext.heldOwnerAnswers) sourceNext.heldOwnerAnswers = {};
          delete sourceNext.dispatch;
          sourceNext.inputRedirect = { requestId, targetSessionId };
          sourceNext.transfers ??= {};
          sourceNext.transfers[requestId] = transfer;
          sourceNext.revision = transfer.sourceRevision;
          const converted = migrated.map((message, index): PendingInput => ({
            kind: 'queue',
            message,
            ...(oldPending[index]!.kind === 'steer' ||
            (oldPending[index]!.kind === 'queue' && oldPending[index]!.priority)
              ? { priority: true as const }
              : {}),
            ...(inputs[index]!.deliveryState === 'unknown'
              ? { unknownDelivery: true as const }
              : {}),
          }));
          targetNext.state.pending = [
            ...converted.filter(({ message }) => !heldIds.has(message.id)),
            ...targetNext.state.pending,
          ];
          if (heldIds.size) {
            targetNext.heldOwnerAnswers ??= {};
            for (const message of migrated)
              if (heldIds.has(message.id)) targetNext.heldOwnerAnswers[message.id] = message;
          }
          if (inputs.some((item) => item.deliveryState === 'unknown'))
            targetNext.state.paused = 'run_stopped';
          targetNext.taskAssociations ??= {};
          for (const message of migrated) {
            const saved = Object.entries(source.receipts).find(
              ([, record]) => record.receipt.inputId === message.id,
            );
            if (saved) targetNext.receipts[saved[0]] ??= structuredClone(saved[1]);
          }
          targetNext.transfers ??= {};
          targetNext.transfers[requestId] = transfer;
          targetNext.migrationHolds ??= {};
          if (!Object.hasOwn(targetNext.migrationHolds, migrationId))
            targetNext.migrationHolds[migrationId] = target.state.paused;
          if (targetNext.state.paused !== 'waiting_for_user')
            targetNext.state.paused = inputs.some((item) => item.deliveryState === 'unknown')
              ? 'run_stopped'
              : 'owner';
          targetNext.revision = transfer.targetRevision;
          await transferJournals({
            sourceSessionId,
            expectedSourceRevision,
            sourceJournal: sourceNext,
            targetSessionId,
            expectedTargetRevision,
            targetJournal: targetNext,
          });
          this.journals.set(sourceSessionId, sourceNext);
          this.journals.set(targetSessionId, targetNext);
          this.host.changed(this.visibleState(sourceNext));
          this.host.changed(this.visibleState(targetNext));
          return structuredClone(transfer);
        }),
      );
      return result;
    } finally {
      await Promise.all([
        this.releaseAuto(sourceSessionId, owner),
        this.releaseAuto(targetSessionId, owner),
      ]);
    }
  }
  async redirect(sessionId: string): Promise<{ sessionId: string; requestId: string | null }> {
    const visited = new Set<string>();
    let current = sessionId;
    let requestId: string | null = null;
    while (true) {
      if (visited.has(current)) fail('AGENT_INPUT_REDIRECT_CYCLE');
      visited.add(current);
      const journal = await this.host.load(current);
      if (!journal?.inputRedirect) return { sessionId: current, requestId };
      requestId ??= journal.inputRedirect.requestId;
      current = journal.inputRedirect.targetSessionId;
    }
  }
  /** Called by PromptAdmission while the matching InputQueue dispatch lock is held. */
  async associateDispatched(
    sessionId: string,
    inputIds: readonly string[],
    taskId: string,
  ): Promise<boolean> {
    const journal = this.journals.get(sessionId);
    if (
      !journal ||
      !taskId ||
      !inputIds.length ||
      inputIds.some((id) => !this.dispatchIds(journal).includes(id))
    )
      return false;
    if (
      inputIds.some(
        (id) => !Object.values(journal.receipts).some((entry) => entry.receipt.inputId === id),
      )
    )
      fail('AGENT_INPUT_RECEIPT_UNAVAILABLE');
    journal.taskAssociations ??= {};
    for (const inputId of inputIds) {
      const prior = journal.taskAssociations[inputId];
      if (prior && prior.taskId !== taskId) fail('AGENT_INPUT_TASK_CONFLICT');
    }
    const added = inputIds.filter((inputId) => !journal.taskAssociations![inputId]);
    if (!added.length) return true;
    for (const inputId of added) journal.taskAssociations[inputId] = { taskId };
    try {
      await this.publish(journal);
    } catch (error) {
      for (const inputId of added) delete journal.taskAssociations[inputId];
      throw error;
    }
    return true;
  }
  canReleaseIdleCache(sessionId: string, journal = this.journals.get(sessionId)): boolean {
    return (
      !this.locks.has(sessionId) &&
      !this.autoHolds.has(sessionId) &&
      !this.compactions.has(sessionId) &&
      !this.delivering.has(sessionId) &&
      !journal?.dispatch &&
      !journal?.state.pending.length &&
      !journal?.state.paused &&
      !journal?.state.writeInFlight &&
      !Object.keys(journal?.migrationHolds ?? {}).length &&
      !Object.keys(journal?.heldOwnerAnswers ?? {}).length &&
      !Object.keys(journal?.quarantinedInputs ?? {}).length
    );
  }

  hasQueuedMessages(sessionId: string) {
    const state = this.journals.get(sessionId)?.state;
    return Boolean(state?.pending.length);
  }
  /** Serialize maintenance without dropping pending messages or an uncertain dispatch. */
  withIdleSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    return this.maintenance(sessionId, async () => {
      const journal = await this.journal(sessionId),
        live = this.host.state(sessionId);
      if (live.running) fail('AGENT_BUSY: Agent 正在工作，请先停止当前工作，再清空上下文');
      if (live.writeInFlight) fail('AGENT_BUSY: 有写入还在返回结果，等它完成再清空上下文');
      if (Object.keys(journal.heldOwnerAnswers ?? {}).length) fail('OWNER_ANSWER_DELIVERY_UNKNOWN');
      const waiting = allPending(journal);
      if (waiting.length) fail('AGENT_INPUT_PENDING: Session has pending input.');
      if (journal.dispatch) fail('AGENT_INPUT_OUTCOME_UNKNOWN');
      return operation();
    });
  }
  /** Serialize a read/projection operation against admission without consuming any queued input. */
  withIdleExclusive<T>(
    sessionId: string,
    operation: () => Promise<T>,
    action = '压缩上下文',
  ): Promise<T> {
    return this.maintenance(sessionId, async () => {
      await this.journal(sessionId);
      const live = this.host.state(sessionId);
      if (live.running) fail(`AGENT_BUSY: Agent 正在工作，请等当前工作结束后再${action}`);
      if (live.writeInFlight) fail(`AGENT_BUSY: 有写入还在返回结果，等它完成再${action}`);
      // Keep pending owner, Host, and Agent inputs intact. They will prepare a new
      // request against this projection only after the exclusive operation exits.
      return operation();
    });
  }
  /**
   * Compaction is a barrier in the Session's queue. It waits for the turn in flight, fences every
   * later input behind it, runs alone, then lets the queue continue against the compacted
   * projection. Inputs are still accepted durably throughout. Only one compaction runs at a time,
   * and another operation holding the Session refuses it without applying anything.
   */
  async withIdleCompaction<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const owner = `compaction:${randomUUID()}`;
    let resolve!: () => void;
    const finished = new Promise<void>((done) => {
      resolve = done;
    });
    const busy = (message: string) =>
      Object.assign(new Error(`AGENT_BUSY: ${message}`), {
        code: 'AGENT_BUSY',
        effect: 'not_applied',
      });
    await this.serial(sessionId, async () => {
      await this.journal(sessionId);
      if (this.autoHolds.has(sessionId) || this.compactions.has(sessionId))
        throw busy('Session cannot compact while another operation holds it');
      this.compactionFences.set(sessionId, owner);
      this.compactions.set(sessionId, finished);
    });
    let held = false;
    try {
      // The fence stops the next queued input, so the turn in flight is the last one to wait for.
      await this.host.idle(sessionId);
      await this.serial(sessionId, async () => {
        await this.journal(sessionId);
        const live = this.host.state(sessionId);
        if (live.running || live.writeInFlight)
          throw busy('Session is still executing after its turn ended');
        this.holdAuto(sessionId, owner);
        held = true;
        this.compactionFences.delete(sessionId);
      });
      return await operation();
    } finally {
      this.compactions.delete(sessionId);
      if (this.compactionFences.get(sessionId) === owner) this.compactionFences.delete(sessionId);
      try {
        // Without a hold nothing was blocked but the fence, which still needs the queue restarted.
        if (held) await this.releaseAuto(sessionId, owner, true);
        else await this.restart(sessionId, true);
      } finally {
        resolve();
      }
    }
  }
  /** Unloading releases memory; it must not discard or race any durable input. */
  withIdleUnload<T>(
    sessionId: string,
    operation: () => Promise<T>,
    expectedRevision?: number,
  ): Promise<T> {
    return this.maintenance(sessionId, async () => {
      const journal = await this.journal(sessionId);
      if (expectedRevision !== undefined && (journal.revision ?? 0) !== expectedRevision)
        fail('AGENT_INPUT_REVISION_CHANGED: the input state changed before unload');
      const live = this.host.state(sessionId);
      if (live.running || live.writeInFlight) fail('AGENT_BUSY: the session is still working');
      if (journal.state.pending.length || journal.dispatch)
        fail('AGENT_INPUT_PENDING: the session has undelivered input');
      return operation();
    });
  }
  /** Wait for lifecycle callbacks already serialized for this session. */
  async flush(sessionId: string): Promise<void> {
    for (;;) {
      const pending = this.locks.get(sessionId);
      if (pending) {
        await pending.catch(() => undefined);
        continue;
      }
      await Promise.resolve();
      if (!this.locks.has(sessionId)) return;
    }
  }
  refresh(sessionId: string) {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId),
        live = this.host.state(sessionId);
      if (live.writeInFlight !== journal.state.writeInFlight) await this.publish(journal);
    });
  }
  state(sessionId: string): Promise<AgentInputState> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      const live = this.host.state(sessionId);
      return { ...this.visibleState(journal), writeInFlight: live.writeInFlight };
    });
  }
  async send(
    raw: AgentSendInput,
    source: AgentMessageSource = 'owner',
    sender?: AgentInputSender,
    options: {
      ownerAnswer?: AgentOwnerAnswer;
      continuation?: AgentInputContinuation;
      exactSession?: boolean;
      requireExactTarget?: boolean;
      originalSessionId?: string;
    } = {},
  ): Promise<AgentSendReceipt> {
    const input = AgentSendSchema.parse(raw);
    if (
      options.ownerAnswer &&
      (source !== 'owner' ||
        options.ownerAnswer.kind !== 'owner-answer' ||
        !options.ownerAnswer.requestId ||
        !options.ownerAnswer.toolCallId)
    )
      fail('INVALID_ARGUMENT: invalid owner answer binding');
    if (
      options.continuation &&
      (source !== 'agent' ||
        input.mode !== 'queue' ||
        options.ownerAnswer ||
        !options.continuation.taskId.trim() ||
        options.continuation.taskId.length > 200 ||
        options.continuation.taskId.includes('\0') ||
        !options.continuation.correlationId.trim() ||
        options.continuation.correlationId.length > 200 ||
        options.continuation.correlationId.includes('\0') ||
        options.continuation.requestId !== input.requestId)
    )
      fail('INVALID_ARGUMENT: invalid input continuation');
    if (source === 'agent') sender = AgentMessageSenderSchema.parse(sender);
    else if (source === 'host' && sender) sender = AgentHostSenderSchema.parse(sender);
    else if (source !== 'host' && (source !== 'owner' || sender))
      fail('INVALID_ARGUMENT: invalid input sender');
    const resolved = await this.redirect(input.sessionId);
    if (
      (options.exactSession || options.requireExactTarget) &&
      resolved.sessionId !== input.sessionId
    )
      throw Object.assign(new Error('AGENT_INPUT_TARGET_REDIRECTED'), {
        code: 'AGENT_INPUT_TARGET_REDIRECTED',
        effect: 'not_applied' as const,
      });
    if (resolved.sessionId !== input.sessionId)
      return this.send({ ...input, sessionId: resolved.sessionId }, source, sender, {
        ...options,
        originalSessionId: options.originalSessionId ?? input.sessionId,
      });
    return this.serial(input.sessionId, async () => {
      if (this.closed) fail('AGENT_SHUTTING_DOWN');
      const journal = await this.journal(input.sessionId),
        old = journal.receipts[input.requestId];
      if (journal.inputRedirect)
        throw Object.assign(new Error('AGENT_INPUT_REDIRECT_RETRY'), {
          code: 'AGENT_INPUT_REDIRECT_RETRY',
          targetSessionId: journal.inputRedirect.targetSessionId,
        });
      if (this.closed) fail('AGENT_SHUTTING_DOWN');
      // Preserve previously admitted requests exactly, including historical queue receipts.
      if (source === 'agent' && input.mode === 'interrupt') fail('AGENT_INPUT_MODE_FORBIDDEN');
      const legacySignature =
        source === 'agent' && input.mode === 'queue' && old?.receipt.requested === 'steer'
          ? JSON.stringify([{ ...input, mode: 'steer' }, source, sender ?? null])
          : null;
      const signedInput = options.originalSessionId
        ? { ...input, sessionId: options.originalSessionId }
        : input;
      const signature = JSON.stringify(
        options.exactSession
          ? [
              signedInput,
              source,
              sender ?? null,
              options.ownerAnswer ?? options.continuation ?? null,
              true,
            ]
          : options.ownerAnswer || options.continuation
            ? [signedInput, source, sender ?? null, options.ownerAnswer ?? options.continuation]
            : [signedInput, source, sender ?? null],
      );
      const legacyOwnerSignature = options.ownerAnswer
        ? JSON.stringify([signedInput, source, sender ?? null])
        : null;
      const activate = () => {
        if (
          !Object.keys(journal.migrationHolds ?? {}).length &&
          !this.host.state(input.sessionId).running &&
          !journal.dispatch &&
          journal.state.paused !== 'waiting_for_user' &&
          journal.state.paused !== 'owner'
        )
          journal.state.paused = null;
      };
      if (old) {
        if (
          old.signature !== signature &&
          old.signature !== legacySignature &&
          old.signature !== legacyOwnerSignature
        )
          fail('INVALID_ARGUMENT');
        if (options.ownerAnswer && old.signature === legacyOwnerSignature) {
          const pending = allPending(journal).find((message) => message.id === old.receipt.inputId);
          if (pending && !pending.ownerAnswer) pending.ownerAnswer = options.ownerAnswer;
          if (
            pending &&
            this.restoredDispatches.has(pending.id) &&
            !(await this.accepted(input.sessionId, pending.id))
          ) {
            this.holdOwnerAnswer(journal, pending.id);
            await this.publish(journal);
          }
        }
        if (journal.heldOwnerAnswers?.[old.receipt.inputId]) {
          if (!(await this.accepted(input.sessionId, old.receipt.inputId)))
            fail('OWNER_ANSWER_DELIVERY_UNKNOWN');
          this.markDelivered(journal, old.receipt.inputId);
        }
        activate();
        if (this.dispatchIds(journal).includes(old.receipt.inputId)) {
          if (!(await this.accepted(input.sessionId, old.receipt.inputId)))
            fail('AGENT_INPUT_OUTCOME_UNKNOWN');
          this.markDelivered(journal, old.receipt.inputId);
        }
        await this.publish(journal);
        if (options.ownerAnswer && !this.host.state(input.sessionId).running && !journal.dispatch) {
          this.resumeOwnerPause(journal, false);
        }
        if (!this.host.state(input.sessionId).running && !journal.state.paused)
          await this.startNext(journal);
        return structuredClone(old.receipt);
      }
      this.host.validate(input.sessionId, input.images);
      const live = this.host.state(input.sessionId);
      const held =
        this.autoHolds.has(input.sessionId) ||
        (live.compacting === true && input.mode === 'interrupt');
      if (
        live.running &&
        !held &&
        input.mode === 'interrupt' &&
        live.writeInFlight &&
        !input.confirmWrite
      )
        fail('AGENT_WRITE_IN_PROGRESS');
      const message: AgentQueuedInput = structuredClone({
        id: `ai_${randomUUID()}`,
        sessionId: input.sessionId,
        text: input.text,
        images: input.images,
        source,
        ...(sender ? { sender } : {}),
        ...(options.ownerAnswer ? { ownerAnswer: options.ownerAnswer } : {}),
        ...(options.continuation ? { continuation: options.continuation } : {}),
        ...(options.exactSession ? { exactSession: true as const } : {}),
        createdAt: this.now(),
        updatedAt: this.now(),
      });
      const receipt: AgentSendReceipt = {
        inputId: message.id,
        sessionId: options.originalSessionId ?? input.sessionId,
        requested: input.mode,
        applied: input.mode,
        redirect: null,
        source,
        ...(sender ? { sender: structuredClone(sender) } : {}),
      };
      // Only an admitted authenticated input can wake the same active Session.
      activate();
      const prompt =
        !live.running &&
        this.host.canAutoDispatch?.(input.sessionId) !== false &&
        !Object.keys(journal.migrationHolds ?? {}).length &&
        !held &&
        !this.compactionFences.has(input.sessionId) &&
        !journal.state.paused &&
        !journal.state.pending.length &&
        !journal.dispatch;
      if (prompt) {
        receipt.applied = 'prompt';
        receipt.redirect = 'idle';
        journal.state.pending.unshift({ kind: 'queue', message });
        journal.dispatch = { inputId: message.id, delivery: 'prompt' };
      } else if (input.mode === 'steer' && live.running && !held) {
        insertSteer(journal, { ...message, runId: live.runId });
      } else if (input.mode !== 'interrupt' || !live.running || held) {
        if (input.mode === 'steer' || input.mode === 'interrupt') {
          const firstQueued = journal.state.pending.findIndex(
            (item) => item.kind === 'queue' && !item.priority,
          );
          journal.state.pending.splice(
            firstQueued < 0 ? journal.state.pending.length : firstQueued,
            0,
            { kind: 'queue', priority: true, message },
          );
        } else journal.state.pending.push({ kind: 'queue', message });
        receipt.applied = 'queue';
        receipt.redirect = null;
      } else {
        journal.state.pending.unshift({ kind: 'queue', message });
        journal.dispatch = { inputId: message.id, delivery: 'interrupt' };
      }
      // Record before transport: repeating a request cannot reissue an input after a lost reply.
      journal.receipts[input.requestId] = { signature, receipt };
      const immediate = prompt || receipt.applied === 'interrupt';
      if (immediate) this.delivering.set(input.sessionId, new Set([message.id]));
      try {
        await this.publish(journal);
        if (prompt) await this.dispatch(journal, message, 'prompt');
        else if (receipt.applied === 'steer')
          this.host.steer(
            input.sessionId,
            message.text,
            message.images,
            message.id,
            message.source,
            message.sender,
            message.ownerAnswer,
          );
        else if (receipt.applied === 'interrupt') {
          const oldTaskId = this.host.taskForInput?.(input.sessionId, live.runId) ?? null;
          journal.state.paused = 'run_stopped';
          await this.publish(journal);
          await this.host.abort(input.sessionId);
          await this.moveSteers(journal, undefined, oldTaskId);
          this.host.clear(input.sessionId);
          await this.publish(journal);
          await this.dispatch(journal, message, 'interrupt');
        } else if (!live.running && !journal.state.paused) await this.startNext(journal);
        return structuredClone(receipt);
      } catch (error) {
        if (this.delivering.get(input.sessionId)?.has(message.id)) {
          this.delivering.delete(input.sessionId);
          journal.state.paused ??= 'run_failed';
          await this.publish(journal).catch(() => undefined);
        }
        throw error;
      } finally {
        if (this.delivering.get(input.sessionId)?.has(message.id))
          this.delivering.delete(input.sessionId);
      }
    }).catch((error: unknown) => {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'AGENT_INPUT_REDIRECT_RETRY'
      ) {
        const targetSessionId = (error as { targetSessionId?: unknown }).targetSessionId;
        if (options.exactSession || options.requireExactTarget)
          throw Object.assign(new Error('AGENT_INPUT_TARGET_REDIRECTED'), {
            code: 'AGENT_INPUT_TARGET_REDIRECTED',
            effect: 'not_applied' as const,
          });
        if (typeof targetSessionId === 'string')
          return this.send({ ...input, sessionId: targetSessionId }, source, sender, {
            ...options,
            originalSessionId: options.originalSessionId ?? input.sessionId,
          });
      }
      throw error;
    });
  }
  private async moveSteers(journal: InputJournal, runId?: string | null, taskId?: string | null) {
    const pending = steers(journal).filter(
      (message) => runId === undefined || message.runId === runId,
    );
    for (const message of pending) {
      if (await this.accepted(journal.state.sessionId, message.id)) {
        this.markDelivered(journal, message.id);
        if (taskId) {
          journal.taskAssociations ??= {};
          journal.taskAssociations[message.id] = { taskId };
        }
      }
    }
    journal.state.pending = journal.state.pending.map((entry) =>
      entry.kind === 'steer' && pending.includes(entry.message)
        ? { kind: 'queue', priority: true, message: { ...entry.message, updatedAt: this.now() } }
        : entry,
    );
    return pending.filter((message) =>
      journal.state.pending.some((entry) => entry.message.id === message.id),
    );
  }
  async observed(
    sessionId: string,
    text: string,
    images: AgentImage[],
    runId: string | null,
    inputId?: string,
  ) {
    // Content equality cannot prove which sender or queued input was observed.
    if (!inputId) return;
    const taskId = this.host.taskForInput?.(sessionId, runId);
    return this.serial(sessionId, async () => {
      const journal = this.journals.get(sessionId);
      if (!journal) return;
      const message = allPending(journal).find((item) => item.id === inputId);
      if (
        !message ||
        (!message.ownerAnswer && !steers(journal).some((item) => item.id === inputId))
      )
        return;
      this.markDelivered(journal, inputId);
      if (taskId) {
        journal.taskAssociations ??= {};
        journal.taskAssociations[message.id] = { taskId };
      }
      await this.publish(journal);
      this.host.delivered(sessionId, { ...message, text, images, updatedAt: this.now() }, runId);
    });
  }
  async end(sessionId: string, reason: 'normal' | 'failed' | 'stopped', runId: string | null) {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      const current = this.host.state(sessionId);
      if (current.runId && current.runId !== runId) {
        return;
      }
      const taskId = this.host.taskForInput?.(sessionId, runId) ?? null;
      await this.host.idle(sessionId);
      const latest = this.host.state(sessionId);
      if (latest.runId && latest.runId !== runId) return;
      const pending = await this.moveSteers(journal, runId, taskId);
      this.host.clear(sessionId);
      if (journal.state.paused === 'run_failed' || journal.state.paused === 'run_stopped')
        journal.state.paused = null;
      if (
        reason === 'stopped' &&
        journal.state.pending.length &&
        !journal.state.paused &&
        !this.autoHolds.has(sessionId)
      )
        journal.state.paused = 'run_stopped';
      for (const message of pending)
        for (const saved of Object.values(journal.receipts))
          if (saved.receipt.inputId === message.id) saved.receipt.redirect = 'run_ended';
      await this.publish(journal);
      if (!journal.state.paused) {
        await this.startNext(journal, pending.length ? 'steer' : 'queue');
      }
    });
  }
  private async startNext(
    journal: InputJournal,
    delivery: 'steer' | 'queue' = 'queue',
  ): Promise<void> {
    if (
      this.closed ||
      Object.keys(journal.migrationHolds ?? {}).length > 0 ||
      journal.state.paused ||
      this.host.state(journal.state.sessionId).running ||
      this.autoHolds.has(journal.state.sessionId) ||
      this.compactionFences.has(journal.state.sessionId) ||
      this.host.canAutoDispatch?.(journal.state.sessionId) === false
    )
      return;
    if (journal.dispatch) {
      for (const id of this.dispatchIds(journal)) {
        if (await this.accepted(journal.state.sessionId, id)) this.markDelivered(journal, id);
        else if (
          this.dispatchMessages(journal).some((message) => message.id === id && message.ownerAnswer)
        )
          this.holdOwnerAnswer(journal, id);
      }
      if (journal.dispatch) {
        // Preserve the original payload and batch evidence without replaying it or blocking
        // independent later work. Missing payloads remain held rather than being invented.
        const moved = this.quarantineInputs(
          journal,
          this.dispatchIds(journal),
          'dispatch_unconfirmed',
        );
        if (!moved || journal.dispatch) journal.state.paused = 'run_failed';
        await this.publish(journal);
        if (journal.dispatch) return;
        return this.startNext(journal, delivery);
      }
      await this.publish(journal);
      return this.startNext(journal, delivery);
    }
    const firstEntry = journal.state.pending[0];
    if (!firstEntry || firstEntry.kind === 'steer') return;
    if (firstEntry?.kind === 'queue' && firstEntry.unknownDelivery) {
      if (await this.accepted(journal.state.sessionId, firstEntry.message.id)) {
        this.markDelivered(journal, firstEntry.message.id);
        await this.publish(journal);
        return this.startNext(journal, delivery);
      }
      // Unproven delivery: keep the input and its evidence out of the way of later work
      // instead of pausing the whole Session every time it advances.
      await this.quarantineInputs(journal, [firstEntry.message.id], 'unknown_delivery');
      await this.publish(journal);
      return this.startNext(journal, delivery);
    }
    const first = firstEntry.message;
    // Keep authority channels separate. Different Miao may share a batch, each
    // with its own frozen sender, but an owner request is never a system notice.
    const messages: AgentQueuedInput[] = [];
    for (const entry of journal.state.pending) {
      if (entry.kind !== 'queue' || entry.unknownDelivery) break;
      const message = entry.message;
      if (
        messages.length >= (this.host.promptBatch ? AGENT_INPUT_LIMITS.batch : 1) ||
        (messages.length > 0 && (first.continuation || message.continuation)) ||
        (message.source ?? 'owner') !== (first.source ?? 'owner')
      )
        break;
      messages.push(message);
    }
    await this.dispatch(journal, messages, delivery);
  }
  private dispatchIds(journal: InputJournal): string[] {
    return journal.dispatch ? (journal.dispatch.inputIds ?? [journal.dispatch.inputId]) : [];
  }
  /**
   * Set aside inputs whose delivery cannot be established.
   *
   * They leave the ordinary queue, so a Session is not blocked forever by an input nobody can
   * prove was or was not delivered. Their identity, content and evidence stay in the journal,
   * the recovery projection still reports them, and nothing here ever replays them.
   */
  private quarantineInputs(
    journal: InputJournal,
    inputIds: readonly string[],
    reason: 'unknown_delivery' | 'dispatch_unconfirmed',
  ): boolean {
    let moved = false;
    for (const inputId of inputIds) {
      const message =
        journal.state.pending.find((entry) => entry.message.id === inputId)?.message ??
        this.dispatchMessages(journal).find((entry) => entry.id === inputId);
      if (!message) continue;
      journal.quarantinedInputs ??= {};
      journal.quarantinedInputs[inputId] = {
        ...message,
        updatedAt: 'updatedAt' in message ? message.updatedAt : this.now(),
      };
      journal.quarantineReasons ??= {};
      journal.quarantineReasons[inputId] = reason;
      removePending(journal, inputId);
      this.restoredDispatches.delete(inputId);
      moved = true;
    }
    if (journal.dispatch) {
      const remaining = this.dispatchIds(journal).filter((id) => !journal.quarantinedInputs?.[id]);
      if (remaining.length)
        journal.dispatch = { ...journal.dispatch, inputId: remaining[0]!, inputIds: remaining };
      else delete journal.dispatch;
    }
    this.host.quarantined?.(journal.state.sessionId, Object.keys(journal.quarantinedInputs ?? {}));
    return moved;
  }
  private dispatchMessages(journal: InputJournal): AgentQueuedInput[] {
    return this.dispatchIds(journal).flatMap((id) => {
      const message = queued(journal).find((item) => item.id === id);
      return message ? [message] : [];
    });
  }
  private markDelivered(journal: InputJournal, inputId: string): void {
    removePending(journal, inputId);
    if (journal.heldOwnerAnswers) delete journal.heldOwnerAnswers[inputId];
    if (journal.quarantinedInputs) delete journal.quarantinedInputs[inputId];
    if (journal.quarantineReasons) delete journal.quarantineReasons[inputId];
    this.restoredDispatches.delete(inputId);
    if (!journal.delivered.includes(inputId)) journal.delivered.push(inputId);
    if (this.dispatchIds(journal).includes(inputId)) {
      const remaining = this.dispatchIds(journal).filter((id) => id !== inputId);
      if (remaining.length)
        journal.dispatch = { ...journal.dispatch!, inputId: remaining[0]!, inputIds: remaining };
      else delete journal.dispatch;
    }
    if (
      !journal.state.pending.length &&
      (journal.state.paused === 'run_failed' || journal.state.paused === 'run_stopped')
    )
      journal.state.paused = null;
  }
  private holdOwnerAnswer(journal: InputJournal, inputId: string): void {
    const message = allPending(journal).find((item) => item.id === inputId);
    if (!message?.ownerAnswer) return;
    journal.heldOwnerAnswers ??= {};
    journal.heldOwnerAnswers[inputId] = {
      ...message,
      updatedAt: 'updatedAt' in message ? message.updatedAt : this.now(),
    };
    removePending(journal, inputId);
    if (this.dispatchIds(journal).includes(inputId)) {
      const remaining = this.dispatchIds(journal).filter((id) => id !== inputId);
      if (remaining.length && journal.dispatch)
        journal.dispatch = { ...journal.dispatch, inputId: remaining[0]!, inputIds: remaining };
      else delete journal.dispatch;
    }
  }
  async holdOwnerAnswerForReview(sessionId: string, inputId: string): Promise<void> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      this.holdOwnerAnswer(journal, inputId);
      await this.publish(journal);
    });
  }
  private async dispatch(
    journal: InputJournal,
    input: AgentQueuedInput | readonly AgentQueuedInput[],
    delivery: InputDelivery,
  ): Promise<void> {
    const messages = structuredClone(Array.isArray(input) ? input : [input]) as AgentQueuedInput[];
    const first = messages[0]!;
    const batched = messages.length > 1 || Boolean(journal.dispatch?.inputIds);
    // Keep the payload durable until transport accepts it. A restored dispatch stays
    // paused unless its input identity is already present in the restored transcript.
    journal.dispatch = {
      inputId: first.id,
      ...(batched ? { inputIds: messages.map((message) => message.id) } : {}),
      delivery,
    };
    if (messages.length > 1) {
      journal.batches ??= {};
      const ids = messages.map((message) => message.id);
      for (const id of ids) journal.batches[id] ??= ids;
    }
    this.delivering.set(first.sessionId, new Set(messages.map((message) => message.id)));
    try {
      await this.publish(journal);
      if (this.closed) return;
      const pending: AgentQueuedInput[] = [];
      for (const message of messages)
        if (!(await this.accepted(message.sessionId, message.id))) pending.push(message);
      if (pending.some((message) => journal.heldOwnerAnswers?.[message.id]))
        fail('OWNER_ANSWER_DELIVERY_UNKNOWN');
      if (
        (delivery === 'queue' || delivery === 'steer') &&
        this.host.canAutoDispatch?.(first.sessionId) === false
      ) {
        for (const message of messages)
          if (!pending.includes(message)) this.markDelivered(journal, message.id);
        delete journal.dispatch;
        await this.publish(journal);
        return;
      }
      if (pending.length && batched) {
        if (!this.host.promptBatch) fail('AGENT_BATCH_UNAVAILABLE');
        await this.host.promptBatch(first.sessionId, pending, delivery);
      } else if (pending.length) {
        const message = pending[0]!;
        if (message.sender)
          await this.host.prompt(
            message.sessionId,
            message.text,
            message.images,
            delivery,
            message.id,
            message.source,
            message.sender,
            message.ownerAnswer,
            message.continuation,
          );
        else
          await this.host.prompt(
            message.sessionId,
            message.text,
            message.images,
            delivery,
            message.id,
            message.source,
            undefined,
            message.ownerAnswer,
            message.continuation,
          );
      }
      for (const message of messages)
        if (
          (!message.ownerAnswer && !message.continuation) ||
          (await this.accepted(message.sessionId, message.id))
        )
          this.markDelivered(journal, message.id);
      await this.publish(journal);
    } catch (error) {
      this.delivering.delete(first.sessionId);
      // A later checkpoint failure must not turn an accepted input into a new run.
      for (const message of messages) {
        try {
          if (await this.accepted(message.sessionId, message.id))
            this.markDelivered(journal, message.id);
        } catch {
          // Unavailable evidence leaves the original dispatch frozen.
        }
      }
      journal.state.paused = 'run_failed';
      await this.publish(journal).catch(() => undefined);
      throw error;
    } finally {
      this.delivering.delete(first.sessionId);
    }
  }
  private find(journal: InputJournal, id: string) {
    const message = allPending(journal).find((message) => message.id === id);
    if (!message)
      fail(journal.delivered.includes(id) ? 'AGENT_INPUT_DELIVERED' : 'AGENT_INPUT_NOT_FOUND');
    if (isSystemSource(message.source) || message.ownerAnswer) fail('AGENT_INPUT_NOT_FOUND');
    return message;
  }
  /** Persist a single-input cancellation alongside the queue it changes. */
  async cancel(
    sessionId: string,
    inputId: string,
    expectedRevision: number,
    requestId: string,
  ): Promise<InputCancellationRecord> {
    if (!inputId || !requestId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      fail('INVALID_ARGUMENT');
    return this.serial(sessionId, async () => {
      if (this.closed) fail('AGENT_SHUTTING_DOWN');
      const journal = await this.journal(sessionId);
      const previous = journal.cancellations?.[requestId];
      if (previous) {
        if (previous.inputId !== inputId || previous.expectedRevision !== expectedRevision)
          fail('INVALID_ARGUMENT');
        return structuredClone(previous);
      }
      const receipt = Object.values(journal.receipts).find(
        (entry) => entry.receipt.inputId === inputId,
      )?.receipt;
      const dispatchIds = this.dispatchIds(journal),
        dispatching = dispatchIds.includes(inputId);
      const isQueued = queued(journal).some((message) => message.id === inputId);
      const unknownDelivery = journal.state.pending.some(
        (entry) => entry.kind === 'queue' && entry.message.id === inputId && entry.unknownDelivery,
      );
      const retainedBatch =
        journal.batches?.[inputId] ??
        (dispatching && dispatchIds.length > 1 ? dispatchIds : undefined);
      const batchInputIds =
        retainedBatch ??
        (journal.cancelledInputs?.[inputId]
          ? []
          : receipt && !receipt.source && (dispatching || !isQueued)
            ? null
            : []);
      const taskId = journal.taskAssociations?.[inputId]?.taskId ?? null;
      const quarantined = journal.quarantinedInputs?.[inputId];
      let outcome: AgentInputCancelOutcome;
      if (journal.cancelledInputs?.[inputId]) outcome = 'already_cancelled';
      else if (journal.delivered.includes(inputId) || (await this.accepted(sessionId, inputId))) {
        if (!journal.delivered.includes(inputId)) this.markDelivered(journal, inputId);
        outcome = 'delivered';
      } else if (batchInputIds && batchInputIds.length > 1) outcome = 'batched';
      else if (taskId) outcome = 'admitted';
      // A persisted dispatch may have crossed the boundary before a crash even if
      // its transcript acknowledgement is absent. Do not turn that into a cancellation.
      else if (dispatching || unknownDelivery || quarantined) outcome = 'unknown';
      else if (steers(journal).some((message) => message.id === inputId)) outcome = 'pending_steer';
      else if (isQueued) {
        // A stale revision never removes a waiting input. Settled or frozen inputs above
        // can still return their actual state without changing another member's work.
        if ((journal.revision ?? 0) !== expectedRevision)
          throw Object.assign(new Error('AGENT_INPUT_REVISION_CONFLICT'), {
            code: 'AGENT_INPUT_REVISION_CONFLICT',
            effect: 'not_applied' as const,
          });
        removePending(journal, inputId);
        journal.cancelledInputs ??= {};
        journal.cancelledInputs[inputId] = requestId;
        outcome = 'cancelled';
      } else outcome = receipt ? 'unknown' : 'not_found';
      const result: InputCancellationRecord = {
        inputId,
        expectedRevision,
        outcome,
        revision: (journal.revision ?? 0) + 1,
        taskId,
        batchInputIds: batchInputIds ? [...batchInputIds] : null,
      };
      journal.cancellations ??= {};
      journal.cancellations[requestId] = result;
      await this.publish(journal);
      // A subsequent delivery failure does not invalidate this already-persisted cancellation.
      if (outcome === 'cancelled') await this.startNext(journal).catch(() => undefined);
      return structuredClone(result);
    });
  }
  /** Defer only an owner input still present in the loop's steering buffer. */
  async defer(sessionId: string, inputId: string, expectedRevision: number): Promise<void> {
    return this.serial(sessionId, async () => {
      if (this.closed) fail('AGENT_SHUTTING_DOWN');
      const journal = await this.journal(sessionId);
      if ((journal.revision ?? 0) !== expectedRevision) fail('AGENT_INPUT_REVISION_CONFLICT');
      const entry = journal.state.pending.find(({ message }) => message.id === inputId);
      const live = this.host.state(sessionId);
      if (
        entry?.kind !== 'steer' ||
        entry.legacyUncertain ||
        isSystemSource(entry.message.source) ||
        entry.message.ownerAnswer ||
        journal.inputRedirect ||
        journal.state.paused ||
        Object.keys(journal.migrationHolds ?? {}).length ||
        !live.running ||
        entry.message.runId !== live.runId
      )
        fail('AGENT_INPUT_NOT_AVAILABLE');
      if (!this.host.takePendingSteer?.(sessionId, inputId)) fail('AGENT_INPUT_NOT_AVAILABLE');

      // The loop can no longer consume this input. Keep it pending even if persistence fails:
      // run settlement persists the queue before dispatch, and both on-disk forms retain its ID.
      const { runId: _, ...message } = entry.message;
      removePending(journal, inputId);
      journal.state.pending.push({ kind: 'queue', message: { ...message, updatedAt: this.now() } });
      await this.publish(journal);
    });
  }
  async edit(
    sessionId: string,
    inputId: string,
    action: 'update' | 'remove' | 'move' | 'promote',
    options: {
      text?: string;
      images?: AgentImage[];
      toIndex?: number;
      expectedRevision?: number;
    } = {},
  ): Promise<AgentInputState> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId),
        message = this.find(journal, inputId);
      const pending = steers(journal).some((item) => item.id === inputId);
      if (action === 'promote' && options.expectedRevision !== undefined) {
        if ((journal.revision ?? 0) !== options.expectedRevision)
          fail('AGENT_INPUT_REVISION_CONFLICT');
        if (
          !this.host.state(sessionId).running ||
          journal.state.paused ||
          Object.keys(journal.migrationHolds ?? {}).length
        )
          fail('AGENT_INPUT_NOT_AVAILABLE');
      }
      if (
        this.dispatchIds(journal).includes(inputId) ||
        journal.state.pending.some(
          (entry) =>
            entry.kind === 'queue' && entry.message.id === inputId && entry.unknownDelivery,
        )
      )
        fail('AGENT_INPUT_OUTCOME_UNKNOWN');
      if (action === 'update') {
        const text = options.text ?? message.text,
          images = options.images ?? message.images;
        AgentSendSchema.parse({ requestId: 'validate', sessionId, mode: 'queue', text, images });
        this.host.validate(sessionId, images);
        Object.assign(message, {
          text,
          images,
          ...('updatedAt' in message ? { updatedAt: this.now() } : {}),
        });
      }
      if (action === 'remove') {
        removePending(journal, inputId);
      }
      if (action === 'move') {
        const ownerQueue = queued(journal).filter((item) => !isSystemSource(item.source));
        if (
          pending ||
          options.toIndex === undefined ||
          options.toIndex < 0 ||
          options.toIndex >= ownerQueue.length
        )
          fail('AGENT_INPUT_NOT_FOUND');
        const index = ownerQueue.findIndex((item) => item.id === inputId);
        ownerQueue.splice(index, 1);
        ownerQueue.splice(options.toIndex, 0, message as AgentQueuedInput);
        // Visible indices refer only to owner messages. Keep host deliveries in their slots.
        let next = 0;
        journal.state.pending = journal.state.pending.map((entry) =>
          entry.kind !== 'queue' || isSystemSource(entry.message.source)
            ? entry
            : { ...entry, message: ownerQueue[next++]! },
        );
      }
      if (action === 'promote') {
        const live = this.host.state(sessionId);
        if (pending) fail('AGENT_INPUT_NOT_FOUND');
        if (live.running) {
          removePending(journal, inputId);
          insertSteer(journal, { ...message, runId: live.runId });
        } else {
          removePending(journal, inputId);
          journal.state.pending.unshift({
            kind: 'queue',
            priority: true,
            message: message as AgentQueuedInput,
          });
          journal.state.paused = null;
        }
      }
      if (pending || action === 'promote')
        this.host.replaceSteers(
          sessionId,
          steers(journal).map((message) => ({
            id: message.id,
            text: message.text,
            images: message.images,
            source: message.source,
            sender: message.sender,
            ownerAnswer: message.ownerAnswer,
          })),
        );
      await this.publish(journal);
      if (
        action === 'promote' &&
        options.expectedRevision === undefined &&
        !this.host.state(sessionId).running
      )
        await this.startNext(journal);
      return this.visibleState(journal);
    });
  }
  /** Legacy pauses do not require user intervention; an unanswered question remains a gate. */
  private resumeOwnerPause(journal: InputJournal, answered: boolean): boolean {
    const stale =
      journal.state.paused !== null && (answered || journal.state.paused !== 'waiting_for_user');
    if (!stale) return false;
    journal.state.paused = null;
    return true;
  }
  /**
   * Once the recorded question is answered, wake the Session without changing other inputs.
   */
  async ownerActed(sessionId: string): Promise<void> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      if (!this.resumeOwnerPause(journal, true)) return;
      await this.publish(journal);
      await this.startNext(journal);
    });
  }
  async pause(
    sessionId: string,
    paused: AgentQueuePause | null,
    expectedRevision?: number,
    migrationId?: string,
  ): Promise<AgentInputState> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      if (expectedRevision !== undefined && (journal.revision ?? 0) !== expectedRevision)
        throw Object.assign(new Error('AGENT_INPUT_REVISION_CONFLICT'), {
          code: 'AGENT_INPUT_REVISION_CONFLICT',
          effect: 'not_applied' as const,
        });
      if (migrationId && paused) {
        journal.migrationHolds ??= {};
        if (!Object.hasOwn(journal.migrationHolds, migrationId))
          journal.migrationHolds[migrationId] = journal.state.paused;
      } else if (migrationId && Object.hasOwn(journal.migrationHolds ?? {}, migrationId)) {
        const holds = journal.migrationHolds ?? {};
        const previousPause = holds[migrationId];
        delete holds[migrationId];
        if (!Object.keys(holds).length) delete journal.migrationHolds;
        if (!Object.keys(holds).length) journal.state.paused = previousPause;
      } else if (migrationId && !paused) {
        fail('AGENT_MIGRATION_HOLD_NOT_FOUND');
      }
      if (
        (!migrationId || paused) &&
        !(paused === 'run_stopped' && journal.state.paused === 'owner')
      )
        journal.state.paused = paused;
      if (Object.keys(journal.migrationHolds ?? {}).length && !paused)
        journal.state.paused = 'owner';
      await this.publish(journal);
      if (!journal.state.paused) await this.startNext(journal);
      return this.visibleState(journal);
    });
  }
  /** Refuse a private-session reset while any source still has a pending input. */
  async resetHostDeliveries(
    sessionId: string,
    _options: { preserveAgentInputs?: boolean } = {},
  ): Promise<void> {
    return this.serial(sessionId, async () => {
      const journal = await this.journal(sessionId);
      if (this.host.state(sessionId).running) fail('AGENT_BUSY');
      if (
        Object.keys(journal.heldOwnerAnswers ?? {}).length ||
        journal.state.pending.length ||
        journal.dispatch
      )
        fail('AGENT_INPUT_PENDING');
      if (
        !journal.state.paused ||
        journal.state.paused === 'run_failed' ||
        journal.state.paused === 'run_stopped'
      )
        journal.state.paused = null;
      this.host.replaceSteers(sessionId, []);
      await this.publish(journal);
    });
  }
  delete(sessionId: string) {
    this.journals.delete(sessionId);
    this.locks.delete(sessionId);
    this.delivering.delete(sessionId);
    this.autoHolds.delete(sessionId);
  }
}
