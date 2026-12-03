// Framework dependency slice; preserves legacy persisted shapes during adoption.
import type { ExecutionAuthorityRef, ExecutionBinding } from '../execution/identity';

import type { ExecutionJson } from '../execution/values';

import type { HostLeaseRef } from './environment';

/** Privileged Host-side context, unavailable to executors/model arguments. */
export interface HostExecutionScope {
  readonly binding: ExecutionBinding;
  readonly authority: ExecutionAuthorityRef;
  readonly environment: HostLeaseRef;
  readonly signal: AbortSignal;
}

export interface HostModelTransportPort {
  /** Model-system validates its canonical input codec; Host resolves credentials and network policy. */
  request(
    request: {
      callId: string;
      modelConfigurationId: string;
      protocol: string;
      payload: ExecutionJson;
    },
    scope: HostExecutionScope,
    onChunk: (payload: ExecutionJson) => Promise<void>,
  ): Promise<ExecutionJson>;
}
