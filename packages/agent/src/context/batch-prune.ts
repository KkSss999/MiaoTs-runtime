import type { AgentMessage } from '../core';
import { transcriptHash } from './projection';

/** A host-selected tool result whose older successful observations may be replaced. */
export interface ObservationPrunePolicy {
  toolName: string;
  keep: number;
  notice: string;
}

export class BatchContextPruner {
  private replacements = new Map<number, { sourceHash: string; message: AgentMessage }>();
  private replacement(message: AgentMessage, index: number): AgentMessage | undefined {
    const saved = this.replacements.get(index);
    if (!saved) return undefined;
    if (saved.sourceHash !== transcriptHash([message])) {
      this.replacements.delete(index);
      return undefined;
    }
    return saved.message;
  }
  private replace(message: AgentMessage, index: number, replacement: AgentMessage): void {
    this.replacements.set(index, { sourceHash: transcriptHash([message]), message: replacement });
  }
  private nextAt?: number;
  reset(): void {
    this.replacements.clear();
    this.nextAt = undefined;
  }
  snapshot(messages: readonly AgentMessage[]): {
    replacements: Array<{ index: number; message: AgentMessage }>;
    nextPruneAt?: number;
  } {
    return {
      replacements: messages.flatMap((message, index) => {
        const replacement = this.replacement(message, index);
        return replacement ? [{ index, message: structuredClone(replacement) }] : [];
      }),
      ...(this.nextAt !== undefined ? { nextPruneAt: this.nextAt } : {}),
    };
  }
  restore(
    messages: readonly AgentMessage[],
    entries: Array<{ index: number; message: AgentMessage }>,
    nextAt?: number,
  ): void {
    this.reset();
    for (const entry of entries) this.replace(messages[entry.index]!, entry.index, entry.message);
    this.nextAt = nextAt;
  }
  project(messages: readonly AgentMessage[]): AgentMessage[] {
    return messages.map((message, index) => this.replacement(message, index) ?? message);
  }
  prune(
    messages: readonly AgentMessage[],
    policy: ObservationPrunePolicy | undefined,
    keepImages = 2,
    offset = 0,
  ): { observations: number; images: number } {
    const observations = policy
      ? messages
          .map((message, index) => ({ message, position: index + offset }))
          .filter(
            ({ message, position }) =>
              message.role === 'toolResult' &&
              message.toolName === policy.toolName &&
              !message.isError &&
              !(
                message.details &&
                typeof message.details === 'object' &&
                ('receipt' in message.details ||
                  'atomicReceipt' in message.details ||
                  'effect' in message.details)
              ) &&
              !this.replacement(message, position),
          )
      : [];
    let elided = 0;
    for (const { message, position } of observations.slice(
      0,
      Math.max(0, observations.length - Math.max(0, policy?.keep ?? 0)),
    )) {
      this.replace(message, position, {
        ...message,
        content: [{ type: 'text', text: policy!.notice }],
        details: { elided: true },
      } as AgentMessage);
      elided++;
    }
    if (keepImages === Infinity) return { observations: elided, images: 0 };
    const images: Array<{
      message: AgentMessage;
      position: number;
      index: number;
      ordinal: number;
    }> = [];
    let ordinal = 0;
    for (const [at, message] of messages.entries()) {
      const position = at + offset;
      const projected = this.replacement(message, position) ?? message;
      if (!('content' in message) || typeof message.content === 'string') continue;
      message.content.forEach((part, index) => {
        if (part.type !== 'image') return;
        ordinal++;
        if (
          'content' in projected &&
          typeof projected.content !== 'string' &&
          projected.content[index]?.type === 'image'
        )
          images.push({ message, position, index, ordinal });
      });
    }
    const old = images.slice(0, Math.max(0, images.length - keepImages));
    for (const { message, position, index, ordinal: number } of old) {
      const projected = this.replacement(message, position) ?? message;
      if (!('content' in projected) || typeof projected.content === 'string') continue;
      const text = projected.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join(' ');
      const metadata =
        message.role === 'toolResult' && message.details && typeof message.details === 'object'
          ? (message.details as { url?: string; title?: string; tabId?: string })
          : {};
      const description = `${message.role === 'toolResult' ? message.toolName : 'user'} image #${number}; url=${metadata.url?.slice(0, 512) ?? '-'}; title=${metadata.title?.slice(0, 128) ?? '-'}; ${text.slice(0, 240)}`;
      const image = projected.content[index];
      const recovery =
        image && typeof image !== 'string' && image.type === 'image' ? image.reference : undefined;
      const content = projected.content.map((part, at) =>
        at === index
          ? {
              type: 'text' as const,
              text: `[image placeholder: ${description}; original image is outside this context projection${recovery ? `; recover with context_result_read id=${JSON.stringify(recovery)} kind="image"` : ''}]`,
            }
          : part,
      );
      this.replace(message, position, { ...projected, content } as AgentMessage);
    }
    return { observations: elided, images: old.length };
  }
  shouldPrune(tokens: number, threshold: number): boolean {
    return tokens > Math.max(threshold, this.nextAt ?? threshold);
  }
  didPrune(tokensAfter: number, threshold: number): void {
    // Require new growth after a batch, even if a single huge turn remains above budget.
    this.nextAt = Math.max(threshold, tokensAfter + Math.max(1, threshold * 0.2));
  }
}
