import { describe, expect, it } from './vitest-compat';
import {
  retainMessageImages,
  prepareRequestImages,
  projectRequestImages,
} from '../src/context/images';
import { createContextResultReader } from '../src/context/result-reader';
import type { AgentMessage } from '../src/core';
import type { Message } from '../src/model/native/types';

describe('durable request images', () => {
  it('retains user and tool originals before clearing inline bytes and recovers them', async () => {
    const originals = new Map<string, { base64: string; mimeType: string }>();
    const store = {
      recoveryAvailable: true,
      save: async () => '',
      read: async () => '',
      saveImage: async (base64: string, mimeType: string) => {
        const id = 'image-' + originals.size;
        originals.set(id, { base64, mimeType });
        return id;
      },
      readImage: async (id: string) => originals.get(id) ?? null,
      readRequestImage: async () => ({ base64: 'compressed', mimeType: 'image/jpeg' }),
    };
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'image', data: 'user-original', mimeType: 'image/png' }],
        timestamp: 1,
      },
      {
        role: 'toolResult',
        toolCallId: 'c',
        toolName: 'screenshot',
        isError: false,
        content: [{ type: 'image', data: 'screen-original', mimeType: 'image/png' }],
        timestamp: 2,
      },
    ];
    await retainMessageImages(messages, store);
    expect(JSON.stringify(messages)).not.toContain('user-original');
    expect(JSON.stringify(messages)).not.toContain('screen-original');
    const restarted = structuredClone(messages) as Message[];
    const projected = projectRequestImages(restarted, await prepareRequestImages(restarted, store));
    expect(JSON.stringify(projected)).toContain('compressed');
    expect(JSON.stringify(restarted)).not.toContain('compressed');
    const result = await createContextResultReader(store, { images: true }).execute('read', {
      id: 'image-0',
      kind: 'image',
    });
    expect(result.content[0]).toMatchObject({ data: 'user-original' });
  });
  it('does not clear originals when persistence fails', async () => {
    const messages: AgentMessage[] = [
      {
        role: 'user',
        content: [{ type: 'image', data: 'original', mimeType: 'image/png' }],
        timestamp: 1,
      },
    ];
    await expect(
      retainMessageImages(messages, {
        recoveryAvailable: true,
        save: async () => '',
        read: async () => '',
        readImage: async () => null,
        saveImage: async () => {
          throw new Error('disk full');
        },
      }),
    ).rejects.toThrow('disk full');
    expect(JSON.stringify(messages)).toContain('original');
  });
  it('identifies replayed inline images without merging repeated occurrences', async () => {
    const image = { type: 'image' as const, data: 'original', mimeType: 'image/jpeg' };
    const user = { role: 'user' as const, content: [image, image], timestamp: 1 };
    const messages = [user, user];
    const store = {
      recoveryAvailable: true,
      save: async () => '',
      read: async () => '',
      saveImage: async () => 'same-original',
      readImage: async () => ({ base64: 'original', mimeType: 'image/jpeg' }),
    };
    // Persistence returns separate message objects even when the source payloads are equal.
    const first = messages.map((message) => structuredClone(message));
    const replay = [...messages, user].map((message) => structuredClone(message));
    await retainMessageImages(first, store);
    await retainMessageImages(replay, store);
    expect(replay.slice(0, 2)).toEqual(first);
    expect(
      new Set(
        replay.flatMap((message) =>
          message.content.map((part) =>
            'imageOccurrence' in part ? part.imageOccurrence : undefined,
          ),
        ),
      ).size,
    ).toBe(6);
  });
  it('bounds request image count and bytes without deleting recovery handles', async () => {
    const messages: Message[] = Array.from({ length: 100 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'image', data: '', reference: 'image-' + i, mimeType: 'image/png' }],
      timestamp: i,
    }));
    let reads = 0;
    const store = {
      save: async () => '',
      read: async () => '',
      readImage: async () => {
        reads++;
        return { base64: 'x'.repeat(1024 * 1024), mimeType: 'image/png' };
      },
    };
    const projected = projectRequestImages(messages, await prepareRequestImages(messages, store));
    const images = projected.flatMap((m) =>
      typeof m.content === 'string' ? [] : m.content.filter((p) => p.type === 'image'),
    );
    expect(images.length).toBeLessThanOrEqual(20);
    expect(reads).toBeLessThanOrEqual(21);
    expect(JSON.stringify(messages)).toContain('image-0');
    expect(JSON.stringify(projected)).toContain('context_result_read');
  });
  it('keeps durable offload selections stable while a new read of the same image remains visible', async () => {
    const messages: Message[] = Array.from({ length: 60 }, (_, i) => ({
      role: 'user',
      content: [
        {
          type: 'image',
          data: '',
          reference: 'same-original',
          imageOccurrence: `occ-${i}`,
          mimeType: 'image/png',
        },
      ],
      timestamp: i,
    }));
    const store = {
      save: async () => '',
      read: async () => '',
      readImage: async () => ({ base64: 'pixels', mimeType: 'image/png' }),
    };
    const first = await prepareRequestImages(messages, store);
    const omitted = [...first].filter(([, value]) => typeof value === 'string').map(([key]) => key);
    expect(omitted).toHaveLength(20);
    messages.push({
      role: 'user',
      content: [
        {
          type: 'image',
          data: '',
          reference: 'same-original',
          imageOccurrence: 'new-read',
          mimeType: 'image/png',
        },
      ],
      timestamp: 61,
    });
    const next = await prepareRequestImages(
      structuredClone(messages),
      store,
      50,
      20 * 1024 * 1024,
      omitted,
    );
    expect(
      [...next]
        .filter(([, value]) => typeof value === 'string')
        .map(([key]) => key)
        .sort(),
    ).toEqual([...omitted].sort());
    const projected = projectRequestImages(messages, next);
    expect(projected.at(-1)?.content).toEqual([
      { type: 'image', data: 'pixels', mimeType: 'image/png' },
    ]);
  });
  it('projects immutable authority image content without mutating its receipt evidence', async () => {
    const part = Object.freeze({ type: 'image' as const, data: 'original', mimeType: 'image/png' });
    const content = Object.freeze([part]);
    const message: AgentMessage = {
      role: 'toolResult',
      toolCallId: 'call',
      toolName: 'file_read',
      isError: false,
      content: content as unknown as (typeof part)[],
      timestamp: 1,
    };
    await retainMessageImages([message], {
      recoveryAvailable: true,
      save: async () => '',
      read: async () => '',
      saveImage: async () => 'image-retained',
      readImage: async () => ({ base64: 'original', mimeType: 'image/png' }),
    });
    expect(part.data).toBe('original');
    expect(message.content[0]).toMatchObject({ data: '', reference: 'image-retained' });
  });
});

