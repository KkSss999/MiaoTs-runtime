/**
 * Conversation stream timeouts: an explicit Host option wins, then the developer/test env
 * override, then the product default. They are resolved once when the runtime is constructed,
 * so changing a setting takes a new runtime; nothing re-reads the environment mid-stream.
 */
export interface StreamTimeoutOptions {
  httpTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  totalStreamTimeoutMs?: number;
}

export interface StreamTimeouts {
  httpTimeoutMs: number;
  streamIdleTimeoutMs: number;
  /** Absent means the stream has no total budget; only the two idle guards apply. */
  totalStreamTimeoutMs: number | undefined;
}

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

export function resolveStreamTimeouts(
  options: StreamTimeoutOptions,
  env: NodeJS.ProcessEnv,
): StreamTimeouts {
  return {
    httpTimeoutMs:
      options.httpTimeoutMs ??
      envMilliseconds(env.MIAO_AGENT_HTTP_TIMEOUT_MS) ??
      DEFAULT_HTTP_TIMEOUT_MS,
    streamIdleTimeoutMs:
      options.streamIdleTimeoutMs ??
      envMilliseconds(env.MIAO_AGENT_STREAM_IDLE_TIMEOUT_MS) ??
      DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    totalStreamTimeoutMs:
      options.totalStreamTimeoutMs ?? envMilliseconds(env.MIAO_AGENT_TOTAL_STREAM_TIMEOUT_MS),
  };
}

/** An unset or non-numeric override leaves the default; zero is a real value, not "unset". */
function envMilliseconds(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
