import { randomUUID } from 'node:crypto';
import type {
  AgentServiceRequest,
  AgentServiceSubscription,
  AgentServiceTransport,
} from '../contracts/agent-service';
import {
  readAgentServiceRequest,
  readAgentServiceResponse,
  readAgentServiceEvent,
  serviceWireCopy,
} from './protocol';

/** An authenticated host supplies the IPC/MessagePort connection; this port grants no capabilities. */
export interface AgentServiceMessageChannel {
  send(message: unknown): void | Promise<void>;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: (reason?: unknown) => void): () => void;
}
export const AGENT_CHANNEL_FORMAT = 'miao.agent-service.channel/1' as const;
export interface AgentChannelTransportOptions {
  requestTimeoutMs?: number;
  maxPending?: number;
}
export interface AgentChannelTransport extends AgentServiceTransport {
  dispose(): void;
}
export function channelRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
export function readChannelSubscription(value: unknown): AgentServiceSubscription {
  if (
    !channelRecord(value) ||
    Object.keys(value).some(
      (key) =>
        !['generation', 'afterSequence', 'workspaceId', 'agentId', 'sessionId'].includes(key),
    ) ||
    !(
      (typeof value.generation === 'string' && value.generation.length > 0) ||
      (typeof value.generation === 'number' && Number.isFinite(value.generation))
    ) ||
    (value.afterSequence !== undefined &&
      (!Number.isSafeInteger(value.afterSequence) || Number(value.afterSequence) < 0)) ||
    ['workspaceId', 'agentId', 'sessionId'].some(
      (key) =>
        value[key] !== undefined &&
        (typeof value[key] !== 'string' || !(value[key] as string).trim()),
    )
  )
    throw new Error('AGENT_CHANNEL_SUBSCRIPTION_INVALID');
  return serviceWireCopy(value) as unknown as AgentServiceSubscription;
}

