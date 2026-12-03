import type { AgentServiceEndpoint } from '../contracts/agent-service';
import { readAgentServiceRequest, serviceWireCopy } from '../client/protocol';
import {
  AGENT_CHANNEL_FORMAT,
  channelRecord,
  readChannelSubscription,
  type AgentServiceMessageChannel,
} from '../client/channel-transport';

/** Bind an existing service authority to authenticated IPC. Disconnect never silently stops a Task. */
export function bindAgentServiceChannel(
  endpoint: AgentServiceEndpoint,
  channel: AgentServiceMessageChannel,
  options: { maxPending?: number; maxSubscriptions?: number } = {},
): { dispose(): Promise<void> } {
  const maxPending = options.maxPending ?? 256,
    maxSubscriptions = options.maxSubscriptions ?? 128;
  if (![maxPending, maxSubscriptions].every((value) => Number.isSafeInteger(value) && value > 0))
    throw new Error('AGENT_CHANNEL_OPTIONS_INVALID');
  const calls = new Set<Promise<unknown>>(),
    subscriptions = new Map<string, () => void>();
  let closed = false,
    closing: Promise<void> | undefined;
  let unlisten = () => {},
    unclose = () => {};
  const error = (id: string) =>
    channel.send({ format: AGENT_CHANNEL_FORMAT, kind: 'transport-error', id });
  const closeAdmission = () => {
    if (closed) return;
    closed = true;
    unlisten();
    unclose();
    for (const release of subscriptions.values()) release();
    subscriptions.clear();
  };
  unlisten = channel.onMessage((raw) => {
    if (closed) return;
    let frame: Record<string, unknown>;
    try {
      frame = serviceWireCopy(raw) as Record<string, unknown>;
      if (
        !channelRecord(frame) ||
        frame.format !== AGENT_CHANNEL_FORMAT ||
        typeof frame.id !== 'string' ||
        !frame.id ||
        frame.id.length > 200
      )
        throw new Error('AGENT_CHANNEL_FRAME_INVALID');
    } catch {
      closeAdmission();
      return;
    }
    const id = frame.id as string;
    if (frame.kind === 'unsubscribe') {
      subscriptions.get(id)?.();
      subscriptions.delete(id);
      return;
    }
    if (frame.kind === 'subscribe') {
      try {
        if (subscriptions.size >= maxSubscriptions || subscriptions.has(id))
          throw new Error('AGENT_CHANNEL_BUSY');
        const input = readChannelSubscription(frame.value);
        const release = endpoint.subscribe(input, (event) => {
          if (closed) return;
          void Promise.resolve()
            .then(() =>
              channel.send({
                format: AGENT_CHANNEL_FORMAT,
                kind: 'event',
                id,
                value: serviceWireCopy(event),
              }),
            )
            .catch(() => {
              subscriptions.get(id)?.();
              subscriptions.delete(id);
            });
        });
        subscriptions.set(id, release);
      } catch {
        void Promise.resolve()
          .then(() => error(id))
          .catch(closeAdmission);
      }
      return;
    }
    if (frame.kind !== 'request' || calls.size >= maxPending) {
      void Promise.resolve()
        .then(() => error(id))
        .catch(closeAdmission);
      return;
    }
    const call = Promise.resolve()
      .then(async () => {
        const request = readAgentServiceRequest(frame.value);
        const response = await endpoint.handle(request);
        if (!closed)
          await channel.send({
            format: AGENT_CHANNEL_FORMAT,
            kind: 'response',
            id,
            value: serviceWireCopy(response),
          });
      })
      .catch(async () => {
        if (!closed) await error(id);
      });
    calls.add(call);
    void call.finally(() => calls.delete(call)).catch(closeAdmission);
  });
  unclose = channel.onClose(closeAdmission);
  if (closed) {
    unlisten();
    unclose();
  }
  return {
    dispose() {
      if (closing) return closing;
      closeAdmission();
      closing = Promise.allSettled([...calls]).then(() => undefined);
      return closing;
    },
  };
}
