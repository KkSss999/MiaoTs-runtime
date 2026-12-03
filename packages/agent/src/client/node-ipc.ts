import type { AgentServiceMessageChannel } from './channel-transport';
import { serviceWireCopy } from './protocol';

/** Structural subset shared by a Node ChildProcess and a child's process IPC handle. */
export interface AgentServiceIpcPort {
  readonly connected?: boolean;
  send?(message: unknown, callback: (error: Error | null) => void): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

/** Adapts an existing authenticated IPC handle. It does not create or authorize a process. */
export function createNodeAgentServiceChannel(
  port: AgentServiceIpcPort,
): AgentServiceMessageChannel {
  return {
    send(value) {
      return new Promise<void>((resolve, reject) => {
        if (!port.send || port.connected === false) {
          reject(new Error('AGENT_SERVICE_IPC_DISCONNECTED'));
          return;
        }
        try {
          port.send(serviceWireCopy(value), (error) => (error ? reject(error) : resolve()));
        } catch (error) {
          reject(error);
        }
      });
    },
    onMessage(listener) {
      const receive = (value: unknown) => listener(value);
      port.on('message', receive);
      return () => {
        port.off('message', receive);
      };
    },
    onClose(listener) {
      let closed = false;
      const closedOnce = (reason?: unknown) => {
        if (!closed) {
          closed = true;
          listener(reason);
        }
      };
      const exited = (code: unknown, signal: unknown) =>
        closedOnce(new Error(`AGENT_SERVICE_PROCESS_EXITED:${String(code)}:${String(signal)}`));
      port.on('disconnect', closedOnce);
      port.on('error', closedOnce);
      port.on('exit', exited);
      if (port.connected === false) closedOnce(new Error('AGENT_SERVICE_IPC_DISCONNECTED'));
      return () => {
        port.off('disconnect', closedOnce);
        port.off('error', closedOnce);
        port.off('exit', exited);
      };
    },
  };
}
