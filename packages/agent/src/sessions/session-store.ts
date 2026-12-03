import type { SessionDisplay } from './session-display-store';
import type { StoredInlineResult } from '../results/inline-result';
import type { InputJournal } from '../runtime/input-queue';
import type { AgentMessage } from '../core';
import type { ContextProjection } from '../context/projection';
import {
  isAgentErrorCode,
  safeAgentError,
  type AgentErrorCode,
  type MiaoConversationPage,
  type MiaoAgentSession,
  type MiaoContextState,
  type MiaoSessionUsage,
  type MiaoWorkflowRun,
  type MiaoWorkflowStep,
} from '../foundation/contracts/index';

export interface AgentTranscriptTerminalError {
  runId: string;
  code: AgentErrorCode;
  message: string;
}

/** Ignore invalid legacy/corrupt terminal metadata and canonicalize its message from code. */
export function canonicalizeAgentTerminalError(
  value: unknown,
): AgentTranscriptTerminalError | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { runId?: unknown; code?: unknown };
  if (
    typeof candidate.runId !== 'string' ||
    candidate.runId.length < 1 ||
    candidate.runId.length > 200 ||
    candidate.runId.trim() !== candidate.runId ||
    !isAgentErrorCode(candidate.code)
  )
    return undefined;
  return { runId: candidate.runId, ...safeAgentError(candidate.code) };
}

/**
 * A session's conversation, as persisted.
 *
 * `messages` is the full provider transcript. Compaction only ever rewrites the
 * *projection* sent to the model, so this is the uncompacted history.
 */
export interface AgentTranscript {
  sessionId: string;
  messages: AgentMessage[];
  /** Raw message index where the model's current context begins; older messages remain visible. */
  contextStartIndex?: number;
  /** Earlier transcript entries stay archived but are omitted from conversation UI. */
  displayStartIndex?: number;
  /** Accounting at the time of the last save, for the session list. */
  usage?: MiaoSessionUsage;
  context?: MiaoContextState;
  projection?: ContextProjection | import('../context/context-service').ContextServiceSnapshot;
  /** Exact user-visible tool states, durations and audit details for history. */
  workflow?: MiaoWorkflowStep[];
  /** Exact start/end timing for every completed Agent run. */
  workflowRuns?: MiaoWorkflowRun[];
  /** Safe terminal failure for the last run; never stores provider details. */
  terminalError?: AgentTranscriptTerminalError;
  updatedAt: number;
  display?: SessionDisplay;
}

/**
 * Persistence boundary for agent sessions.
 *
 * Sessions are stored as a small unconditionally-readable row (so a list renders
 * without touching the transcript) plus the transcript itself.
 */
export interface AgentSessionStore {
  /** True only when session transcripts and projections survive process restart. */
  readonly durableTranscripts?: boolean;
  /** True only when input journal saves are atomic, committed before return, and survive restart. */
  readonly durableInputJournal?: boolean;
  saveInlineResult(result: StoredInlineResult): Promise<StoredInlineResult>;
  listInlineResults(sessionId: string): Promise<StoredInlineResult[]>;
  saveInputJournal?(sessionId: string, journal: InputJournal): Promise<void>;
  loadInputJournal?(sessionId: string): Promise<InputJournal | undefined>;
  /** Atomically compare-and-swap both journals during a Session input transfer. */
  transferInputJournals?(input: AgentInputJournalTransfer): Promise<void>;
  load(id: string): Promise<MiaoAgentSession | undefined>;
  save(session: MiaoAgentSession): Promise<void>;
  /** Atomic identity-bound compare-and-swap; absent means model selection is unavailable. */
  updateModel?(input: {
    sessionId: string;
    workspaceId: string;
    agentId: string | null;
    expectedRevision: number;
    model: MiaoAgentSession['model'];
    updatedAt: number;
  }): Promise<MiaoAgentSession>;
  renameSession(sessionId: string, title: string): Promise<MiaoAgentSession>;
  delete(id: string): Promise<void>;
  list(): Promise<MiaoAgentSession[]>;
  listByAgent(agentId: string): Promise<MiaoAgentSession[]>;
  /** Optional synchronous unit of work for a colocated in-memory identity repository. */
  deleteByAgentSync?(agentId: string): string[];

  /** Persist a conversation. Replaces any previous transcript for the session. */
  readConversation?(
    sessionId: string,
    workspaceId: string,
    before?: number,
    revision?: string,
  ): MiaoConversationPage | null;
  saveConversation?(display: SessionDisplay, sourceAt: number): void;
  /** Freeze provider messages synchronously; the returned writer commits them with
   * the corresponding display and metadata once projection finishes. */
  captureTranscriptMessages?(
    sessionId: string,
    messages: AgentTranscript['messages'],
  ): (metadata: Omit<AgentTranscript, 'messages' | 'sessionId'>) => Promise<void>;
  saveTranscript(transcript: AgentTranscript): Promise<void>;
  loadTranscript(id: string): Promise<AgentTranscript | undefined>;
  /** Read just one range from the saved transcript. Undefined allows a legacy store to fall back. */
  readTranscriptRange?(
    id: string,
    range: { from?: number; before?: number; limit: number },
  ): Promise<{ start: number; total: number; messages: AgentTranscript['messages'] } | undefined>;
  revision?(id: string): Promise<number>;
  /** Sessions that have a stored transcript, newest first. */
  listTranscripts(): Promise<AgentTranscriptSummary[]>;
}

export interface AgentInputJournalTransfer {
  readonly sourceSessionId: string;
  readonly expectedSourceRevision: number;
  readonly sourceJournal: InputJournal;
  readonly targetSessionId: string;
  readonly expectedTargetRevision: number;
  readonly targetJournal: InputJournal;
}

