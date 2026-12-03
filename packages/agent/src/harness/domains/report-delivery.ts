import type { HarnessDelivery } from '../../foundation/contracts/index';
import type {
  EnqueueHarnessDeliveryInput,
  HarnessDeliveryAuthority,
  HarnessDeliveryIdFactory,
  PendingHarnessDeliveryFilter,
} from '../authority';
export type {
  EnqueueHarnessDeliveryInput,
  HarnessDeliveryIdFactory,
  PendingHarnessDeliveryFilter,
} from '../authority';
import { allHarnessRecords, HarnessConflictError, type HarnessStore } from '../store';

/**
 * Durable outbox for explicitly addressed report notifications. Enqueueing
 * only records intent; the host marks delivered after the recipient Session
 * has accepted and persisted the message.
 */
export class HarnessReportDelivery implements HarnessDeliveryAuthority {
  constructor(
    private readonly store: HarnessStore,
    private readonly now: () => number = Date.now,
    private readonly idFactory: HarnessDeliveryIdFactory = deterministicDeliveryId,
  ) {}

  enqueue(input: EnqueueHarnessDeliveryInput): HarnessDelivery {
    const id = this.idFactory(input.reportId, input.recipientAgentId);
    const existing = this.store.get('delivery', id);
    if (existing) return existing;

    const timestamp = this.now();
    const record: HarnessDelivery = {
      ...input.binding,
      agentId: input.recipientAgentId,
      storeId: null,
      id,
      revision: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      kind: 'delivery',
      taskId: input.taskId ?? null,
      reportId: input.reportId,
      recipientAgentId: input.recipientAgentId,
      text: input.text,
      status: 'queued',
      attempts: 0,
      error: null,
    };

    try {
      this.store.put(record, null);
      return record;
    } catch (error) {
      // Another writer may have enqueued the same report-recipient pair.
      if (!(error instanceof HarnessConflictError)) throw error;
      const raced = this.store.get('delivery', id);
      if (raced) return raced;
      throw error;
    }
  }

  /** Claim once via revision CAS. A crashed sender is made claimable by recover(). */
  claim(id: string): HarnessDelivery | null {
    try {
      return this.store.transaction(() => {
        const current = this.store.get('delivery', id);
        if (!current || (current.status !== 'queued' && current.status !== 'failed')) return null;
        const next: HarnessDelivery = {
          ...current,
          revision: current.revision + 1,
          updatedAt: this.now(),
          status: 'sending',
          attempts: current.attempts + 1,
          error: null,
        };
        this.store.put(next, current.revision);
        return next;
      });
    } catch (error) {
      if (error instanceof HarnessConflictError) return null;
      throw error;
    }
  }

  /** Call only after the host confirms acceptance and persistence in the target Session. */
  delivered(id: string): void {
    this.transitionSending(id, { status: 'delivered', error: null });
  }

  failed(id: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.transitionSending(id, { status: 'failed', error: detail.slice(0, 2000) });
  }

  /** Queued and failed records are available for a sender to process. */
  pending(filter: PendingHarnessDeliveryFilter = {}): HarnessDelivery[] {
    return allHarnessRecords(this.store, 'delivery', filter).filter(
      (record) => record.status === 'queued' || record.status === 'failed',
    );
  }

  /** Recover interrupted sends after process restart. */
  recover(): number {
    let recovered = 0;
    for (const current of allHarnessRecords(this.store, 'delivery', { status: 'sending' })) {
      const next: HarnessDelivery = {
        ...current,
        revision: current.revision + 1,
        updatedAt: this.now(),
        status: 'queued',
        error: null,
      };
      try {
        this.store.put(next, current.revision);
        recovered += 1;
      } catch (error) {
        if (!(error instanceof HarnessConflictError)) throw error;
      }
    }
    return recovered;
  }

  private transitionSending(id: string, patch: Pick<HarnessDelivery, 'status' | 'error'>): void {
    try {
      this.store.transaction(() => {
        const current = this.store.get('delivery', id);
        if (!current || current.status !== 'sending') return;
        this.store.put(
          {
            ...current,
            ...patch,
            revision: current.revision + 1,
            updatedAt: this.now(),
          },
          current.revision,
        );
      });
    } catch (error) {
      if (!(error instanceof HarnessConflictError)) throw error;
    }
  }
}

/** Injected ID factories must be deterministic for report-recipient pairs. */
export function deterministicDeliveryId(reportId: string, recipientAgentId: string): string {
  return `delivery:${reportId.length}:${reportId}:${recipientAgentId.length}:${recipientAgentId}`;
}
