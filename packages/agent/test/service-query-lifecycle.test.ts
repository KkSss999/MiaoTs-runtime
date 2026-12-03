import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from './vitest-compat';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { AgentService } from '../src/server/agent-service';
import { createSqliteAgentPersistence } from '../src/storage/agent-persistence';
import type { SqliteDatabase } from '../src/foundation/contracts/sqlite';
import type { AgentServiceRequest } from '../src/contracts/agent-service';

it('shares only in-flight reads, refreshes completed reads and releases their snapshots', async () => {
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
  try {
    expect(
      await service.handle({
        protocol: 1,
        kind: 'command',
        name: 'service.start',
        requestId: 'start',
        generation: null,
        payload: {},
      }),
    ).toMatchObject({ ok: true });
    const identity = runtime.agents.create({ id: 'agent', workspaceId: 'ws', name: 'Agent' });
    const session = await runtime.manager.createSessionForRequest('session', {
      workspaceId: 'ws',
      agentId: identity.id,
    });
    const target = { workspaceId: 'ws', agentId: identity.id, sessionId: session.id };
    const messages = runtime.manager.getAgent(session.id).getMessages();
    messages.push({ role: 'user', content: 'first', timestamp: 1 });
    const original = runtime.manager.readDeveloperTranscriptRange.bind(runtime.manager);
    const read = vi.spyOn(runtime.manager, 'readDeveloperTranscriptRange');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    read.mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
    const request = (requestId: string, payload: object): AgentServiceRequest => ({
      protocol: 1,
      kind: 'query',
      name: 'session.transcript',
      requestId,
      generation: service.generation,
      payload,
    });
    const first = service.handle(request('shared-read', { target }));
    const duplicate = service.handle(request('shared-read', { target }));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    release();
    expect((await first).ok).toBe(true);
    const second = await duplicate;
    expect(second.ok && second.result.total).toBe(1);

    await vi.waitFor(() => expect((service as any).queries.size).toBe(0));
    expect((service as any).queryIdentities.get('shared-read')).toHaveLength(64);
    messages[0] = { role: 'user', content: 'second', timestamp: 2 };
    const refreshed = await service.handle(request('shared-read', { target }));
    expect(refreshed.ok && refreshed.result.messages[0].content).toBe('second');
    expect(read).toHaveBeenCalledTimes(2);

    const conflict = await service.handle(request('shared-read', { target, limit: 1 }));
    expect(conflict).toMatchObject({ ok: false, error: { code: 'REQUEST_ID_CONFLICT' } });
    expect(read).toHaveBeenCalledTimes(2);

    read.mockImplementationOnce(async () => {
      throw new Error('query failed');
    });
    expect(await service.handle(request('failed-read', { target }))).toMatchObject({ ok: false });
    expect((service as any).queries.size).toBe(0);
    const retried = await service.handle(request('failed-read', { target }));
    expect(retried.ok).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);

    const revision = await runtime.manager.sessionRevision(session.id);
    read.mockImplementationOnce(async (...args) => {
      await persistence.sessions.saveTranscript({
        sessionId: session.id,
        messages: [...messages],
        updatedAt: 3,
      });
      return original(...args);
    });
    expect(
      await service.handle(request('changed-read', { target, expectedRevision: revision })),
    ).toMatchObject({
      ok: false,
      error: { code: 'TRANSCRIPT_REVISION_CHANGED' },
    });

    const stale = await service.handle({
      ...request('stale-read', { target }),
      generation: 'old-generation',
    });
    expect(stale).toMatchObject({ ok: false, error: { code: 'SERVICE_GENERATION_MISMATCH' } });
  } finally {
    await service.close();
    db.close();
  }
});
