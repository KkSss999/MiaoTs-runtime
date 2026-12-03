import { describe, expect, it } from './vitest-compat';
import type { AgentMessage } from '../src/core';
import { contextNotice, needsContextNotice } from '../src/context/notice';
import { toConversation } from '../src/events/conversation';
import { configurationError } from '../src/harness/configuration-error';

describe('context snapshot notices', () => {
  it('writes English and recognizes both historical notice formats', () => {
    const notice = contextNotice('snapshot body');
    expect(notice).toContain('Context snapshot:');
    for (const old of [
      '<miao-notice>\n上下文快照：以此为准，取代之前的同名快照。\nsnapshot body\n</miao-notice>',
      '<ridge-notice>\n上下文快照：以此为准，取代之前的同名快照。\nsnapshot body\n</ridge-notice>',
    ]) {
      const messages = [{ role: 'user', content: old, timestamp: 1 }] as AgentMessage[];
      expect(needsContextNotice(messages, notice)).toBe(false);
      expect(toConversation(messages, [], [])).toEqual([]);
    }
    const messages = [{ role: 'user', content: notice, timestamp: 1 }] as AgentMessage[];
    expect(needsContextNotice(messages, notice)).toBe(false);
    expect(toConversation(messages, [], [])).toEqual([]);
    expect(needsContextNotice(messages, contextNotice('changed'))).toBe(true);
  });
});

it('provides English harness repair guidance while retaining its issue and retry contract', () => {
  const error = configurationError(new Error('HARNESS_SNAPSHOT_CORRUPT'), { taskId: 'task-1' });
  expect(error.problem).toMatchObject({
    issue: 'HARNESS_SNAPSHOT_CORRUPT',
    retry: 'restart-task',
    taskId: 'task-1',
  });
  expect(error.message).toContain('stop the old task and start a new one');
  expect(error.problem.repair).toContain('Preserve the invalid task snapshot');
});
