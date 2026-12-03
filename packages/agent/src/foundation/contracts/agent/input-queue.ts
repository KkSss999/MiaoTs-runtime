// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

import { AgentImagesSchema, type AgentImage } from './image';

/**
 * What happens to a message the user sends while an agent is working.
 * This file is the source of truth.
 *
 *  - steer (插嘴): into the turn in progress, before the agent's next model call, after every
 *    tool call of the current step has returned. Nothing is stopped.
 *  - queue (排队): a new turn after this one ends, with each message retaining its
 *    own identity and sender. The Session's shared pending limit applies to all modes.
 *  - interrupt (停止并发送): stop the turn, then start a new one with this message.
 * When the agent is idle all three simply start a turn.
 */
export const AGENT_INPUT_MODES = ['steer', 'queue', 'interrupt'] as const;

export type AgentInputMode = (typeof AGENT_INPUT_MODES)[number];

const identifier = z.string().min(1).max(200);

const text = z.string().max(20000);

/**
 * Who a message in a session's queue came from. One channel carries every direction:
 * user -> Miao (`owner`), Miao -> Miao (`host`), and Miao -> Miao (`agent`).
 * An `agent` message always names its sender, so the recipient and the transcript can
 * identify the sender. Historic role labels remain readable for saved messages.
 */
export const AGENT_MESSAGE_ROLES = ['agent', 'manager', 'store', 'temporary'] as const;

export const AgentMessageSenderSchema = z
  .object({
    role: z.enum(AGENT_MESSAGE_ROLES),
    agentId: identifier,
    sessionId: identifier,
    taskId: identifier.nullable(),
    /** Temporary Miao identity is stable across its individual work Tasks. */
    childId: identifier.optional(),
    parentId: identifier.optional(),
    label: z.string().min(1).max(80),
  })
  .strict();

export type AgentMessageSender = z.infer<typeof AgentMessageSenderSchema>;

/** Bound by the trusted Host authentication adapter, never by model-supplied input. */
export const AgentHostSenderSchema = z
  .object({
    kind: z.literal('host'),
    hostId: identifier.refine((value) => value.trim().length > 0),
    label: z
      .string()
      .min(1)
      .max(80)
      .refine((value) => value.trim().length > 0),
  })
  .strict();
export type AgentHostSender = z.infer<typeof AgentHostSenderSchema>;
export type AgentInputSender = AgentMessageSender | AgentHostSender;
export function isAgentMessageSender(
  sender: AgentInputSender | undefined,
): sender is AgentMessageSender {
  return sender != null && 'agentId' in sender;
}

export type AgentMessageSource = 'owner' | 'host' | 'agent';

/** A trusted runtime association, never supplied through the public input payload. */
export interface AgentOwnerAnswer {
  kind: 'owner-answer';
  requestId: string;
  toolCallId: string;
}

/** A Host-authorized input that continues one exact existing Task. */
export interface AgentInputContinuation {
  taskId: string;
  correlationId: string;
  requestId: string;
}

export const AgentSendSchema = z
  .object({
    /** Idempotency: the same requestId returns the same receipt and never sends twice. */
    requestId: identifier,
    sessionId: identifier,
    mode: z.enum(AGENT_INPUT_MODES),
    text,
    images: AgentImagesSchema.default([]),
    /**
     * interrupt only: the user confirmed stopping while a platform write is in flight.
     * Without it, such an interrupt fails with AGENT_WRITE_IN_PROGRESS.
     */
    confirmWrite: z.boolean().default(false),
  })
  .strict()
  .refine((value) => value.text.trim().length > 0 || value.images.length > 0, 'Empty message.');

export type AgentSendInput = z.input<typeof AgentSendSchema>;

/** Why a message did not go the way it was sent. */
export type AgentInputRedirect =
  /** The turn ended before the steer could be delivered. */
  | 'run_ended'
  /** The agent was idle; it started a turn. */
  | 'idle';

export interface AgentSendReceipt {
  inputId: string;
  sessionId: string;
  /** What was asked for. */
  requested: AgentInputMode;
  /** What actually happened. */
  applied: AgentInputMode | 'prompt';
  redirect: AgentInputRedirect | null;
  /** Absent only in older persisted receipts. */
  source?: AgentMessageSource;
  sender?: AgentInputSender;
}

/** A message waiting in a session's queue. Kept by the host across restarts. */
export interface AgentQueuedInput {
  id: string;
  sessionId: string;
  text: string;
  images: AgentImage[];
  source?: AgentMessageSource;
  /** Agent sender or authenticated Host sender; legacy Host notices may omit it. */
  sender?: AgentInputSender;
  ownerAnswer?: AgentOwnerAnswer;
  continuation?: AgentInputContinuation;
  /** A pending input may not be moved to another Session. */
  exactSession?: true;
  createdAt: number;
  updatedAt: number;
  /** Delivery may have occurred when a legacy steer was recovered without a receipt. */
  deliveryState?: 'pending' | 'unknown';
}

/** A steer sent but not yet seen by the agent. */
export interface AgentPendingSteer {
  id: string;
  sessionId: string;
  text: string;
  images: AgentImage[];
  source?: AgentMessageSource;
  sender?: AgentInputSender;
  ownerAnswer?: AgentOwnerAnswer;
  exactSession?: true;
  createdAt: number;
  /** The run it was sent into. */
  runId: string | null;
}

export type AgentQueuePause =
  /** The turn failed or was stopped; the user decides whether the queue goes on. */
  | 'run_failed'
  | 'run_stopped'
  /** The agent asked the user something and waits for the answer. */
  | 'waiting_for_user'
  /** The user paused it. */
  | 'owner';

export interface AgentInputState {
  sessionId: string;
  queue: AgentQueuedInput[];
  pendingSteers: AgentPendingSteer[];
  paused: AgentQueuePause | null;
  /** True while a platform write (a browser write) is in flight. */
  writeInFlight: boolean;
}

/** `pendingSteers` is retained for older consumers; admission uses the shared queue limit. */
export const AGENT_INPUT_LIMITS = { batch: 5 } as const;
