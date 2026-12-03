import type { AgentServiceEndpoint, AgentServiceTransport } from '../contracts/agent-service';
import { readAgentServiceRequest, serviceWireCopy } from './protocol';

/** Use the exact same wire contract in-process; the endpoint remains the sole state authority. */
export function createInProcessAgentTransport(
  endpoint: AgentServiceEndpoint,
): AgentServiceTransport {
  return {
    request: async (request) =>
      serviceWireCopy(await endpoint.handle(readAgentServiceRequest(request))),
    subscribe: (input, listener, onError) =>
      endpoint.subscribe(serviceWireCopy(input), (event) => {
        try {
          listener(serviceWireCopy(event));
        } catch (error) {
          onError?.(error);
        }
      }),
  };
}
