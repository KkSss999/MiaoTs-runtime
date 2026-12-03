// Framework dependency slice; preserves legacy persisted shapes during adoption.

/**
 * Logical resource addresses. A scheme selects the provider and a schema decides the shape; the
 * address is not an OS path and carries no permission.
 *
 * Canonical forms:
 *   file:///<path>          a workspace file, `file:///` is the workspace root
 *   <scheme>://<collection>[/<id>]   for data, skill and result
 *
 * Decoding happens exactly once and the canonical form re-encodes each segment. A decoded segment
 * may not contain a separator, a control character, a literal percent or a dot segment, so one
 * resource cannot be addressed two ways and an encoded separator cannot smuggle a traversal.
 */

export const KNOWN_RESOURCE_SCHEMES = ['data', 'file', 'skill', 'result'] as const;

export const MAX_RESOURCE_ADDRESS_LENGTH = 2048;

export interface ResourceAddress {
  readonly scheme: string;
  /** Collection for the collection schemes; empty for file. */
  readonly collection: string;
  /** One object for the collection schemes; null for a collection address. */
  readonly id: string | null;
  /** Decoded workspace-relative path for file; '' at the workspace root; null otherwise. */
  readonly path: string | null;
  readonly raw: string;
}

export interface ResourceAddressError {
  readonly code: 'RESOURCE_INVALID';
  readonly message: string;
}

export function isResourceAddressError(value: unknown): value is ResourceAddressError {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { code?: unknown }).code === 'RESOURCE_INVALID'
  );
}

const COLLECTION = /^[a-z][a-z0-9_-]{0,39}$/;

const hasControl = (value: string) =>
  [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

function invalid(message: string): ResourceAddressError {
  return { code: 'RESOURCE_INVALID', message };
}

/** Decode one segment exactly once; anything ambiguous is refused rather than normalised. */
function decodeSegment(segment: string): string | null {
  if (hasControl(segment)) return null;
  let decoded: string;
  try {
    decoded = segment.includes('%') ? decodeURIComponent(segment) : segment;
  } catch {
    return null;
  }
  if (hasControl(decoded)) return null;
  if (decoded.includes('/') || decoded.includes('\\')) return null;
  // A second encoded percent would decode differently on a second pass.
  if (/%[0-9A-Fa-f]{2}/.test(decoded)) return null;
  if (decoded.includes('?')) return null;
  if (decoded === '.' || decoded === '..') return null;
  if (decoded.length === 0 || new TextEncoder().encode(decoded).byteLength > 255) return null;
  return decoded;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function parseSegments(body: string): string[] | null {
  const segments = body.split('/');
  const decoded: string[] = [];
  for (const segment of segments) {
    const value = decodeSegment(segment);
    if (value === null) return null;
    decoded.push(value);
  }
  return decoded;
}

export function parseResourceAddress(raw: string): ResourceAddress | ResourceAddressError {
  if (typeof raw !== 'string') return invalid('address must be a string');
  if (raw.length === 0 || raw.length > MAX_RESOURCE_ADDRESS_LENGTH)
    return invalid('address length is out of range');
  if (raw.trim() !== raw) return invalid('address must not be padded with whitespace');
  if (hasControl(raw)) return invalid('address must not contain control characters');
  if (raw.includes('?') || raw.includes('\\'))
    return invalid('address must not contain query or backslash');

  const match = /^([a-z][a-z0-9+.-]{0,31}):\/\/(.*)$/.exec(raw);
  if (!match) return invalid('address must be <scheme>://<body>');
  const scheme = match[1]!;
  const body = match[2]!;

  if (scheme === 'file' || (scheme === 'skill' && body.startsWith('/'))) {
    if (!body.startsWith('/'))
      return invalid('a file address is file:///<workspace-relative-path>');
    const pathPart = body.slice(1);
    if (pathPart.length === 0) {
      return Object.freeze({ scheme, collection: '', id: null, path: '', raw });
    }
    if (pathPart.endsWith('/')) return invalid('a file address must not end with a slash');
    const decoded = parseSegments(pathPart);
    if (decoded === null) return invalid('a file path segment is invalid or ambiguous');
    const path = decoded.join('/');
    if (new TextEncoder().encode(path).byteLength > 1024) return invalid('file path is too long');
    return Object.freeze({ scheme, collection: '', id: null, path, raw });
  }

  if ((KNOWN_RESOURCE_SCHEMES as readonly string[]).includes(scheme)) {
    const parts = body.split('/');
    if (parts.length > 2) return invalid('an address names a collection and at most one id');
    const collection = decodeSegment(parts[0] ?? '');
    if (collection === null || !COLLECTION.test(collection))
      return invalid('collection must be lowercase letters, digits, dashes and underscores');
    const id = parts.length === 2 ? decodeSegment(parts[1]!) : null;
    if (parts.length === 2 && (id === null || id.length === 0 || id.length > 200))
      return invalid('id must be 1-200 characters and must not be empty');
    return Object.freeze({ scheme, collection, id, path: null, raw });
  }

  return invalid('unknown resource scheme: ' + scheme);
}

/** The canonical spelling of an address, or null when it is not canonical. */
export function normalizeResourceAddress(raw: string): string | null {
  const parsed = parseResourceAddress(raw);
  return isResourceAddressError(parsed) ? null : formatResourceAddress(parsed);
}

export function formatResourceAddress(address: ResourceAddress): string {
  if (address.scheme === 'file' || address.path !== null) {
    if (address.path === null || address.path === '') return address.scheme + ':///';
    return address.scheme + ':///' + address.path.split('/').map(encodeSegment).join('/');
  }
  return (
    address.scheme +
    '://' +
    address.collection +
    (address.id === null ? '' : '/' + encodeSegment(address.id))
  );
}

/** True when the address names one object rather than a collection (or the workspace root). */
export function isObjectAddress(address: ResourceAddress): boolean {
  if (address.scheme === 'file') return address.path !== null && address.path !== '';
  return address.id !== null;
}