it('budgets recoverable tool screenshots separately from user uploads and restores an omitted original', async () => {
  const store = {
    recoveryAvailable: true,
    save: async () => '',
    read: async () => '',
    readImage: async (id: string) => ({ base64: `original-${id}`, mimeType: 'image/png' }),
    readRequestImage: async (id: string) => ({ base64: `small-${id}`, mimeType: 'image/jpeg' }),
  };
  const users: Message[] = Array.from({ length: 50 }, (_, i) => ({
    role: 'user',
    content: [
      {
        type: 'image',
        data: '',
        reference: `upload-${i}`,
        mimeType: 'image/png',
        imageOccurrence: `u-${i}`,
      },
    ],
    timestamp: i,
  }));
  const screens: Message[] = Array.from({ length: 10 }, (_, i) => ({
    role: 'toolResult',
    toolCallId: `c-${i}`,
    toolName: 'screenshot',
    isError: false,
    content: [
      {
        type: 'image',
        data: '',
        reference: `screen-${i}`,
        mimeType: 'image/png',
        imageOccurrence: `s-${i}`,
      },
    ],
    timestamp: 50 + i,
  }));
  const separator = {
    role: 'assistant',
    content: [{ type: 'text', text: 'continue' }],
    timestamp: 100,
  } as Message;
  const history = [...users, ...screens.slice(0, -1), separator, screens.at(-1)!];
  const request = projectRequestImages(history, await prepareRequestImages(history, store));
  const count = (message: Message) =>
    typeof message.content === 'string'
      ? 0
      : message.content.filter((part) => part.type === 'image').length;
  expect(request.slice(0, 50).reduce((n, m) => n + count(m), 0)).toBe(50);
  expect(request.slice(50).reduce((n, m) => n + count(m), 0)).toBe(1);
  expect(JSON.stringify(request[50])).toContain('context_result_read');
  const recovered = await createContextResultReader(store, { images: true }).execute('recover', {
    id: 'screen-0',
    kind: 'image',
  });
  expect(recovered.content[0]).toMatchObject({ data: 'original-screen-0' });
  expect(JSON.stringify(users)).not.toContain('small-');
});

