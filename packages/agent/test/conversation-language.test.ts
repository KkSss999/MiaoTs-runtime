import { expect, it } from './vitest-compat';
import type { AgentMessage } from '../src/core';
import { prefersChineseResponse } from '../src/agent/conversation-language';

const user = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: 1 });

it('keeps Chinese after terse English confirmations and URLs', () => {
  const history = [user('打开千牛让我登录')];
  expect(prefersChineseResponse('go', history)).toBe(true);
  expect(prefersChineseResponse('qn.taobao.com', history)).toBe(true);
  expect(prefersChineseResponse('A', history)).toBe(true);
});

it('does not force Chinese when English is explicitly requested', () => {
  const history = [user('打开千牛让我登录')];
  expect(prefersChineseResponse('Please answer in English', history)).toBe(false);
  expect(prefersChineseResponse('请用英文回答', history)).toBe(false);
});

it('reads text from image-bearing user messages and defaults to the current turn', () => {
  const history: AgentMessage[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: '帮我看这页' },
        { type: 'image', mimeType: 'image/png', data: 'aA==' },
      ],
      timestamp: 1,
    },
  ];
  expect(prefersChineseResponse('继续', [])).toBe(true);
  expect(prefersChineseResponse('go', history)).toBe(true);
  expect(prefersChineseResponse('Review my products', [])).toBe(false);
});
