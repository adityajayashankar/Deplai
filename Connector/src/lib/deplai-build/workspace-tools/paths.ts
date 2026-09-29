import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export const WORKSPACE_TOOL_ERRORS = [
  'INVALID_ARGUMENT',
  'PATH_FORBIDDEN',
  'PATH_NOT_FOUND',
  'FILE_TOO_LARGE',
  'INVALID_ENCODING',
  'STALE_FILE',
  'NO_MATCH',
  'AMBIGUOUS_MATCH',
  'INVALID_PATCH',
  'COMMAND_DENIED',
  'COMMAND_FAILED',
  'COMMAND_TIMEOUT',
  'BUDGET_EXCEEDED',
] as const;
export type WorkspaceToolErrorCode = typeof WORKSPACE_TOOL_ERRORS[number];

export class WorkspaceToolError extends Error {
  readonly code: WorkspaceToolErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: WorkspaceToolErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkspaceToolError';
    this.code = code;
    this.details = details;
  }
}

/** Directories that are never listed, searched, read or written by workspace tools. */
export const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo', '.vercel', '.cache', 'out']);

export function isSecretPath(relativePosix: string): boolean {
  const parts = relativePosix.split('/');
  const base = parts.at(-1) ?? '';
  if (parts.some(part => ['.aws', '.ssh', 'secrets'].includes(part.toLowerCase()))) return true;
  if (/^(?:id_rsa|id_ed25519|credentials|\.netrc|\.npmrc|\.pypirc)$/i.test(base)) return true;
  if (/\.(?:pem|p12|pfx|key)$/i.test(base)) return true;
  return /^\.env(?:\.|$)/i.test(base) && !/^\.env\.(?:example|template|sample)$/i.test(base);
}

export type WorkspacePolicy = {
  /** Real, absolute workspace root. */
  root: string;
  /** Write boundary for the current task. Reads are allowed anywhere inside the root except secrets and skipped dirs. */
  canWrite: (relativePosix: string) => boolean;
};

/** Validates a model-supplied relative path. Rejects absolute, drive, traversal, control characters and backslashes. */
export function normalizeRelative(input: unknown): string {
  if (typeof input !== 'string') throw new WorkspaceToolError('INVALID_ARGUMENT', 'path must be a string');
  const value = input.trim().replace(/^\.\/+/, '');
  if (!value || value.length > 400) throw new WorkspaceToolError('PATH_FORBIDDEN', 'path is empty or too long', { path: input });
  if (/[\\:\x00-\x1f*?"<>|]/.test(value) || path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new WorkspaceToolError('PATH_FORBIDDEN', `${value} is not a relative workspace path`, { path: value });
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new WorkspaceToolError('PATH_FORBIDDEN', `${value} escapes the workspace`, { path: value });
  if (parts.some(part => SKIP_DIRS.has(part))) throw new WorkspaceToolError('PATH_FORBIDDEN', `${value} is inside a generated or dependency directory`, { path: value });
  if (isSecretPath(value)) throw new WorkspaceToolError('PATH_FORBIDDEN', `${value} may contain secrets and is not accessible`, { path: value });
  return value;
}

function inside(root: string, full: string): boolean {
  const rel = path.relative(root, full);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Resolves an existing file for reading. Symlinks and anything resolving outside the root are forbidden. */
export async function resolveExisting(policy: WorkspacePolicy, relative: string): Promise<string> {
  const full = path.resolve(policy.root, ...relative.split('/'));
  if (!inside(policy.root, full)) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} escapes the workspace`, { path: relative });
  let info;
  try {
    info = await lstat(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WorkspaceToolError('PATH_NOT_FOUND', `${relative} does not exist`, { path: relative });
    throw error;
  }
  if (info.isSymbolicLink()) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} is a symlink`, { path: relative });
  const real = await realpath(full);
  if (!inside(policy.root, real)) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} escapes the workspace`, { path: relative });
  if (!info.isFile()) throw new WorkspaceToolError('PATH_NOT_FOUND', `${relative} is not a file`, { path: relative });
  return real;
}

/**
 * Resolves a write target. Every existing ancestor must be a real directory inside the
 * root (no symlinked parents), and the task write boundary must allow the path.
 */
export async function resolveWritable(policy: WorkspacePolicy, relative: string): Promise<{ full: string; exists: boolean }> {
  if (!policy.canWrite(relative)) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} is outside this task's write boundary`, { path: relative });
  const parts = relative.split('/');
  let current = policy.root;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index]);
    const info = await lstat(current).catch(() => null);
    if (!info) break;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new WorkspaceToolError('PATH_FORBIDDEN', `${parts.slice(0, index + 1).join('/')} is not a plain directory`, { path: relative });
  }
  const full = path.resolve(policy.root, ...parts);
  if (!inside(policy.root, full)) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} escapes the workspace`, { path: relative });
  const info = await lstat(full).catch(() => null);
  if (info?.isSymbolicLink()) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} is a symlink`, { path: relative });
  if (info && !info.isFile()) throw new WorkspaceToolError('PATH_FORBIDDEN', `${relative} is not a file`, { path: relative });
  return { full, exists: Boolean(info) };
}

export function isProbablyText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}