/** No retry or task authority. A lost response remains unknown until request.get reconciles it. */
export function createAgentChannelTransport(
  channel: AgentServiceMessageChannel,
  options: AgentChannelTransportOptions = {},
): AgentChannelTransport {
  const max = options.maxPending ?? 256;
  if (
    !Number.isSafeInteger(max) ||
    max < 1 ||
    (options.requestTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.requestTimeoutMs) || options.requestTimeoutMs < 1))
  )
    throw new Error('AGENT_CHANNEL_OPTIONS_INVALID');
  const pending = new Map<
    string,
    {
      request: AgentServiceRequest;
      resolve(value: unknown): void;
      reject(error: unknown): void;
      release(): void;
    }
  >();
  const subscriptions = new Map<
    string,
    { listener(event: unknown): void; onError?(error: unknown): void }
  >();
  let closed = false;
  let unlisten = () => {},
    unclose = () => {};
  const disconnect = (reason: unknown = new Error('AGENT_CHANNEL_CLOSED')) => {
    if (closed) return;
    closed = true;
    unlisten();
    unclose();
    for (const call of pending.values()) {
      call.release();
      call.reject(reason);
    }
    pending.clear();
    const listeners = [...subscriptions.values()];
    subscriptions.clear();
    for (const item of listeners)
      try {
        item.onError?.(reason);
      } catch {
        /* observer ownership is local */
      }
  };
  unlisten = channel.onMessage((raw) => {
    if (closed) return;
    let frame: Record<string, unknown>;
    try {
      frame = serviceWireCopy(raw) as Record<string, unknown>;
      if (
        !channelRecord(frame) ||
        frame.format !== AGENT_CHANNEL_FORMAT ||
        typeof frame.id !== 'string'
      )
        throw new Error('AGENT_CHANNEL_FRAME_INVALID');
      if (frame.kind === 'response') {
        const call = pending.get(frame.id);
        if (!call) return;
        const response = readAgentServiceResponse(frame.value, call.request);
        pending.delete(frame.id);
        call.release();
        call.resolve(response);
      } else if (frame.kind === 'event') {
        const subscription = subscriptions.get(frame.id);
        if (!subscription) return;
        const event = readAgentServiceEvent(frame.value);
        try {
          subscription.listener(event);
        } catch {
          /* client observer cannot change the service */
        }
      } else if (frame.kind === 'transport-error') {
        const error = new Error('AGENT_CHANNEL_REMOTE_FAILURE');
        const call = pending.get(frame.id);
        if (call) {
          pending.delete(frame.id);
          call.release();
          call.reject(error);
        }
        const subscription = subscriptions.get(frame.id);
        if (subscription) {
          subscriptions.delete(frame.id);
          subscription.onError?.(error);
        }
      } else throw new Error('AGENT_CHANNEL_FRAME_INVALID');
    } catch (error) {
      disconnect(error);
    }
  });
  unclose = channel.onClose((reason) => disconnect(reason));
  if (closed) {
    unlisten();
    unclose();
  }
  return {
    request(raw, callOptions) {
      if (closed) return Promise.reject(new Error('AGENT_CHANNEL_CLOSED'));
      if (pending.size >= max) return Promise.reject(new Error('AGENT_CHANNEL_BUSY'));
      const request = readAgentServiceRequest(serviceWireCopy(raw));
      if (callOptions?.signal?.aborted)
        return Promise.reject(
          callOptions.signal.reason ?? new Error('AGENT_CHANNEL_WAIT_CANCELLED'),
        );
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cancelWait = () => {
          const call = pending.get(id);
          if (!call) return;
          pending.delete(id);
          call.release();
          reject(callOptions?.signal?.reason ?? new Error('AGENT_CHANNEL_WAIT_CANCELLED'));
        };
        const release = () => {
          if (timer) clearTimeout(timer);
          callOptions?.signal?.removeEventListener('abort', cancelWait);
        };
        pending.set(id, { request, resolve, reject, release });
        callOptions?.signal?.addEventListener('abort', cancelWait, { once: true });
        if (options.requestTimeoutMs !== undefined)
          timer = setTimeout(() => {
            pending.delete(id);
            release();
            reject(new Error('AGENT_CHANNEL_RESPONSE_TIMEOUT'));
          }, options.requestTimeoutMs);
        // A failed send may already have dispatched. It never becomes a no-effect receipt.
        void Promise.resolve()
          .then(() => {
            if (!closed && pending.has(id))
              return channel.send({
                format: AGENT_CHANNEL_FORMAT,
                kind: 'request',
                id,
                value: request,
              });
          })
          .catch((error) => {
            const call = pending.get(id);
            if (!call) return;
            pending.delete(id);
            release();
            reject(error);
          });
      });
    },
    subscribe(input, listener, onError) {
      if (closed) throw new Error('AGENT_CHANNEL_CLOSED');
      const value = readChannelSubscription(input),
        id = randomUUID();
      subscriptions.set(id, { listener, onError });
      void Promise.resolve()
        .then(() => {
          if (!closed && subscriptions.has(id))
            return channel.send({ format: AGENT_CHANNEL_FORMAT, kind: 'subscribe', id, value });
        })
        .catch((error) => {
          const item = subscriptions.get(id);
          subscriptions.delete(id);
          try {
            item?.onError?.(error);
          } catch {
            /* observer ownership is local */
          }
        });
      return () => {
        if (!subscriptions.delete(id) || closed) return;
        void Promise.resolve()
          .then(() => channel.send({ format: AGENT_CHANNEL_FORMAT, kind: 'unsubscribe', id }))
          .catch(() => undefined);
      };
    },
    dispose: () => {
      if (closed) return;
      for (const id of subscriptions.keys())
        void Promise.resolve()
          .then(() => channel.send({ format: AGENT_CHANNEL_FORMAT, kind: 'unsubscribe', id }))
          .catch(() => undefined);
      disconnect();
    },
  };
}
