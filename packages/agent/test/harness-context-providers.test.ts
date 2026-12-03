import { describe, expect, it, vi } from './vitest-compat';
import { HarnessContextRegistry } from '../src/harness/contexts';

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe('one Context registry for local and remote providers', () => {
  it('retains synchronous readers and marks an unspecified source as untrusted', () => {
    const registry = new HarnessContextRegistry<{ name: string }>();
    registry.register({
      id: 'facts',
      version: 1,
      description: 'Session facts',
      read: (input) => input.name,
    });
    const prepared = registry.read(['facts'], registry.versions(), { name: 'current' });
    expect(prepared.text).toBe('current');
    expect(prepared.sections[0]?.source).toMatchObject({
      id: 'facts',
      version: 1,
      trust: 'untrusted',
    });
    expect(prepared.sections[0]?.contributions).toEqual([
      { id: 'facts', kind: 'instruction', text: 'current' },
    ]);
  });

  it('preserves stable provider order, exact source versions and detached remote contributions', async () => {
    const registry = new HarnessContextRegistry<{}>();
    const contribution = {
      id: 'remote-fact',
      kind: 'instruction' as const,
      text: 'observed remote data',
    };
    const read = vi.fn(async (_input, request) => ({
      contributions: [contribution],
      source: request.source,
    }));
    registry.register({
      id: 'remote',
      version: 2,
      description: 'Remote source',
      order: -1,
      location: 'remote',
      source: {
        id: 'remote-source',
        version: 'revision-7',
        trust: 'untrusted',
        uri: 'https://source.test/context',
      },
      read,
    });
    registry.register({
      id: 'local',
      version: 1,
      description: 'Host facts',
      source: { id: 'host', version: 1, trust: 'host' },
      read: () => 'host fact',
    });
    const signal = new AbortController().signal;
    const prepared = await registry.readAsync(
      registry.list().map((provider) => provider.id),
      registry.versions(),
      {},
      { signal },
    );
    expect(registry.list().map((provider) => provider.id)).toEqual(['remote', 'local']);
    expect(prepared.sections[0]?.source).toMatchObject({
      id: 'remote-source',
      version: 'revision-7',
      trust: 'untrusted',
    });
    expect(read).toHaveBeenCalledWith({}, expect.objectContaining({ signal }));
    contribution.text = 'late mutation';
    expect(prepared.sections[0]?.text).toBe('observed remote data');
    expect(prepared.sections[0]?.contributions).toEqual([
      { id: 'remote-fact', kind: 'instruction', text: 'observed remote data' },
    ]);
    expect(() => registry.read(['remote'], registry.versions(), {})).toThrow('ASYNC_REQUIRED');
    expect(read).toHaveBeenCalledOnce();
  });

  it('stops before dispatch when cancelled, and does not accept a late remote answer', async () => {
    const registry = new HarnessContextRegistry<{}>(),
      response = pending<string>();
    const read = vi.fn(() => response.promise);
    registry.register({
      id: 'remote',
      version: 1,
      description: 'Remote read',
      location: 'remote',
      source: {
        id: 'external',
        version: 'v1',
        trust: 'untrusted',
        uri: 'https://source.test/context',
      },
      read,
    });
    const beforeDispatch = new AbortController();
    const skipped = registry.readAsync(
      ['remote'],
      registry.versions(),
      {},
      { signal: beforeDispatch.signal },
    );
    beforeDispatch.abort(new Error('cancelled before dispatch'));
    await expect(skipped).rejects.toThrow('cancelled before dispatch');
    expect(read).not.toHaveBeenCalled();
    const inFlight = new AbortController();
    const result = registry.readAsync(
      ['remote'],
      registry.versions(),
      {},
      { signal: inFlight.signal },
    );
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    inFlight.abort(new Error('remote read cancelled'));
    await expect(result).rejects.toThrow('remote read cancelled');
    response.resolve('late response');
  });

  it('rejects source substitution and registration replacement during a read', async () => {
    const registry = new HarnessContextRegistry<{}>();
    registry.register({
      id: 'substitution',
      version: 1,
      description: 'Untrusted provider',
      source: { id: 'source', version: 'v1', trust: 'untrusted' },
      read: () => ({
        text: 'source text',
        source: { id: 'source', version: 'v1', trust: 'framework' },
      }),
    });
    await expect(registry.readAsync(['substitution'], registry.versions(), {})).rejects.toThrow(
      'SOURCE_CHANGED',
    );
    const response = pending<string>();
    const remove = registry.register({
      id: 'replace',
      version: 1,
      description: 'Old generation',
      read: () => response.promise,
    });
    const result = registry.readAsync(['replace'], registry.versions(), {});
    await Promise.resolve();
    remove();
    registry.register({
      id: 'replace',
      version: 1,
      description: 'New generation',
      read: () => 'new facts',
    });
    response.resolve('old facts');
    await expect(result).rejects.toThrow('CONTEXT_CHANGED');
  });
});
