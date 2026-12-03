import { describe, expect, it } from './vitest-compat';
import type { AgentMessage } from '../src/core';
import { toConversation } from '../src/events/conversation';

describe('stored Agent conversation', () => {
  it('skips hidden history while retaining original transcript positions', () => {
    const hidden = {
      role: 'user',
      get content() {
        throw new Error('hidden history must not be projected');
      },
      timestamp: 1,
    };
    const visible = { role: 'user', content: 'current question', timestamp: 2 };
    expect(
      toConversation([hidden, visible] as AgentMessage[], [], [], undefined, undefined, 1),
    ).toMatchObject([{ text: 'current question', transcriptStartIndex: 1, transcriptEndIndex: 1 }]);
  });

  it('restores operation labels and outcomes from transcript evidence even when old saved steps lack them', () => {
    const transcript = [
      { role: 'user', content: 'Update the protocol', timestamp: 100 },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'proposal',
            name: 'file_write',
            arguments: { op: 'patch', resource: 'knowledge:///notes/a.md' },
          },
        ],
        timestamp: 120,
      },
      {
        role: 'toolResult',
        toolCallId: 'proposal',
        content: [{ type: 'text', text: 'proposed' }],
        details: { state: 'proposed', changeId: 'change-1', candidate: {} },
        isError: false,
        timestamp: 160,
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'conflict',
            name: 'file_write',
            arguments: { op: 'replace', resource: 'file:///a.md' },
          },
        ],
        timestamp: 180,
      },
      {
        role: 'toolResult',
        toolCallId: 'conflict',
        content: [{ type: 'text', text: 'conflict' }],
        details: { state: 'conflict', current: null },
        isError: true,
        timestamp: 200,
      },
    ] as unknown as AgentMessage[];
    const stored = [
      {
        id: 'proposal',
        toolName: 'file_write',
        title: 'file_write',
        state: 'done' as const,
        startedAt: 120,
      },
    ];
    const steps = toConversation(transcript, stored).flatMap((message) => message.workflow ?? []);
    expect(steps[0]).toMatchObject({ title: 'Write file', resultStatus: 'pending' });
    expect(steps[1]).toMatchObject({
      title: 'Write file',
      resultStatus: 'conflict',
      error: '资源版本已变化，原修改没有覆盖新版本。',
    });
  });

  it('groups consecutive tool turns and starts a new disclosure after prose', () => {
    const transcript = [
      { role: 'user', content: 'Read and summarize', timestamp: 100 },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1', name: 'browser_observe', arguments: {} }],
        timestamp: 120,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_1',
        content: [{ type: 'text', text: 'first page' }],
        isError: false,
        timestamp: 160,
      },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_2', name: 'browser_click', arguments: {} }],
        timestamp: 180,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_2',
        content: [{ type: 'text', text: 'second page' }],
        isError: false,
        timestamp: 200,
      },
      { role: 'assistant', content: [{ type: 'text', text: 'First finding.' }], timestamp: 230 },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_3', name: 'browser_observe', arguments: {} }],
        timestamp: 250,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_3',
        content: [{ type: 'text', text: 'third page' }],
        isError: false,
        timestamp: 300,
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Final answer.' }], timestamp: 350 },
    ] as unknown as AgentMessage[];

    const conversation = toConversation(
      transcript,
      [],
      [
        {
          runId: 'run_1',
          userMessageIndex: 0,
          endMessageIndex: 8,
          startedAt: 100,
          endedAt: 500,
          durationMs: 400,
        },
      ],
    );

    expect(
      conversation.map((entry) => [entry.role, entry.text, entry.workflow?.length ?? 0]),
    ).toEqual([
      ['user', 'Read and summarize', 0],
      ['assistant', '', 2],
      ['assistant', 'First finding.', 0],
      ['assistant', '', 1],
      ['assistant', 'Final answer.', 0],
    ]);
    expect(conversation[0]?.workflowDurationMs).toBe(400);
    expect(conversation[1]?.workflow?.map((step) => step.state)).toEqual(['done', 'done']);
    expect(conversation.map((entry) => entry.sentAt)).toEqual([100, 120, 230, 250, 350]);
  });

  it('shows a host notice as its own line and a question-tool call as an ordinary step', () => {
    const transcript = [
      {
        role: 'user',
        content: '<ridge-notice>\n店铺初始化完成。\n</ridge-notice>',
        timestamp: 100,
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'ask_1',
            name: 'ask_user',
            arguments: { question: '要现在看订单吗？', options: ['看', '不看'] },
          },
        ],
        timestamp: 110,
      },
      {
        role: 'toolResult',
        toolCallId: 'ask_1',
        content: [{ type: 'text', text: 'pressed' }],
        details: { answer: '看' },
        isError: false,
        timestamp: 120,
      },
    ] as unknown as AgentMessage[];

    const conversation = toConversation(transcript);
    expect(conversation[0]).toMatchObject({ role: 'notice', text: '店铺初始化完成。' });
    expect(conversation[1]?.ask).toBeUndefined();
    expect(conversation[1]?.workflow?.map((step) => step.toolName)).toEqual(['ask_user']);
    expect(conversation[1]?.workflow?.[0]?.state).toBe('done');
  });
});
