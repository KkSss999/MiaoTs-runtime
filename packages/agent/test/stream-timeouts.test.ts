import { describe, expect, it } from './vitest-compat';
import { resolveStreamTimeouts } from '../src/runtime/stream-timeouts';

describe('conversation stream timeouts', () => {
  it('defaults to a 30s request and 60s idle guard with no total budget', () => {
    expect(resolveStreamTimeouts({}, {})).toEqual({
      httpTimeoutMs: 30_000,
      streamIdleTimeoutMs: 60_000,
      totalStreamTimeoutMs: undefined,
    });
  });

  it('lets an explicit Host option win over the environment', () => {
    expect(
      resolveStreamTimeouts(
        { httpTimeoutMs: 5_000, streamIdleTimeoutMs: 7_000, totalStreamTimeoutMs: 9_000 },
        {
          MIAO_AGENT_HTTP_TIMEOUT_MS: '1',
          MIAO_AGENT_STREAM_IDLE_TIMEOUT_MS: '2',
          MIAO_AGENT_TOTAL_STREAM_TIMEOUT_MS: '3',
        },
      ),
    ).toEqual({ httpTimeoutMs: 5_000, streamIdleTimeoutMs: 7_000, totalStreamTimeoutMs: 9_000 });
  });

  it('reads numeric environment overrides, including the optional total budget', () => {
    expect(
      resolveStreamTimeouts(
        {},
        {
          MIAO_AGENT_HTTP_TIMEOUT_MS: '12000',
          MIAO_AGENT_STREAM_IDLE_TIMEOUT_MS: '45000',
          MIAO_AGENT_TOTAL_STREAM_TIMEOUT_MS: '600000',
        },
      ),
    ).toEqual({
      httpTimeoutMs: 12_000,
      streamIdleTimeoutMs: 45_000,
      totalStreamTimeoutMs: 600_000,
    });
  });

  it('ignores a non-numeric override instead of dropping the guard', () => {
    expect(
      resolveStreamTimeouts(
        {},
        {
          MIAO_AGENT_HTTP_TIMEOUT_MS: 'soon',
          MIAO_AGENT_STREAM_IDLE_TIMEOUT_MS: 'later',
          MIAO_AGENT_TOTAL_STREAM_TIMEOUT_MS: 'eventually',
        },
      ),
    ).toEqual({
      httpTimeoutMs: 30_000,
      streamIdleTimeoutMs: 60_000,
      totalStreamTimeoutMs: undefined,
    });
  });

  it('honours an explicit zero: it means zero, not "unset"', () => {
    expect(
      resolveStreamTimeouts(
        { httpTimeoutMs: 0, streamIdleTimeoutMs: 0, totalStreamTimeoutMs: 0 },
        {},
      ),
    ).toEqual({ httpTimeoutMs: 0, streamIdleTimeoutMs: 0, totalStreamTimeoutMs: 0 });
  });
});
