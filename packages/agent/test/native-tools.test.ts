import { expect, it, vi } from './vitest-compat';
import { createNativeTools, createNativeToolResultAuthority } from '../src/native-tools';
import { validateToolArguments } from '../src/model/native';
import type {
  WorkspaceFileExecLease,
  WorkspaceFileExecResult,
  WorkspaceFileExecServicePort,
} from '../src/contracts/file-exec';

const binding = {
  workspaceId: 'workspace',
  agentId: 'agent',
  sessionId: 'session',
  taskId: 'task',
  executionId: 'execution',
  generation: 'process',
};
function fixture() {
  const issued = new WeakSet<object>();
  const invoke = vi.fn(
    async (_args: unknown, invocation: { callId: string; operationId: string }) => {
      const result = {
        schema: 'miao.file-exec.result/1',
        operationId: invocation.operationId,
        callId: invocation.callId,
        leaseId: 'lease',
        subject: { binding },
        generation: 'process',
        tool: 'file_read',
        status: 'returned',
        effect: 'none',
        value: {
          kind: 'image',
          path: 'image.png',
          data: 'cGl4ZWxz',
          mimeType: 'image/png',
          version: 'version',
          bytes: 6,
        },
        receipt: { id: invocation.callId },
      } as WorkspaceFileExecResult;
      issued.add(result);
      return result;
    },
  );
  const service = {
    verifyResult: (value: unknown) => !!value && typeof value === 'object' && issued.has(value),
  } as WorkspaceFileExecServicePort;
  const lease = { id: 'lease', read: invoke } as unknown as WorkspaceFileExecLease;
  const acquire = vi.fn(() => lease);
  return { service, invoke, acquire };
}

it('offers exactly four native schemas with path inputs and explicit read replay policy', () => {
  const f = fixture(),
    tools = createNativeTools(f.service, { lease: f.acquire });
  expect(tools.map((tool) => tool.name)).toEqual(['exec', 'file_read', 'file_write', 'file_edit']);
  const read = tools[1]!;
  expect(read).toMatchObject({ executionMode: 'parallel', replay: 'safe' });
  expect(() =>
    validateToolArguments(read, {
      id: 'read',
      name: read.name,
      arguments: { path: 'a.md', offset: 2, limit: 10 },
    }),
  ).not.toThrow();
  expect(() =>
    validateToolArguments(read, {
      id: 'read',
      name: read.name,
      arguments: { resource: 'data://custom', operation: 'lookup' },
    }),
  ).toThrow();
  expect(
    tools.filter((tool) => tool.name !== 'file_read').every((tool) => tool.replay === 'never'),
  ).toBe(true);
  expect(() =>
    createNativeTools(f.service, { lease: f.acquire, operations: ['file_read', 'file_read'] }),
  ).toThrow('NATIVE_TOOL_CONFIGURATION_INVALID');
});

it('binds one call to the authenticated lease and preserves its exact service-issued receipt', async () => {
  const f = fixture(),
    abort = new AbortController();
  const read = createNativeTools(f.service, { lease: f.acquire, operations: ['file_read'] })[0]!;
  const args = { path: 'image.png' };
  const returned = await read.execute('call', args, abort.signal);
  expect(f.acquire).toHaveBeenCalledWith({
    tool: 'file_read',
    callId: 'call',
    signal: abort.signal,
  });
  expect(f.invoke).toHaveBeenCalledWith(
    args,
    expect.objectContaining({
      operationId: expect.stringMatching(/^native_/),
      callId: 'call',
      signal: abort.signal,
    }),
  );
  expect(returned.details).toBe(await f.invoke.mock.results[0]!.value);
  expect(Object.isFrozen(returned)).toBe(true);
});

it('discloses image pixels only to an image-capable model and keeps base64 out of text', async () => {
  const f = fixture();
  for (const images of [true, false]) {
    const read = createNativeTools(f.service, {
      lease: f.acquire,
      operations: ['file_read'],
      images,
    })[0]!;
    const returned = await read.execute(`call-${images}`, { path: 'image.png' });
    expect(returned.content.filter((part) => part.type === 'image')).toEqual(
      images ? [{ type: 'image', data: 'cGl4ZWxz', mimeType: 'image/png' }] : [],
    );
    expect(JSON.stringify(returned.content.filter((part) => part.type === 'text'))).not.toContain(
      'cGl4ZWxz',
    );
  }
});

it('rejects forged results and a genuine receipt replayed under another call or execution', async () => {
  const f = fixture(),
    read = createNativeTools(f.service, { lease: f.acquire, operations: ['file_read'] })[0]!;
  const result = await read.execute('call', { path: 'image.png' });
  const authority = createNativeToolResultAuthority(f.service, () => ({
    binding,
    generation: binding.generation,
  }));
  const call = { toolName: 'file_read', toolCallId: 'call', args: { path: 'image.png' } };
  expect(authority.retainResult!(result, call)).toBe(result);
  expect(
    authority.retainResult!({ ...result, details: structuredClone(result.details) }, call),
  ).toBeUndefined();
  expect(authority.retainResult!(result, { ...call, toolCallId: 'other' })).toBeUndefined();
  const other = createNativeToolResultAuthority(f.service, () => ({
    binding: { ...binding, executionId: 'other' },
    generation: binding.generation,
  }));
  expect(other.retainResult!(result, call)).toBeUndefined();
  const forged = createNativeTools(
    { verifyResult: () => false } as unknown as WorkspaceFileExecServicePort,
    { lease: f.acquire, operations: ['file_read'] },
  )[0]!;
  await expect(forged.execute('forged', { path: 'image.png' })).rejects.toThrow(
    'NATIVE_TOOL_RESULT_UNTRUSTED',
  );
});