it('delivers a large fresh observation once and retains only its recovery reference in history', async () => {
  const images: Message[] = [0, 1].map((i) => ({
    role: 'toolResult',
    toolCallId: `c${i}`,
    toolName: 'screenshot',
    isError: false,
    content: [
      {
        type: 'image',
        data: '',
        reference: `image-${i}`,
        mimeType: 'image/png',
        imageOccurrence: `large-${i}`,
      },
    ],
    timestamp: i,
  }));
  const store = {
    save: async () => '',
    read: async () => '',
    readImage: async () => ({ base64: 'x'.repeat(1100 * 1024), mimeType: 'image/png' }),
  };
  images.splice(1, 0, {
    role: 'assistant',
    content: [{ type: 'text', text: 'continue' }],
    timestamp: 1,
  } as Message);
  const request = projectRequestImages(images, await prepareRequestImages(images, store));
  expect(typeof request[2].content !== 'string' && request[2].content[0].type).toBe('image');
  expect(typeof request[0].content !== 'string' && request[0].content[0].type).toBe('text');
  images.push({
    role: 'assistant',
    content: [{ type: 'text', text: 'Seen it' }],
    timestamp: 3,
  } as Message);
  const historical = projectRequestImages(images, await prepareRequestImages(images, store));
  expect(typeof historical[2].content !== 'string' && historical[2].content[0]).toMatchObject({
    type: 'text',
    text: expect.stringContaining('context_result_read'),
  });
});

it('preserves a fresh parallel tool image batch before trimming historical pixels', async () => {
  const messages: Message[] = Array.from({ length: 6 }, (_, i) => ({
    role: 'toolResult',
    toolCallId: `c${i}`,
    toolName: 'screenshot',
    content: [{ type: 'image', reference: `fresh-${i}`, data: '', mimeType: 'image/png' }],
    isError: false,
    timestamp: i,
  }));
  const store = {
    save: async () => '',
    read: async () => '',
    readImage: async () => ({ base64: 'pixels', mimeType: 'image/png' }),
  };
  const first = projectRequestImages(messages, await prepareRequestImages(messages, store));
  expect(
    first.flatMap((message) =>
      typeof message.content === 'string'
        ? []
        : message.content.filter((part) => part.type === 'image'),
    ),
  ).toHaveLength(6);
  messages.push({
    role: 'assistant',
    content: [{ type: 'text', text: 'Seen the batch' }],
    timestamp: 10,
  } as Message);
  const next = projectRequestImages(messages, await prepareRequestImages(messages, store));
  expect(
    next.flatMap((message) =>
      typeof message.content === 'string'
        ? []
        : message.content.filter((part) => part.type === 'image'),
    ),
  ).toHaveLength(1);
});
