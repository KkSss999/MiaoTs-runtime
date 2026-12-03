// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { MiaoWorkflowStep } from './workflow';

import type { InlineResultRef } from './inline-result';

import type { AgentId, AgentSessionId, AgentRunId } from './ids';

import type { MiaoAgentError } from './errors';

import type { MiaoModelConfig } from './model';

import type { MiaoSessionUsage } from './usage';

import type { AgentImage } from './image';

import type { MiaoAsk } from './ask';

export type MiaoAgentStatus = 'idle' | 'thinking' | 'tool' | 'aborting' | 'error';

export interface MiaoCompactionPressure {
  contextWindow: number;
  triggerTokens: number | null;
  requestTokensBefore: number;
  requestTokensAfter?: number;
  maxOutputTokens: number;
  keepRecentTokens: number;
}

/**
 * What context management has done to this session.
 *
 * Reported on every turn so the UI can show that history was folded away rather
 * than silently dropped.
 */
export interface MiaoContextState {
  /** Summarization passes that replaced earlier history. */
  compactions: number;
  /** Host-selected observations shortened in the most recent transform. */
  elidedObservations: number;
  /** Messages replaced by the summary in the most recent compaction. */
  summarizedMessages: number;
  /** Estimated context tokens before / after the most recent compaction. */
  tokensBefore: number;
  tokensAfter: number;
  /** True while a summary stands in for earlier history. */
  summarized: boolean;
  /** Location of the most recent compaction in the uncompacted provider transcript. */
  lastCompaction?: MiaoCompactionMarker;
}

export interface MiaoCompactionMarker {
  /** First provider transcript message left outside the summary. */
  boundaryMessageIndex: number;
  at: number;
  requested: boolean;
  tokensBefore: number;
  tokensAfter: number;
  summarizedMessages: number;
  elidedObservations: number;
}

export interface MiaoAgentState {
  sessionId: AgentSessionId;
  status: MiaoAgentStatus;
  model: MiaoModelConfig;
  activeTool?: string;
  runId?: AgentRunId;
  error?: MiaoAgentError;
  /** Token/cost accounting. Absent until the first turn reports usage. */
  usage?: MiaoSessionUsage;
  /** Context-management accounting. Absent until the first transform runs. */
  context?: MiaoContextState;
  updatedAt: number;
}

export interface MiaoAgentSession {
  id: AgentSessionId;
  /** Null only for a legacy session that has not been explicitly assigned. */
  agentId: AgentId | null;
  workspaceId: string;
  model: MiaoModelConfig;
  title?: string;
  createdAt: number;
  updatedAt: number;
}

export type MiaoAgentEntityKind = 'manager' | 'worker';

export type MiaoAgentEntityStatus = 'active' | 'paused';

/** Durable Dock identity. Session titles and status never define this entity. */
export interface MiaoAgentEntity {
  id: AgentId;
  workspaceId: string;
  kind: MiaoAgentEntityKind;
  parentAgentId: AgentId | null;
  /** The Store a worker serves. Null for the manager; every worker has one. */
  storeId: string | null;
  name: string;
  status: MiaoAgentEntityStatus;
  createdAt: number;
  updatedAt: number;
}

/**
 * A skill, as the Renderer lists it.
 *
 * A projection, and the omission is the point: the instructions are not here. The
 * list exists so a person can see what the Agent is able to load, and shipping the
 * text would put several thousand tokens into an IPC payload that renders a name
 * and one line.
 */
export interface MiaoSkillInfo {
  id: string;
  name: string;
  description: string;
}

/**
 * One turn of a session's conversation, as the Renderer shows it.
 *
 * A projection, not the stored message. What is persisted is the native provider
 * transcript — assistant turns interleaved with tool calls and their results,
 * thinking blocks, and the raw provider payload — and the framework contracts must
 * not depend on that vocabulary. This is the part a person reads: who said
 * what.
 *
 * A user turn carries the elapsed time for its run. Assistant workflow rows
 * follow it in transcript order, grouped until the model emits prose.
 *
 * `notice` is a Miao notice (see `miaoNotice`): a turn the host started,
 * shown as Miao's line rather than the user's. An assistant entry with
 * `ask` is an `ask_user` card.
 */
export interface MiaoConversationMessage {
  role: 'user' | 'assistant' | 'notice';
  text: string;
  /** Original message timestamp in epoch milliseconds; absent only in legacy records. */
  sentAt?: number;
  /** User images projected from the stored provider transcript. */
  images?: AgentImage[];
  /** Host-owned immutable results; fetch full content by ID and revision. */
  inlineResults?: InlineResultRef[];
  /** User messages: sent into a running turn (插话), or started from the queue. Absent for an ordinary turn. */
  delivery?: 'steer' | 'queue';
  source?: 'owner' | 'host' | 'agent';
  sender?: import('./input-queue').AgentInputSender;
  ownerAnswer?: import('./input-queue').AgentOwnerAnswer;
  inputId?: string;
  /** The Agent's question to the user, with the buttons it offered. */
  ask?: MiaoAsk;
  /** Consecutive tool calls in the Agent stream, at the position they were executed. */
  workflow?: MiaoWorkflowStep[];
  /** Elapsed time for the Agent run, attached to its user message. */
  workflowDurationMs?: number;
  /** Provider transcript span used to place durable timeline markers. */
  transcriptStartIndex?: number;
  transcriptEndIndex?: number;
}

/**
 * A session and its conversation, as `sessions.restore` returns them.
 *
 * Together because restoring is what makes the conversation readable: the
 * runtime has already loaded the transcript by the time it can answer, so
 * returning only the record would mean reading and decompressing the same blob
 * a second time to get the part the caller actually wanted.
 */
export interface MiaoRestoredSession {
  state?: MiaoAgentState;
  session: MiaoAgentSession;
  messages: MiaoConversationMessage[];
  context?: MiaoContextState;
}

/** Saved display data; the execution context has an independent readiness boundary. */
export interface MiaoConversationPage {
  session: MiaoAgentSession | null;
  state?: MiaoAgentState;
  messages: MiaoConversationMessage[];
  revision: string;
  start: number;
  total: number;
  reports?: import('./run').MiaoRunReport[];
}
