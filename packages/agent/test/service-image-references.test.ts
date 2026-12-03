import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { AgentService } from '../src/server/agent-service';
import { AgentServiceClient } from '../src/client/agent-service-client';
import { createInProcessAgentTransport } from '../src/client/local-transport';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';

it('crosses the service boundary with attachment metadata only', async () => {
  const db = new DatabaseSync(':memory:');
  const persistence = createSqliteAgentPersistence(
    db as unknown as SqliteDatabase,
    new Uint8Array(32).fill(7),
  );
  const project = vi.fn(async (messages, retain) => {
    const reference = retain ? await retain('BBBB', 'image/png') : 'image_' + 'a'.repeat(64);
    return {
      current: [
        {
          imageRef: reference,
          mimeType: 'image/png',
          position: 1,
          label: 'mug.png',
          unexpectedItemBody: 'ITEM_BODY'.repeat(100_000),
        },
      ],
      earlier: [],
      unexpectedBody: 'UNEXPECTED_BODY'.repeat(100_000),
    };
  });
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    store: persistence.sessions,
    agentRegistry: persistence.identities,
    runReports: persistence.reports,
    harnessStore: persistence.harness,
    projectSessionImageReferences: project,
    createContextResultStore: () => ({
      save: async () => 'text-id',
      read: async () => '',
      saveImage: async () => 'image_' + 'b'.repeat(64),
    }),
  });
  const service = new AgentService({ runtime, requests: persistence.requests });
  const client = new AgentServiceClient(createInProcessAgentTransport(service));
  try {
    await client.start('start');
    const { identity } = await client.command(
      'identity.create',
      { workspaceId: 'ws', parentAgentId: null, name: 'Agent' },
      'identity',
    );
    const { session } = await client.command(
      'session.create',
      { workspaceId: 'ws', agentId: identity.agentId },
      'session',
    );
    const target = { workspaceId: 'ws', agentId: identity.agentId, sessionId: session.sessionId };
    runtime.manager
      .getAgent(session.sessionId)
      .getMessages()
      .push(
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Image 1: "mug.png"\nlarge tool receipt follows' },
            { type: 'image', data: 'BBBB', mimeType: 'image/png' },
          ],
          timestamp: 1,
        },
        {
          role: 'toolResult',
          toolCallId: 'read-large',
          toolName: 'file_read',
          content: [{ type: 'text', text: 'TOOL_RESULT_BODY'.repeat(100_000) }],
          isError: false,
          timestamp: 2,
        },
      );
    const result = await client.query('session.image-references', { target, limit: 60 }, 'images');
    expect(result).toEqual({
      current: [
        {
          imageRef: 'image_' + 'b'.repeat(64),
          mimeType: 'image/png',
          position: 1,
          label: 'mug.png',
        },
      ],
      earlier: [],
    });
    expect(JSON.stringify(result)).not.toContain('BBBB');
    expect(JSON.stringify(result)).not.toContain('TOOL_RESULT_BODY');
    expect(JSON.stringify(result)).not.toContain('UNEXPECTED_BODY');
    expect(JSON.stringify(result)).not.toContain('ITEM_BODY');
    expect(JSON.stringify(result).length).toBeLessThan(1_000);
    expect(project).toHaveBeenCalledOnce();
    project.mockImplementationOnce(async () => ({
      current: [
        {
          imageRef: 'image_' + 'a'.repeat(64),
          position: 1,
          mimeType: 'image/' + 'x'.repeat(1_048_576),
        },
      ],
      earlier: [],
    }));
    await expect(
      client.query('session.image-references', { target }, 'oversized-mime'),
    ).rejects.toMatchObject({ code: 'SESSION_IMAGE_REFERENCES_INVALID' });
    await expect(
      client.query(
        'session.image-references',
        { target: { ...target, agentId: 'other' } },
        'wrong-agent',
      ),
    ).rejects.toMatchObject({ code: 'SESSION_BINDING_MISMATCH' });
  } finally {
    await service.close();
    client.dispose();
    db.close();
  }
});

it('projects only the requested recent message window', async () => {
  const db = new DatabaseSync(':memory:');
  const persistence = createSqliteAgentPersistence(
    db as unknown as SqliteDatabase,
    new Uint8Array(32).fill(7),
  );
  const imageRef = 'image_' + 'c'.repeat(64);
  const project = vi.fn(async (messages) => {
    const hasImage = messages.some(
      (message) =>
        Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
    );
    return {
      current: [],
      earlier: hasImage ? [{ imageRef, mimeType: 'image/png', position: 1, turnsAgo: 1 }] : [],
    };
  });
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    store: persistence.sessions,
    agentRegistry: persistence.identities,
    runReports: persistence.reports,
    harnessStore: persistence.harness,
    projectSessionImageReferences: project,
  });
  const service = new AgentService({ runtime, requests: persistence.requests });
  const client = new AgentServiceClient(createInProcessAgentTransport(service));
  try {
    await client.start('window-start');
    const { identity } = await client.command(
      'identity.create',
      { workspaceId: 'ws', parentAgentId: null, name: 'Agent' },
      'window-identity',
    );
    const { session } = await client.command(
      'session.create',
      { workspaceId: 'ws', agentId: identity.agentId },
      'window-session',
    );
    const target = { workspaceId: 'ws', agentId: identity.agentId, sessionId: session.sessionId };
    const messages = runtime.manager.getAgent(session.sessionId).getMessages();
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: 'old image' },
        { type: 'image', data: 'BBBB', mimeType: 'image/png' },
      ],
      timestamp: 1,
    });
    for (let index = 0; index < 33; index++)
      messages.push(
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: `call-${index}`, name: 'read', arguments: {} }],
          timestamp: index * 2 + 2,
        },
        {
          role: 'toolResult',
          toolCallId: `call-${index}`,
          toolName: 'read',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: index * 2 + 3,
        },
      );
    messages.push({ role: 'user', content: 'latest text', timestamp: 100 });
    expect(
      await client.query('session.image-references', { target, limit: 60 }, 'window-60'),
    ).toEqual({ current: [], earlier: [] });
    expect(project.mock.calls.at(-1)?.[0]).toHaveLength(60);
    const wider = await client.query(
      'session.image-references',
      { target, limit: 80 },
      'window-80',
    );
    expect(project.mock.calls.at(-1)?.[0]).toHaveLength(68);
    expect(wider.earlier).toEqual([{ imageRef, mimeType: 'image/png', position: 1, turnsAgo: 1 }]);
  } finally {
    await service.close();
    client.dispose();
    db.close();
  }
});

it.each([
  { current: [], earlier: [], unexpectedBody: 'X'.repeat(1_000_000) },
  {
    current: [
      {
        imageRef: 'image_' + 'a'.repeat(64),
        position: 1,
        mimeType: 'image/' + 'x'.repeat(1_048_576),
      },
    ],
    earlier: [],
  },
])('rejects malformed image-reference metadata from the transport', async (result) => {
  const target = { workspaceId: 'ws', agentId: 'agent', sessionId: 'session' };
  const client = new AgentServiceClient(
    {
      request: async (request) => ({
        protocol: 1,
        kind: 'response',
        operation: request.kind,
        name: request.name,
        requestId: request.requestId,
        generation: 'generation-1',
        ok: true,
        result,
      }),
    },
    { generation: 'generation-1' },
  );
  await expect(
    client.query('session.image-references', { target }, 'unexpected-field'),
  ).rejects.toMatchObject({ code: 'AGENT_SERVICE_PROTOCOL_INVALID' });
});
