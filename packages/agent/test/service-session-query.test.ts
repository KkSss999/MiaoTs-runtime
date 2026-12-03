import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { AgentService } from '../src/server/agent-service';
import { AgentServiceClient } from '../src/client/agent-service-client';
import { createInProcessAgentTransport } from '../src/client/local-transport';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';

it('evicts only host-approved idle sessions while retaining their durable transcript and input holds', async () => {
  const db = new DatabaseSync(':memory:');
  const persistence = createSqliteAgentPersistence(
    db as unknown as SqliteDatabase,
    new Uint8Array(32).fill(7),
  );
  let now = 1;
  const mayRelease = vi.fn(() => true);
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    now: () => now,
    canReleaseIdleSession: mayRelease,
    store: persistence.sessions,
    agentRegistry: persistence.identities,
    runReports: persistence.reports,
    harnessStore: persistence.harness,
  });
  const service = new AgentService({ runtime, requests: persistence.requests });
  const client = new AgentServiceClient(createInProcessAgentTransport(service));
  try {
    await client.start('start');
    const { identity } = await client.command(
      'identity.create',
      { workspaceId: 'ws', parentAgentId: null, name: 'Test' },
      'identity',
    );
    const { session } = await client.command(
      'session.create',
      { workspaceId: 'ws', agentId: identity.agentId },
      'session',
    );
    const id = session.sessionId;
    runtime.manager
      .getAgent(id)
      .getMessages()
      .push({ role: 'user', content: 'keep', timestamp: 1 });
    runtime.manager.inputs.holdAuto(id, 'handoff');
    const sweep = async () => {
      await runtime.manager.releaseIdleSessions();
    };
    now += 700_000;
    await sweep();
    expect(runtime.manager.hasSession(id)).toBe(true);
    await runtime.manager.inputs.releaseAuto(id, 'handoff', true);
    await runtime.manager.inputs.flush(id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    now += 700_000;
    mayRelease.mockReturnValue(false);
    await sweep();
    expect(runtime.manager.hasSession(id)).toBe(true);
    mayRelease.mockReturnValue(true);
    await sweep();
    expect(runtime.manager.hasSession(id)).toBe(false);
    await runtime.manager.createSessionForRequest('session', {
      workspaceId: 'ws',
      agentId: identity.agentId,
    });
    expect(runtime.manager.getAgent(id).getMessages()).toContainEqual({
      role: 'user',
      content: 'keep',
      timestamp: 1,
    });
    now += 700_000;
    await sweep();
    await runtime.manager.prepareInput(id);
    expect(runtime.manager.getAgent(id).getMessages()).toContainEqual({
      role: 'user',
      content: 'keep',
      timestamp: 1,
    });
  } finally {
    await service.close();
    db.close();
  }
});