/** List-row view of a stored transcript: never decompresses the payload. */
export interface AgentTranscriptSummary {
  sessionId: string;
  updatedAt: number;
  messageCount: number;
  /** Bytes actually written to disk, after compression. */
  storedBytes: number;
  usage?: MiaoSessionUsage;
  context?: MiaoContextState;
}

export class MemoryAgentSessionStore implements AgentSessionStore {
  readonly durableTranscripts = false;
  readonly durableInputJournal = false;
  private readonly revisions = new Map<string, number>();
  async revision(id: string): Promise<number> {
    return this.revisions.get(id) ?? 0;
  }
  private changed(id: string): void {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
  }
  private readonly inlineResults = new Map<string, StoredInlineResult[]>();
  async saveInlineResult(result: StoredInlineResult): Promise<StoredInlineResult> {
    const sessionId = result.document.sessionId;
    const session = await this.load(sessionId);
    if (!session || session.workspaceId !== result.document.workspaceId)
      throw new Error('INLINE_RESULT_SESSION_NOT_FOUND');
    const results = this.inlineResults.get(sessionId) ?? [];
    const existing = results.find((item) => item.key === result.key);
    if (existing && existing.requestHash !== result.requestHash)
      throw new Error('INLINE_RESULT_KEY_CONFLICT');
    if (!existing) {
      results.push(structuredClone(result));
      this.inlineResults.set(sessionId, results);
    }
    return structuredClone(existing ?? result);
  }
  async listInlineResults(sessionId: string): Promise<StoredInlineResult[]> {
    return structuredClone(this.inlineResults.get(sessionId) ?? []);
  }
  private readonly inputJournals = new Map<string, InputJournal>();
  async saveInputJournal(sessionId: string, journal: InputJournal) {
    this.inputJournals.set(sessionId, structuredClone(journal));
  }
  async loadInputJournal(sessionId: string) {
    const journal = this.inputJournals.get(sessionId);
    return journal ? structuredClone(journal) : undefined;
  }
  async transferInputJournals(input: AgentInputJournalTransfer): Promise<void> {
    if (!this.sessions.has(input.sourceSessionId) || !this.sessions.has(input.targetSessionId))
      throw Object.assign(new Error('SESSION_NOT_FOUND'), { code: 'SESSION_NOT_FOUND' });
    const source = this.inputJournals.get(input.sourceSessionId);
    const target = this.inputJournals.get(input.targetSessionId);
    if (
      (source?.revision ?? 0) !== input.expectedSourceRevision ||
      (target?.revision ?? 0) !== input.expectedTargetRevision
    )
      throw Object.assign(new Error('AGENT_INPUT_REVISION_CONFLICT'), {
        code: 'AGENT_INPUT_REVISION_CONFLICT',
      });
    this.inputJournals.set(input.sourceSessionId, structuredClone(input.sourceJournal));
    this.inputJournals.set(input.targetSessionId, structuredClone(input.targetJournal));
  }
  private readonly sessions = new Map<string, MiaoAgentSession>();
  private readonly transcripts = new Map<string, AgentTranscript>();

  async load(id: string): Promise<MiaoAgentSession | undefined> {
    return this.sessions.get(id);
  }

  async save(session: MiaoAgentSession): Promise<void> {
    this.sessions.set(session.id, structuredClone(session));
    this.changed(session.id);
  }

  async renameSession(sessionId: string, title: string): Promise<MiaoAgentSession> {
    const current = this.sessions.get(sessionId);
    if (!current) throw new Error(`Session not found: ${sessionId}`);
    const renamed = { ...current, title: validateSessionTitle(title), updatedAt: Date.now() };
    this.sessions.set(sessionId, renamed);
    this.changed(sessionId);
    return renamed;
  }

  async delete(id: string): Promise<void> {
    this.inputJournals.delete(id);
    this.inlineResults.delete(id);
    this.sessions.delete(id);
    this.transcripts.delete(id);
  }

  /** Synchronous in-memory unit of work for identity removal. */
  deleteByAgentSync(agentId: string): string[] {
    const ids = [...this.sessions.values()]
      .filter((session) => session.agentId === agentId)
      .map((session) => session.id);
    for (const id of ids) {
      this.inputJournals.delete(id);
      this.inlineResults.delete(id);
      this.sessions.delete(id);
      this.transcripts.delete(id);
    }
    return ids;
  }

  async list(): Promise<MiaoAgentSession[]> {
    return [...this.sessions.values()];
  }

  async listByAgent(agentId: string): Promise<MiaoAgentSession[]> {
    return [...this.sessions.values()].filter((session) => session.agentId === agentId);
  }

  async saveTranscript(transcript: AgentTranscript): Promise<void> {
    this.transcripts.set(transcript.sessionId, structuredClone(transcript));
    this.changed(transcript.sessionId);
  }

  async loadTranscript(id: string): Promise<AgentTranscript | undefined> {
    return this.transcripts.get(id);
  }

  async listTranscripts(): Promise<AgentTranscriptSummary[]> {
    return [...this.transcripts.values()].map((transcript) => ({
      sessionId: transcript.sessionId,
      updatedAt: transcript.updatedAt,
      messageCount: transcript.messages.length,
      storedBytes: 0,
      usage: transcript.usage,
      context: transcript.context,
    }));
  }
}

function validateSessionTitle(value: string): string {
  const title = value.trim();
  if (!title || title.length > 200) throw new Error('Session title must be 1 to 200 characters.');
  return title;
}
