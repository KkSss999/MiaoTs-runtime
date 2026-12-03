import { contextHash } from './fingerprint';
import type { AgentMessage } from '../core';

const HEADER =
  '<miao-notice>\nContext snapshot: use this version in place of any earlier snapshot with the same name.\n';
const OLD_HEADER = '<miao-notice>\n上下文快照：以此为准，取代之前的同名快照。\n';
const LEGACY_HEADER = OLD_HEADER.replace('<miao-notice>', '<ridge-notice>');
function canonicalNotice(text: string): string {
  if (text.startsWith(LEGACY_HEADER))
    return HEADER + text.slice(LEGACY_HEADER.length).replace(/<\/ridge-notice>$/, '</miao-notice>');
  return text.startsWith(OLD_HEADER) ? HEADER + text.slice(OLD_HEADER.length) : text;
}
export function contextNotice(body: string): string {
  return `${HEADER}${body}\n</miao-notice>`;
}
export function messageText(message: AgentMessage): string {
  if (!('content' in message)) return '';
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
}
/** Compare the latest snapshot, not any matching older snapshot (A -> B -> A). */
export function needsContextNotice(messages: readonly AgentMessage[], notice: string): boolean {
  const latest = [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === 'user' &&
        [HEADER, OLD_HEADER, LEGACY_HEADER].some((header) =>
          messageText(message).startsWith(header),
        ),
    );
  return !latest || contextHash(canonicalNotice(messageText(latest))) !== contextHash(notice);
}
