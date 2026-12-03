import { describe, expect, it, vi } from './vitest-compat';
import type { HarnessOwnerRequest } from '../src/foundation/contracts';
import {
  HarnessGateway,
  HarnessGatewayAnswerConflictError,
  HarnessGatewayAuthenticationError,
  HarnessGatewayAuthorizationError,
  HarnessGatewayRequestError,
  type HarnessGatewayHost,
} from '../src/harness/gateway';

function ownerRequest(overrides: Partial<HarnessOwnerRequest> = {}): HarnessOwnerRequest {
  return {
    kind: 'owner_request',
    id: 'ask-1',
    revision: 0,
    createdAt: 10,
    updatedAt: 10,
    workspaceId: 'workspace-trusted',
    sessionId: 'session-trusted',
    agentId: 'agent-trusted',
    storeId: null,
    taskId: 'task-trusted',
    executionId: 'execution-trusted',
    toolCallId: 'call-1',
    question: 'Continue?',
    options: ['Yes', 'No'],
    status: 'pending',
    answer: null,
    answeredAt: null,
    answerChannel: null,
    resumeState: 'live',
    checkpointReady: true,
    ...overrides,
  };
}

function createHost(requests: HarnessOwnerRequest[] = [ownerRequest()]): HarnessGatewayHost & {
  requests: HarnessOwnerRequest[];
  answerOwnerRequest: ReturnType<typeof vi.fn>;
  authenticate: ReturnType<typeof vi.fn>;
  listOwnerRequests: ReturnType<typeof vi.fn>;
} {
  const host = {
    requests,
    authenticate: vi.fn(() => ({
      workspaceId: 'workspace-trusted',
      channel: 'trusted-chat',
      actorId: 'owner-7',
    })),
    listOwnerRequests: vi.fn((workspaceId: string) =>
      host.requests.filter((request) => request.workspaceId === workspaceId),
    ),
    answerOwnerRequest: vi.fn(
      (workspaceId: string, sessionId: string, askId: string, answer: string, channel: string) => {
        const current = host.requests.find((request) => request.id === askId);
        if (!current || current.workspaceId !== workspaceId || current.sessionId !== sessionId)
          return;
        if (current.status === 'answered') {
          if (current.answer !== answer) throw new HarnessGatewayAnswerConflictError();
          return current;
        }
        const updated = ownerRequest({
          ...current,
          status: 'answered',
          answer,
          answerChannel: channel,
          answeredAt: 11,
          revision: current.revision + 1,
        });
        host.requests = host.requests.map((request) => (request.id === askId ? updated : request));
        return updated;
      },
    ),
  };
  return host;
}

describe('HarnessGateway', () => {
  it('requires host authentication and rejects missing principals', async () => {
    const host = createHost();
    host.authenticate.mockResolvedValue(null);
    const gateway = new HarnessGateway(host);
    await expect(gateway.listPending('opaque')).rejects.toBeInstanceOf(
      HarnessGatewayAuthenticationError,
    );
    expect(host.listOwnerRequests).not.toHaveBeenCalled();
  });

  it('lists only checkpointed pending requests in the authenticated workspace', async () => {
    const host = createHost([
      ownerRequest(),
      ownerRequest({ id: 'other-workspace', workspaceId: 'workspace-other' }),
      ownerRequest({ id: 'not-ready', checkpointReady: false }),
      ownerRequest({ id: 'already-answered', status: 'answered', answer: 'Yes' }),
    ]);
    const gateway = new HarnessGateway(host);
    const result = await gateway.listPending('opaque');
    expect(host.listOwnerRequests).toHaveBeenCalledWith('workspace-trusted');
    expect(result).toEqual([
      {
        id: 'ask-1',
        sessionId: 'session-trusted',
        question: 'Continue?',
        options: ['Yes', 'No'],
        askedAt: 10,
        taskId: 'task-trusted',
        executionId: 'execution-trusted',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('workspace-trusted');
    expect(JSON.stringify(result)).not.toContain('agent-trusted');
  });

  it('uses only authenticated channel and Runtime bindings when answering', async () => {
    const host = createHost();
    const gateway = new HarnessGateway(host);
    await gateway.answer('opaque', { sessionId: 'session-trusted', askId: 'ask-1', answer: 'Yes' });

    expect(host.answerOwnerRequest).toHaveBeenCalledWith(
      'workspace-trusted',
      'session-trusted',
      'ask-1',
      'Yes',
      'trusted-chat',
    );
    expect(host.requests[0]).toMatchObject({
      workspaceId: 'workspace-trusted',
      sessionId: 'session-trusted',
      agentId: 'agent-trusted',
      taskId: 'task-trusted',
      answer: 'Yes',
      answerChannel: 'trusted-chat',
    });
  });

  it('rejects session mismatches, workspace mismatches, and client-supplied identity or channel', async () => {
    const host = createHost();
    const gateway = new HarnessGateway(host);
    await expect(
      gateway.answer('opaque', { sessionId: 'other-session', askId: 'ask-1', answer: 'Yes' }),
    ).rejects.toBeInstanceOf(HarnessGatewayAuthorizationError);
    await expect(
      gateway.answer('opaque', {
        sessionId: 'session-trusted',
        askId: 'ask-1',
        answer: 'Yes',
        channel: 'forged',
      }),
    ).rejects.toBeInstanceOf(HarnessGatewayRequestError);
    await expect(
      gateway.answer('opaque', {
        sessionId: 'session-trusted',
        askId: 'ask-1',
        answer: 'Yes',
        workspaceId: 'forged',
      }),
    ).rejects.toBeInstanceOf(HarnessGatewayRequestError);
    host.requests[0] = ownerRequest({ workspaceId: 'workspace-other' });
    await expect(
      gateway.answer('opaque', { sessionId: 'session-trusted', askId: 'ask-1', answer: 'Yes' }),
    ).rejects.toBeInstanceOf(HarnessGatewayAuthorizationError);
    expect(host.answerOwnerRequest).not.toHaveBeenCalled();
  });

  it('keeps equal-answer retries idempotent and does not replace the accepted answer', async () => {
    const host = createHost();
    const gateway = new HarnessGateway(host);
    const input = { sessionId: 'session-trusted', askId: 'ask-1', answer: 'Yes' };
    await gateway.answer('opaque', input);
    const retry = await gateway.answer('opaque', input);
    expect(retry).toMatchObject({ answer: 'Yes', answerChannel: 'trusted-chat' });
    expect(host.answerOwnerRequest).toHaveBeenCalledOnce();
    await expect(gateway.answer('opaque', { ...input, answer: 'No' })).rejects.toBeInstanceOf(
      HarnessGatewayAnswerConflictError,
    );
    expect(host.requests[0]).toMatchObject({ answer: 'Yes', answerChannel: 'trusted-chat' });
  });
});
