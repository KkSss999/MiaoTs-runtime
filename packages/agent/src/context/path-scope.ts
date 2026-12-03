import path from 'node:path';

/**
 * Shared path containment for filesystem-backed providers.
 *
 * This is a pure string/path check. It does not resolve symlinks and does not
 * read the filesystem; callers must still compare realpaths before reading.
 */
export function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

/** A safe consumer-defined file name or nested relative path using `/` separators. */
export function isSafeRelativePath(value: string): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value !== value.trim() ||
    value.includes('\0') ||
    value.includes('\\') ||
    path.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  )
    return false;
  const parts = value.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

/** A workspace root may be `.`; otherwise it follows the same relative-path rules. */
export function isSafeRelativeRootPath(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value === '' || value === '.') return true;
  return isSafeRelativePath(value);
}

/** Stable display form for a relative path independent of the host separator. */
export function normalizeRelativePath(value: string): string {
  return value.split(path.sep).join('/');
}
