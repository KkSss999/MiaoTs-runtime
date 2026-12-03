import { AnswerAskSchema, type HarnessOwnerRequest } from '../foundation/contracts/index';

export interface HarnessGatewayPrincipal {
  workspaceId: string;
  channel: string;
  actorId: string;
}

export interface HarnessGatewayPendingAsk {
  id: string;
  sessionId: string;
  question: string;
  options: string[];
  askedAt: number;
  taskId: string;
  executionId: string;
}

type MaybePromise<T> = T | Promise<T>;

/** Host-owned authentication and Runtime-owned owner-request operations. */
export interface HarnessGatewayHost {
  authenticate(opaqueCredential: unknown): MaybePromise<HarnessGatewayPrincipal | null>;
  listOwnerRequests(workspaceId: string): MaybePromise<readonly HarnessOwnerRequest[]>;
  answerOwnerRequest(
    workspaceId: string,
    sessionId: string,
    askId: string,
    answer: string,
    channel: string,
  ): MaybePromise<HarnessOwnerRequest | void>;
}

export class HarnessGatewayAuthenticationError extends Error {
  constructor() {
    super('A valid gateway credential is required.');
    this.name = 'HarnessGatewayAuthenticationError';
  }
}

export class HarnessGatewayRequestError extends Error {
  constructor() {
    super('The gateway request is invalid.');
    this.name = 'HarnessGatewayRequestError';
  }
}

export class HarnessGatewayAuthorizationError extends Error {
  constructor() {
    super('The owner request is unavailable to this principal.');
    this.name = 'HarnessGatewayAuthorizationError';
  }
}

export class HarnessGatewayAnswerConflictError extends Error {
  constructor() {
    super('The owner request already has a different answer.');
    this.name = 'HarnessGatewayAnswerConflictError';
  }
}

/**
 * Pure adapter for a future host transport. It owns no listener, socket, or
 * credential policy; callers must explicitly construct it with trusted host
 * callbacks.
 */
export class HarnessGateway {
  constructor(private readonly host: HarnessGatewayHost) {}

  async listPending(opaqueCredential: unknown): Promise<HarnessGatewayPendingAsk[]> {
    const principal = await this.principalFor(opaqueCredential);
    const requests = await this.host.listOwnerRequests(principal.workspaceId);
    return requests
      .filter(
        (request) =>
          request.workspaceId === principal.workspaceId &&
          request.status === 'pending' &&
          request.checkpointReady,
      )
      .map(toPendingAsk);
  }

  async answer(opaqueCredential: unknown, input: unknown): Promise<HarnessOwnerRequest | void> {
    const principal = await this.principalFor(opaqueCredential);
    const parsed = AnswerAskSchema.safeParse(input);
    if (!parsed.success) throw new HarnessGatewayRequestError();
    const { sessionId, askId, answer } = parsed.data;

    // The Runtime callback is authoritative for workspace/session/task/agent
    // bindings; client input supplies only the public ask selector and answer.
    const request = (await this.host.listOwnerRequests(principal.workspaceId)).find(
      (item) => item.id === askId,
    );
    if (
      !request ||
      request.workspaceId !== principal.workspaceId ||
      request.sessionId !== sessionId ||
      !request.checkpointReady ||
      ((request.productScope ||
        request.productEnrollment ||
        request.sellingScope ||
        request.operatingScope) &&
        !request.options.includes(answer))
    ) {
      throw new HarnessGatewayAuthorizationError();
    }
    if (request.status === 'answered') {
      if (request.answer === answer) return request;
      throw new HarnessGatewayAnswerConflictError();
    }
    if (request.status !== 'pending') throw new HarnessGatewayAuthorizationError();

    // channel comes only from the authenticated principal, never from payload.
    return this.host.answerOwnerRequest(
      principal.workspaceId,
      request.sessionId,
      request.id,
      answer,
      principal.channel,
    );
  }

  private async principalFor(opaqueCredential: unknown): Promise<HarnessGatewayPrincipal> {
    const principal = await this.host.authenticate(opaqueCredential);
    if (
      !principal ||
      !nonEmpty(principal.workspaceId) ||
      !nonEmpty(principal.channel) ||
      !nonEmpty(principal.actorId)
    ) {
      throw new HarnessGatewayAuthenticationError();
    }
    return principal;
  }
}

function toPendingAsk(request: HarnessOwnerRequest): HarnessGatewayPendingAsk {
  return {
    id: request.id,
    sessionId: request.sessionId,
    question: request.question,
    options: [...request.options],
    askedAt: request.createdAt,
    taskId: request.taskId,
    executionId: request.executionId,
  };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
