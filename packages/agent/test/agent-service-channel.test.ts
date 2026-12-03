import { expect, it, vi } from './vitest-compat';
import {
  createAgentChannelTransport,
  type AgentServiceMessageChannel,
} from '../src/client/channel-transport';
import { bindAgentServiceChannel } from '../src/server/channel-endpoint';
import type {
  AgentServiceEndpoint,
  AgentServiceRequest,
  AgentServiceResponse,
} from '../src/contracts/agent-service';

function channels() {
  const messages = [new Set<(message: unknown) => void>(), new Set<(message: unknown) => void>()];
  const closes = [new Set<(reason?: unknown) => void>(), new Set<(reason?: unknown) => void>()];
  let connected = true;
  const ports = [0, 1].map((index) => ({
    send(value: unknown) {
      if (!connected) throw new Error('Disconnected');
      const copy = JSON.parse(JSON.stringify(value));
      queueMicrotask(() => {
        if (connected) for (const listener of messages[1 - index]!) listener(copy);
      });
    },
    onMessage(listener: (message: unknown) => void) {
      messages[index]!.add(listener);
      return () => {
        messages[index]!.delete(listener);
      };
    },
    onClose(listener: (reason?: unknown) => void) {
      closes[index]!.add(listener);
      return () => {
        closes[index]!.delete(listener);
      };
    },
  })) as [AgentServiceMessageChannel, AgentServiceMessageChannel];
  return {
    ports,
    disconnect() {
      connected = false;
      for (const listeners of closes)
        for (const listener of [...listeners]) listener(new Error('Disconnected'));
    },
  };
}
const request: AgentServiceRequest = {
  protocol: 1,
  kind: 'command',
  name: 'service.start',
  requestId: 'start',
  generation: null,
  payload: {},
};
const reply = (input: AgentServiceRequest): AgentServiceResponse =>
  ({
    protocol: 1,
    kind: 'response',
    operation: input.kind,
    name: input.name,
    requestId: input.requestId,
    generation: 'process-1',
    ok: true,
    result: {
      generation: 'process-1',
      state: 'ready',
      revision: 1,
      recoveryCompleted: true,
      admissionOpen: true,
    },
  }) as AgentServiceResponse;

it('uses the same validated request and response across a message channel', async () => {
  const { ports } = channels();
  const handle = vi.fn(async (input) => reply(input));
  const endpoint: AgentServiceEndpoint = { handle, subscribe: () => () => {} };
  const server = bindAgentServiceChannel(endpoint, ports[1]);
  const transport = createAgentChannelTransport(ports[0]);
  await expect(transport.request(request)).resolves.toEqual(reply(request));
  expect(handle).toHaveBeenCalledOnce();
  transport.dispose();
  await server.dispose();
});

it('does not retry or cancel service work after losing its response channel', async () => {
  const pair = channels();
  let finish!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const handle = vi.fn(async (input) => {
    entered();
    await gate;
    return reply(input);
  });
  const server = bindAgentServiceChannel({ handle, subscribe: () => () => {} }, pair.ports[1]);
  const transport = createAgentChannelTransport(pair.ports[0]);
  const waiting = transport.request(request);
  await started;
  pair.disconnect();
  await expect(waiting).rejects.toThrow('Disconnected');
  let drained = false;
  const disposing = server.dispose().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  finish();
  await disposing;
  expect(handle).toHaveBeenCalledOnce();
  transport.dispose();
});
