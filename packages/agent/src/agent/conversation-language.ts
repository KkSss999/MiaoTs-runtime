import { parseMiaoNotice } from '../foundation/contracts';
import type { AgentMessage } from '../core';

const HAS_HAN = /\p{Script=Han}/u;
const EXPLICIT_ENGLISH =
  /(?:请|用|以|翻译|译成).{0,12}(?:英文|英语)|\b(?:reply|answer|respond|write|translate).{0,24}\b(?:in|to|into)\s+English\b/i;

export function textOf(message: AgentMessage): string {
  if (message.role !== 'user') return '';
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join(' ');
}

/** Short acknowledgements and URLs retain the language established by recent user turns. */
export function prefersChineseResponse(current: string, history: readonly AgentMessage[]): boolean {
  if (EXPLICIT_ENGLISH.test(current)) return false;
  if (HAS_HAN.test(current)) return true;
  const recentUserTurns = history.filter((message) => message.role === 'user').slice(-6);
  return recentUserTurns.some((message) => HAS_HAN.test(textOf(message)));
}

export type ConversationLanguage = 'zh' | 'en';
export function conversationLanguage(
  current: string,
  previous?: ConversationLanguage,
): ConversationLanguage | undefined {
  if (EXPLICIT_ENGLISH.test(current)) return 'en';
  if (HAS_HAN.test(current)) return 'zh';
  return previous;
}
export function restoredConversationLanguage(
  history: readonly AgentMessage[],
): ConversationLanguage | undefined {
  let language: ConversationLanguage | undefined;
  for (const message of history) {
    const text = textOf(message);
    // Host notices do not establish a user's language.
    if (parseMiaoNotice(text) === null) language = conversationLanguage(text, language);
  }
  return language;
}
