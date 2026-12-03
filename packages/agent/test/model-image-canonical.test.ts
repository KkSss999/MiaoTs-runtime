import { expect, it } from './vitest-compat';
import { modelContextToCanonical } from '../src/model/model-codec';
import { fauxAssistantMessage, fauxToolCall } from '../src/model/native/faux';
import type { Context } from '../src/model/native/types';

it('keeps all parallel tool receipts before their images and omits unsupported pixels', () => {
  const context: Context = {
    messages: [
      fauxAssistantMessage(
        [fauxToolCall('one', {}, { id: 'one' }), fauxToolCall('two', {}, { id: 'two' })],
        { stopReason: 'toolUse' },
      ),
      {
        role: 'toolResult',
        toolName: 'one',
        toolCallId: 'one',
        isError: false,
        content: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
        timestamp: 1,
      },
      {
        role: 'toolResult',
        toolName: 'two',
        toolCallId: 'two',
        isError: false,
        content: [{ type: 'text', text: 'done' }],
        timestamp: 2,
      },
    ],
  };
  const vision = modelContextToCanonical(context);
  expect(vision.messages.map((message) => message.role)).toEqual([
    'assistant',
    'tool',
    'tool',
    'user',
  ]);
  expect(JSON.stringify(vision.messages.at(-1))).toContain('aW1hZ2U=');
  const textOnly = modelContextToCanonical(context, undefined, false);
  expect(textOnly.messages.map((message) => message.role)).toEqual(['assistant', 'tool', 'tool']);
  expect(JSON.stringify(textOnly)).toContain('tool image omitted: model does not support images');
  expect(JSON.stringify(textOnly)).not.toContain('aW1hZ2U=');
});
