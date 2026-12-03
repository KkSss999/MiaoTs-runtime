// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

/**
 * Two things Miao adds to a conversation that are neither the user nor
 * the model speaking:
 *
 * - A Miao notice: the host tells the Agent something happened (onboarding
 *   finished, a page needs a login). It is sent as a user turn, so the
 *   model answers it at once, but it is shown as Miao's line, not as "You".
 * - An ask: the Agent's `ask_user` tool shows the user a card with buttons
 *   in the chat and waits until one is pressed.
 */

const NOTICE_OPEN = '<miao-notice>';

const NOTICE_CLOSE = '</miao-notice>';

/** Wrap host-written text as a Miao notice, the form the model is told to expect. */
export function miaoNotice(text: string): string {
  return `${NOTICE_OPEN}\n${text.trim()}\n${NOTICE_CLOSE}`;
}

/** The notice's text when `text` is a Miao notice, otherwise null. */
export function parseMiaoNotice(text: string): string | null {
  const trimmed = text.trim();
  for (const [open, close] of [
    [NOTICE_OPEN, NOTICE_CLOSE],
    ['<ridge-notice>', '</ridge-notice>'],
  ]) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close))
      return trimmed.slice(open.length, trimmed.length - close.length).trim();
  }
  return null;
}

export const ASK_USER_TOOL = 'ask_user';

export const ASK_MAX_OPTIONS = 4;

export type MiaoAskState = 'pending' | 'answered' | 'expired' | 'cancelled';

/** An `ask_user` card, as the conversation shows it. */
export interface MiaoAsk {
  /** The tool call id: the card's identity, and what an answer names. */
  id: string;
  question: string;
  options: string[];
  state: MiaoAskState;
  answer?: string;
  allowCustomAnswer?: boolean;
  /** True when a persistent OwnerRequest is the authoritative state source. */
  durable?: boolean;
}

/** An ask the runtime is waiting on right now. */
export interface MiaoPendingAsk {
  /** Durable task identity; store conversations may be reused by different goals. */
  taskId?: string;
  executionId?: string;
  id: string;
  sessionId: string;
  question: string;
  options: string[];
  askedAt: number;
  /** Opaque persisted extension data is retained without framework business semantics. */
  [extension: string]: unknown;
}

/** Read an `ask_user` call's arguments, tolerating what a model might send. */
export function askFromArgs(
  id: string,
  args: unknown,
): Pick<MiaoAsk, 'id' | 'question' | 'options' | 'allowCustomAnswer'> {
  const record = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const question = typeof record.question === 'string' ? record.question.trim().slice(0, 600) : '';
  const options = Array.isArray(record.options)
    ? record.options
        .filter(
          (option): option is string => typeof option === 'string' && option.trim().length > 0,
        )
        .map((option) => option.trim().slice(0, 40))
        .slice(0, ASK_MAX_OPTIONS)
    : [];
  return { id, question, options, allowCustomAnswer: record.allowCustomAnswer !== false };
}

export const AnswerAskSchema = z
  .object({
    sessionId: z.string().min(1),
    askId: z.string().min(1),
    answer: z.string().trim().min(1).max(4000),
  })
  .strict();
