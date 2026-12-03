/**
 * Wording for child work: the brief a temporary Miao receives, the report its parent gets, and the
 * reply hints attached to messages between them.
 *
 * The runtime owns the child-work state machine; this module owns only the sentences. Keeping them
 * here lets the copy change without reopening admission, rounds or settlement, and keeps Main out of
 * the business of holding text: it passes `taskId`/`status`/result fields, never prose.
 */
export interface TemporaryTaskOutcome {
  taskId: string;
  status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  /** `task.failure.message`, when the Task failed. */
  failureMessage?: string;
  /** The child's final reply, already bounded by the caller. */
  result: string;
  /** How many characters of `result` the parent sees before it has to read the saved report. */
  resultLimit: number;
}

/** What a temporary Miao is told when its own Session starts. */
export function temporaryTaskBrief(taskText: string): string {
  return [
    'You are a temporary Miao in a registered child work session. The user, Host or parent may have initiated this work; the registered parent is your audience.',
    '- You have no user-facing channel. You cannot ask the user questions and will not receive messages from the user.',
    '- If information is missing, you need a decision, or you need to report progress, use agent_message_parent to message your parent. If you need a reply before continuing, set expectReply=true, then end this turn and wait.',
    '- Additional instructions and replies from your parent arrive in this same session. Continue the existing assignment from saved progress; do not restart it or repeat your question.',
    '- When the work is complete, give the final result directly as your last reply; the system will deliver it to your parent. Do not send the final result again as a message.',
    '- Your conversation context is independent; do not assume you have read the parent conversation. Stay within the assigned scope and coordinate use of shared browser tabs/files.',
    '- Distinguish confirmed actions from uncertain effects. Report a blocker to your parent and check existing evidence; never blindly replay a write or present a waiting turn as completed work.',
    '',
    'Task:',
    taskText,
  ].join('\n');
}

/** The one-line summary attached to the `temporary-task-report` event. */
export function temporaryTaskReportSummary(): string {
  return 'The temporary task has ended; inspect its work record and supporting evidence.';
}

/**
 * The message a parent receives when a child Task settles.
 *
 * An interrupted or stopped Task gets its own wording: the parent must not read either as "the work
 * is done", and must not replay it without a new request.
 */
export function temporaryTaskReport(outcome: TemporaryTaskOutcome): string {
  if (outcome.status === 'interrupted')
    return `Temporary task was interrupted. Task ID: ${outcome.taskId}. Check execution status and any uncertain writes in the Task Workspace before deciding whether to continue; nothing will be replayed automatically.`;
  if (outcome.status === 'cancelled')
    return `Temporary task was stopped. Task ID: ${outcome.taskId}. Its work record has been retained; do not delegate it again or replay it without a new user request.`;
  const limit = outcome.resultLimit;
  const truncated = outcome.result.length > limit;
  return [
    `Temporary task ended. Task ID: ${outcome.taskId}; status: ${outcome.status}.`,
    outcome.failureMessage ? `Failure reason: ${outcome.failureMessage}` : '',
    `Its final reply:\n${outcome.result.slice(0, limit)}${truncated ? `\n(Truncated; inspect the saved status and summary with agent_task_read_report({taskId:"${outcome.taskId}"}). That tool may also return a truncated summary; check complete.)` : ''}`,
    'Check the supporting evidence; do not treat executor completion as business success.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The instruction attached to a temporary child's message to its parent. */
export function parentReplyHint(taskId: string, expectReply: boolean): string {
  return `Reply using agent_message_task({ taskId: "${taskId}", text }).${expectReply ? ' It is waiting for your reply and will not continue until you respond.' : ''}`;
}

/** The instruction attached to a parent's message to an ordinary child. */
export function childReplyHint(taskId: string, expectReply: boolean): string {
  return `Reply using agent_message_task({ taskId: "${taskId}", text }).${expectReply ? ' The child is waiting for your reply.' : ''}`;
}
