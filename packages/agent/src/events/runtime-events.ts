import type { MiaoAgentEvent } from '../foundation/contracts/index';

export type MiaoAgentEventListener = (event: MiaoAgentEvent) => void;

/** Typed emitter for the Miao agent event stream. */
export class MiaoAgentEventBus {
  private readonly listeners = new Set<MiaoAgentEventListener>();
  private enricher?: (event: MiaoAgentEvent) => MiaoAgentEvent;

  setEnricher(enricher: (event: MiaoAgentEvent) => MiaoAgentEvent): void {
    this.enricher = enricher;
  }

  emit(event: MiaoAgentEvent): void {
    event = this.enricher?.(event) ?? event;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* a broken listener must never break the runtime */
      }
    }
  }

  subscribe(listener: MiaoAgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear(): void {
    this.listeners.clear();
  }
}
