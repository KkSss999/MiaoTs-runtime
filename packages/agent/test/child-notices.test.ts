import { describe, expect, it } from './vitest-compat';
import {
  childReplyHint,
  parentReplyHint,
  temporaryTaskBrief,
  temporaryTaskReport,
  temporaryTaskReportSummary,
} from '../src/runtime/child-notices';

describe('temporary child brief', () => {
  it('tells the child it has no user channel and must use the parent', () => {
    const brief = temporaryTaskBrief('Read the three latest orders.');
    expect(brief).toMatch(/^You are a temporary Miao/);
    expect(brief).toContain('no user-facing channel');
    expect(brief).toContain('agent_message_parent');
    expect(brief).toContain('expectReply=true');
    expect(brief).toContain('do not restart it');
    expect(brief.endsWith('Task:\nRead the three latest orders.')).toBe(true);
  });

  it('keeps the task text last so instructions cannot be mistaken for it', () => {
    expect(temporaryTaskBrief('line one\nline two').endsWith('Task:\nline one\nline two')).toBe(
      true,
    );
  });
});

describe('temporary child report', () => {
  it('names the task, its status and the final reply', () => {
    const text = temporaryTaskReport({
      taskId: 'temporary-task:1',
      status: 'succeeded',
      result: 'Three orders.',
      resultLimit: 100,
    });
    expect(text).toContain('Task ID: temporary-task:1');
    expect(text).toContain('status: succeeded');
    expect(text).toContain('Its final reply:\nThree orders.');
    expect(text).toContain('do not treat executor completion as business success');
    expect(text).not.toContain('Truncated');
  });

  it('includes the failure reason and points at the saved report when the reply is long', () => {
    const text = temporaryTaskReport({
      taskId: 'temporary-task:2',
      status: 'failed',
      failureMessage: 'MODEL_TIMEOUT',
      result: 'x'.repeat(20),
      resultLimit: 5,
    });
    expect(text).toContain('Failure reason: MODEL_TIMEOUT');
    expect(text).toContain('Its final reply:\nxxxxx');
    expect(text).toContain('agent_task_read_report({taskId:"temporary-task:2"})');
    expect(text).toContain('check complete');
  });

  it('does not report interrupted or stopped work as completed', () => {
    const interrupted = temporaryTaskReport({
      taskId: 'temporary-task:3',
      status: 'interrupted',
      result: '',
      resultLimit: 100,
    });
    expect(interrupted).toContain('was interrupted');
    expect(interrupted).toContain('nothing will be replayed automatically');
    expect(interrupted).not.toContain('Its final reply');

    const cancelled = temporaryTaskReport({
      taskId: 'temporary-task:4',
      status: 'cancelled',
      result: '',
      resultLimit: 100,
    });
    expect(cancelled).toContain('was stopped');
    expect(cancelled).toContain('do not delegate it again or replay it');
  });

  it('keeps the event summary short and does not restate the result', () => {
    const summary = temporaryTaskReportSummary();
    expect(summary).toContain('The temporary task has ended');
    expect(summary.length).toBeLessThan(80);
  });
});

describe('child message reply hints', () => {
  it('names the task and adds the waiting sentence only when a reply is expected', () => {
    expect(parentReplyHint('temporary-task:1', false)).toBe(
      'Reply using agent_message_task({ taskId: "temporary-task:1", text }).',
    );
    expect(parentReplyHint('temporary-task:1', true)).toContain(
      'It is waiting for your reply and will not continue until you respond.',
    );
    expect(childReplyHint('session-1', false)).toBe(
      'Reply using agent_message_task({ taskId: "session-1", text }).',
    );
    expect(childReplyHint('session-1', true)).toContain('The child is waiting for your reply.');
  });
});
