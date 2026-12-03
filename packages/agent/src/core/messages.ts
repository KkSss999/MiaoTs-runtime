import type { Message } from '../foundation/contracts/model-protocol';
import type { AgentMessage, CompactionSummaryMessage } from './protocol';

export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
};
export const COMPACTION_SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
export const COMPACTION_SUMMARY_SUFFIX = '\n</summary>';
export const BRANCH_SUMMARY_PREFIX =
  'The following is a summary of a branch that this conversation came back from:\n\n<summary>\n';
export const BRANCH_SUMMARY_SUFFIX = '</summary>';

export function createCompactionSummaryMessage(
  summary: string,
  tokensBefore: number,
  timestamp: string | number,
): CompactionSummaryMessage {
  return {
    role: 'compactionSummary',
    summary,
    tokensBefore,
    timestamp: typeof timestamp === 'number' ? timestamp : Date.parse(timestamp),
  };
}

export function isUnconfirmedOwnerAnswer(message: AgentMessage): boolean {
  return (
    message.role === 'user' &&
    'miaoOwnerAnswer' in message &&
    'miaoOwnerAnswerCheckpoint' in message &&
    message.miaoOwnerAnswerCheckpoint === 'unconfirmed'
  );
}

/** Historical transcript records remain readable; only provider-visible messages are projected. */
export function convertToLlm(messages: readonly AgentMessage[]): Message[] {
  return messages.flatMap((message): Message[] => {
    if (isUnconfirmedOwnerAnswer(message)) return [];
    if (
      message.role === 'user' &&
      'miaoInputQuarantined' in message &&
      message.miaoInputQuarantined === true
    )
      return [];
    // A failed stream may contain a partially generated tool call. It was never
    // dispatched and must not be sent back as an unpaired provider tool call.
    if (
      message.role === 'assistant' &&
      (message.stopReason === 'error' || message.stopReason === 'aborted')
    )
      return [];
    if (message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult')
      return [message];
    if (message.role === 'compactionSummary' || message.role === 'branchSummary')
      return [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                message.role === 'compactionSummary'
                  ? COMPACTION_SUMMARY_PREFIX + message.summary + COMPACTION_SUMMARY_SUFFIX
                  : BRANCH_SUMMARY_PREFIX + message.summary + BRANCH_SUMMARY_SUFFIX,
            },
          ],
          timestamp: message.timestamp,
        },
      ];
    if (message.role === 'custom')
      return [
        {
          role: 'user',
          content:
            typeof message.content === 'string'
              ? [{ type: 'text', text: message.content }]
              : message.content,
          timestamp: message.timestamp,
        },
      ];
    if (message.excludeFromContext) return [];
    let text = `Ran \`${message.command}\`\n`;
    text += message.output ? `\`\`\`\n${message.output}\n\`\`\`` : '(no output)';
    if (message.cancelled) text += '\n\n(command cancelled)';
    else if (message.exitCode !== undefined && message.exitCode !== null && message.exitCode !== 0)
      text += `\n\nCommand exited with code ${message.exitCode}`;
    if (message.truncated && message.fullOutputPath)
      text += `\n\n[Output truncated. Full output: ${message.fullOutputPath}]`;
    return [{ role: 'user', content: [{ type: 'text', text }], timestamp: message.timestamp }];
  });
}

/** A conservative estimate for pruning, never the authoritative model tokenizer or usage. */
export function estimateTokens(message: AgentMessage): number {
  if (message.role === 'compactionSummary' || message.role === 'branchSummary')
    return Math.ceil(message.summary.length / 4);
  if (message.role === 'bashExecution')
    return Math.ceil((message.command.length + message.output.length) / 4);
  let text = '',
    images = 0;
  for (const projected of convertToLlm([message])) {
    if (typeof projected.content === 'string') text += projected.content;
    else
      for (const part of projected.content) {
        if (part.type === 'image') images++;
        else if (part.type === 'text') text += part.text;
        else if (part.type === 'thinking') text += part.thinking;
        else text += part.name + JSON.stringify(part.arguments);
      }
  }
  return Math.ceil(text.length / 4) + images * 1200;
}

export function estimateContextTokens(messages: readonly AgentMessage[]): {
  tokens: number;
  usageTokens: number;
  trailingTokens: number;
  lastUsageIndex: number | null;
} {
  let lastUsageIndex: number | null = null,
    usageTokens = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || ['error', 'aborted'].includes(message.stopReason)) continue;
    const usage = message.usage;
    if (!usage) continue;
    const measured =
      Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
        ? usage.totalTokens
        : [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(Number.isFinite)
          ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite
          : 0;
    if (measured <= 0) continue;
    usageTokens = measured;
    lastUsageIndex = index;
    break;
  }
  const trailingTokens = messages
    .slice(lastUsageIndex === null ? 0 : lastUsageIndex + 1)
    .reduce((sum, message) => sum + estimateTokens(message), 0);
  return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex };
}
