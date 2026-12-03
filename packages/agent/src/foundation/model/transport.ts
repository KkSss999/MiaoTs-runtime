// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { ExecutionJson } from '../contracts/execution/index';

import type { HostExecutionScope, HostModelTransportPort } from '../contracts/host/index';

import type { ModelProtocol } from './canonical';

/**
 * The narrow transport model-system is allowed to use.
 *
 * It receives an already-built provider payload and yields protocol-native JSON
 * frames in order. It never receives a credential, a filesystem path or a
 * global environment: the Host implementation resolves authentication, network
 * policy and diagnostics. Chunks are awaited, so a slow consumer applies
 * backpressure instead of letting an unbounded stream accumulate.
 */
export interface ModelTransportRequest {
  callId: string;
  /** The resolved model configuration the Host authorises for this call. */
  modelConfigurationId: string;
  protocol: ModelProtocol;
  payload: ExecutionJson;
}

export interface ModelTransportPort {
  request(
    request: ModelTransportRequest,
    signal: AbortSignal,
    onFrame: (frame: ExecutionJson) => Promise<void>,
  ): Promise<ExecutionJson>;
}

/**
 * Adapt the Host contract (the framework host port) onto this port.
 *
 * The Host port carries the privileged execution scope; model-system only ever
 * sees the resolved payload and the frames.
 */
export function fromHostModelTransport(
  port: HostModelTransportPort,
  scope: HostExecutionScope,
): ModelTransportPort {
  return {
    request(request, signal, onFrame) {
      return port.request(request, { ...scope, signal }, onFrame);
    },
  };
}

/** The identifier the transport receives. Credentials are resolved from the provider, not here. */
export function modelConfigurationId(providerId: string, modelId: string): string {
  return providerId + '/' + modelId;
}

export function parseModelConfigurationId(id: string): { providerId: string; modelId: string } {
  const separator = id.indexOf('/');
  if (separator <= 0 || separator === id.length - 1)
    throw new Error('MODEL_CONFIGURATION_ID_INVALID');
  return { providerId: id.slice(0, separator), modelId: id.slice(separator + 1) };
}