it('refuses an already cancelled call before acquiring a lease', async () => {
  const f = fixture(),
    abort = new AbortController();
  abort.abort(new Error('cancelled'));
  const read = createNativeTools(f.service, { lease: f.acquire, operations: ['file_read'] })[0]!;
  await expect(read.execute('call', { path: 'image.png' }, abort.signal)).rejects.toThrow(
    'cancelled',
  );
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
});

it('answers a read with the text and one continuation line, receipt aside', async () => {
  // A whole receipt as the text made the file the smaller half of its own read.
  const issued = new WeakSet<object>();
  const result = {
    schema: 'miao.file-exec.result/1',
    operationId: 'native',
    callId: 'call',
    leaseId: 'lease',
    subject: { binding },
    generation: 'process',
    tool: 'file_read',
    status: 'returned',
    effect: 'observed',
    value: {
      kind: 'text',
      path: '/host/workspaces/hash/notes.md',
      text: 'line one\nline two',
      version: 'version',
      bytes: 18,
      totalBytes: 4_000,
      firstLine: 1,
      lastLine: 2,
      totalLines: 174,
      truncated: true,
      nextOffset: 3,
    },
    receipt: { id: 'call' },
  } as WorkspaceFileExecResult;
  issued.add(result);
  const service = {
    verifyResult: (value: unknown) => !!value && typeof value === 'object' && issued.has(value),
  } as WorkspaceFileExecServicePort;
  const lease = {
    id: 'lease',
    read: vi.fn(async () => result),
  } as unknown as WorkspaceFileExecLease;
  const read = createNativeTools(service, { lease: () => lease, operations: ['file_read'] })[0]!;
  const out = await read.execute('call', { path: 'notes.md' });
  const text = (out.content[0] as { text: string }).text;
  // The version is model-facing: file_write/file_edit ask for it as expectedVersion.
  expect(text).toBe(
    'line one\nline two\n\n[Showing lines 1-2 of 174. Use offset=3 to continue.]\n[version: version]',
  );
  expect(text).not.toContain('miao.file-exec.result/1');
  expect(out.details).toMatchObject({ status: 'returned' });
});

it('says what it did to a file instead of printing the envelope', async () => {
  const issued = new WeakSet<object>();
  const result = {
    schema: 'miao.file-exec.result/1',
    operationId: 'native',
    callId: 'call',
    leaseId: 'lease',
    subject: { binding },
    generation: 'process',
    tool: 'file_edit',
    status: 'returned',
    effect: 'committed',
    value: {
      kind: 'edit',
      path: '/host/workspaces/hash/notes.md',
      version: 'version',
      previousVersion: 'before',
      bytes: 20,
      changed: true,
      atomicity: 'atomic-replace',
      conditional: 'checked-before-commit',
      edits: 2,
    },
    receipt: { id: 'call' },
  } as WorkspaceFileExecResult;
  issued.add(result);
  const service = {
    verifyResult: (value: unknown) => !!value && typeof value === 'object' && issued.has(value),
  } as WorkspaceFileExecServicePort;
  const lease = {
    id: 'lease',
    edit: vi.fn(async () => result),
  } as unknown as WorkspaceFileExecLease;
  const edit = createNativeTools(service, { lease: () => lease, operations: ['file_edit'] })[0]!;
  const out = await edit.execute('call', { path: 'notes.md', edits: [] });
  expect((out.content[0] as { text: string }).text).toBe(
    'Successfully replaced 2 block(s) in notes.md.\n[version: version]',
  );
});

it('shows what a failed command printed, not only why it failed', async () => {
  const issued = new WeakSet<object>();
  const result = {
    schema: 'miao.file-exec.result/1',
    operationId: 'native',
    callId: 'call',
    leaseId: 'lease',
    subject: { binding },
    generation: 'process',
    tool: 'exec',
    status: 'unknown',
    effect: 'unknown',
    value: {
      kind: 'exec',
      processMode: 'host-user',
      output: 'npm ERR! missing script: build',
      outputBytes: 30,
      truncated: false,
      settled: false,
    },
    error: { code: 'FILE_EXEC_EXEC_UNCERTAIN', message: 'Host command effects are not proven.' },
    receipt: { id: 'call' },
  } as WorkspaceFileExecResult;
  issued.add(result);
  const service = {
    verifyResult: (value: unknown) => !!value && typeof value === 'object' && issued.has(value),
  } as WorkspaceFileExecServicePort;
  const lease = {
    id: 'lease',
    exec: vi.fn(async () => result),
  } as unknown as WorkspaceFileExecLease;
  const exec = createNativeTools(service, { lease: () => lease, operations: ['exec'] })[0]!;
  const out = await exec
    .execute('call', { command: 'npm run build' })
    .catch((error: Error) => error);
  const text =
    out instanceof Error
      ? ((out as unknown as { toolResult: { content: Array<{ text: string }> } }).toolResult
          .content[0]?.text ?? '')
      : ((out as { content: Array<{ text: string }> }).content[0]?.text ?? '');
  expect(text).toContain('FILE_EXEC_EXEC_UNCERTAIN');
  expect(text).toContain('npm ERR! missing script: build');
});