it('reads an exact Session and its transcript without listing every Session', async () => {
  const db = new DatabaseSync(':memory:');
  const persistence = createSqliteAgentPersistence(
    db as unknown as SqliteDatabase,
    new Uint8Array(32).fill(7),
  );
  const runtime = new AgentRuntime({
    faux: true,
    env: {},
    store: persistence.sessions,
    agentRegistry: persistence.identities,
    runReports: persistence.reports,
    harnessStore: persistence.harness,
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
    for (let index = 0; index < 2; index++)
      await client.command(
        'session.create',
        { workspaceId: 'ws', agentId: identity.agentId },
        `extra-session-${index}`,
      );
    const target = { workspaceId: 'ws', agentId: identity.agentId, sessionId: session.sessionId };
    const list = vi.spyOn(runtime.manager, 'listSessions');
    expect(await client.query('session.get', { target }, 'get-live')).toMatchObject(target);
    expect(
      (await client.query('session.transcript', { target }, 'transcript-live')).messages,
    ).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    runtime.manager
      .getAgent(target.sessionId)
      .getMessages()
      .push(
        { role: 'user', content: 'one', timestamp: 1 },
        { role: 'user', content: 'two', timestamp: 2 },
        { role: 'user', content: 'three', timestamp: 3 },
      );
    const suffix = await client.query(
      'session.transcript',
      { target, from: 1, limit: 1 },
      'suffix',
    );
    expect(suffix).toMatchObject({
      start: 1,
      total: 3,
      messages: [{ role: 'user', content: 'two' }],
    });
    const messages = runtime.manager.getAgent(target.sessionId).getMessages();
    messages.push({
      role: 'toolResult',
      toolCallId: 'read',
      toolName: 'read',
      content: [{ type: 'text', text: 'payload' }],
      details: { verified: true },
      isError: false,
      timestamp: 4,
    });
    expect(
      (
        await client.query(
          'session.transcript',
          { target, limit: 1, includeToolResultContent: false },
          'display-result',
        )
      ).messages[0],
    ).toMatchObject({ content: [], toolCallId: 'read', details: { verified: true } });
    expect(
      (await client.query('session.transcript', { target, limit: 1 }, 'raw-result')).messages[0],
    ).toMatchObject({ content: [{ type: 'text', text: 'payload' }] });
    messages.pop();
    Object.assign(messages[0]!, { miaoInputId: 'legacy', miaoInputSource: 'owner' });
    const journalRead = vi
      .spyOn(runtime.manager, 'persistedInputJournalSnapshot')
      .mockImplementationOnce(async () => {
        messages.push({ role: 'user', content: 'arrived-during-query', timestamp: 4 });
        return undefined;
      });
    const consistent = await client.query(
      'session.transcript',
      { target, from: 0 },
      'concurrent-append',
    );
    expect(consistent.total).toBe(3);
    expect(consistent.start + consistent.messages.length).toBe(consistent.total);
    journalRead.mockRestore();
    await expect(
      client.query('session.transcript', { target, from: 1, before: 2 }, 'mixed'),
    ).rejects.toBeDefined();
    runtime.manager.getAgent(target.sessionId).getMessages().splice(0);
    await runtime.manager.unloadSession(target.sessionId);
    list.mockClear();
    expect(await client.query('session.get', { target }, 'get-saved')).toMatchObject({
      ...target,
      loaded: false,
    });
    expect(
      (await client.query('session.transcript', { target }, 'transcript-saved')).messages,
    ).toEqual([]);
    const loadTranscript = vi.spyOn(persistence.sessions, 'loadTranscript');
    const readTranscriptRange = vi.fn(async () => ({
      start: 1000,
      total: 2000,
      messages: [{ role: 'user' as const, content: 'saved page', timestamp: 1 }],
    }));
    Object.assign(persistence.sessions, { readTranscriptRange });
    const savedRange = await client.query(
      'session.transcript',
      { target, before: 1001, limit: 1 },
      'transcript-saved-range',
    );
    expect(savedRange).toMatchObject({
      start: 1000,
      total: 2000,
      messages: [{ content: 'saved page' }],
    });
    expect(readTranscriptRange).toHaveBeenCalledWith(target.sessionId, { before: 1001, limit: 1 });
    expect(loadTranscript).not.toHaveBeenCalled();
    loadTranscript.mockRestore();
    await expect(
      client.query('session.get', { target: { ...target, agentId: 'other' } }, 'wrong-agent'),
    ).rejects.toMatchObject({ code: 'SESSION_BINDING_MISMATCH' });
    expect(list).not.toHaveBeenCalled();
    const revisions = vi.spyOn(runtime.manager, 'sessionRevision');
    const first = await client.query('session.list', { workspaceId: 'ws', limit: 1 }, 'list-first');
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBe('1');
    expect(revisions).toHaveBeenCalledTimes(1);
    revisions.mockClear();
    const second = await client.query(
      'session.list',
      { workspaceId: 'ws', limit: 1, cursor: first.nextCursor! },
      'list-second',
    );
    expect(second.items).toHaveLength(1);
    expect(second.items[0]!.sessionId).not.toBe(first.items[0]!.sessionId);
    expect(revisions).toHaveBeenCalledTimes(1);
  } finally {
    await service.close();
    db.close();
  }
});
