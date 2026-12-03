import path from 'node:path';
import type {
  WorkspaceFileExecAuthorizationInput,
  WorkspaceFileExecAuthorityProvider,
  WorkspaceFileExecAuthorize,
  WorkspaceFileExecPolicy,
} from '../contracts/file-exec';
import { contains, digest } from './domain';

function withinPolicy(
  requested: WorkspaceFileExecPolicy,
  granted: WorkspaceFileExecPolicy,
): boolean {
  if (
    !path.isAbsolute(granted.root) ||
    !contains(granted.root, requested.root) ||
    !requested.operations.every((operation) => granted.operations.includes(operation)) ||
    (requested.access === 'read-write' && granted.access !== 'read-write') ||
    (requested.network === 'allow' && granted.network !== 'allow')
  )
    return false;
  const cwd = requested.cwd ?? requested.root;
  if (!contains(requested.root, cwd)) return false;
  const denials = (requested.deniedPaths ?? []).map((relative) =>
    path.resolve(requested.root, relative),
  );
  for (const relative of granted.deniedPaths ?? []) {
    const denied = path.resolve(granted.root, relative);
    if (contains(denied, requested.root)) return false;
    if (contains(requested.root, denied) && !denials.some((required) => contains(required, denied)))
      return false;
  }
  for (const key of ['timeoutMs', 'maxOutputBytes', 'maxReadBytes', 'maxFileBytes'] as const) {
    if (
      granted[key] !== undefined &&
      (requested[key] === undefined || requested[key]! > granted[key]!)
    )
      return false;
  }
  for (const [key, value] of Object.entries(requested.environment ?? {}))
    if (granted.environment?.[key] !== value) return false;
  return true;
}
function sameIdentity(
  input: WorkspaceFileExecAuthorizationInput,
  snapshot: NonNullable<Awaited<ReturnType<WorkspaceFileExecAuthorityProvider['inspect']>>>,
): boolean {
  const expected = snapshot.capability,
    actual = input.capability;
  return (
    digest(input.subject) === digest(snapshot.subject) &&
    input.generation === snapshot.generation &&
    actual.id === expected.id &&
    actual.version === expected.version &&
    actual.grantId === expected.grantId &&
    actual.leaseId === expected.leaseId &&
    actual.generation === expected.generation &&
    (actual.generation === undefined || actual.generation === input.generation)
  );
}
/** Policy roots in authority snapshots must already be canonicalized by their owning authority. */
export function createWorkspaceFileExecAuthorizationProvider(
  provider: WorkspaceFileExecAuthorityProvider,
  options: { now?: () => number } = {},
): WorkspaceFileExecAuthorize {
  if (typeof provider?.inspect !== 'function') throw new Error('FILE_EXEC_AUTHORITY_REQUIRED');
  return async (input) => {
    input.signal?.throwIfAborted();
    const snapshot = await provider.inspect(input);
    input.signal?.throwIfAborted();
    if (
      !snapshot ||
      snapshot.state !== 'active' ||
      !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision < 0 ||
      (snapshot.expiresAt !== undefined &&
        (!Number.isFinite(snapshot.expiresAt) ||
          snapshot.expiresAt <= (options.now ?? Date.now)())) ||
      !sameIdentity(input, snapshot) ||
      !withinPolicy(input.policy, snapshot.policy)
    )
      return false;
    return true;
  };
}
