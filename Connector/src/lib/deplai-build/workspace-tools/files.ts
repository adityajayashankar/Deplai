import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { changeset, describeChange, sha256, type Changeset } from './changeset';
import { SKIP_DIRS, WorkspaceToolError, isProbablyText, isSecretPath, normalizeRelative, resolveExisting, resolveWritable, type WorkspacePolicy } from './paths';

export const LIMITS = {
  readFileBytes: 256 * 1024,
  readTotalChars: 120_000,
  readFilesPerCall: 20,
  writeFileBytes: 512 * 1024,
  writeFilesPerCall: 40,
  treeEntries: 800,
  searchFiles: 3_000,
  searchResults: 200,
};

export type TreeOptions = { path?: string; maxDepth?: number };

/** Sorted, bounded listing with file sizes. Dependency, build and secret paths are omitted. */
export async function projectTree(policy: WorkspacePolicy, options: TreeOptions = {}): Promise<{ text: string; files: number; truncated: boolean }> {
  const base = options.path ? normalizeRelative(options.path) : '';
  const maxDepth = Math.min(Math.max(options.maxDepth ?? 8, 1), 12);
  const lines: string[] = [];
  let files = 0;
  let truncated = false;
  const visit = async (relative: string, depth: number) => {
    if (truncated) return;
    const dir = path.resolve(policy.root, ...relative.split('/').filter(Boolean));
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (lines.length >= LIMITS.treeEntries) { truncated = true; return; }
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name) || isSecretPath(next)) continue;
      if (entry.isDirectory()) {
        lines.push(`${'  '.repeat(depth)}${entry.name}/`);
        if (depth + 1 < maxDepth) await visit(next, depth + 1);
      } else if (entry.isFile()) {
        const info = await lstat(path.join(dir, entry.name));
        lines.push(`${'  '.repeat(depth)}${entry.name} (${info.size}b)`);
        files += 1;
      }
    }
  };
  await visit(base, 0);
  return { text: lines.join('\n') + (truncated ? '\n... [tree truncated]' : ''), files, truncated };
}

/** Every readable text file path, sorted. Used by search and by context assembly. */
export async function listFiles(policy: WorkspacePolicy, base = ''): Promise<string[]> {
  const out: string[] = [];
  const visit = async (relative: string) => {
    const dir = path.resolve(policy.root, ...relative.split('/').filter(Boolean));
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (out.length >= LIMITS.searchFiles) return;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name) || isSecretPath(next)) continue;
      if (entry.isDirectory()) await visit(next);
      else if (entry.isFile()) out.push(next);
    }
  };
  await visit(base);
  return out.sort();
}

export type ReadRequest = { path: string; startLine?: number; endLine?: number };
export type ReadResult = { path: string; sha256: string; totalLines: number; startLine: number; endLine: number; content: string; truncated: boolean };

async function readText(policy: WorkspacePolicy, relative: string): Promise<string> {
  const full = await resolveExisting(policy, relative);
  const info = await lstat(full);
  if (info.size > LIMITS.readFileBytes) throw new WorkspaceToolError('FILE_TOO_LARGE', `${relative} is ${info.size} bytes; read a line range instead`, { path: relative, size: info.size });
  const bytes = await readFile(full);
  if (!isProbablyText(bytes)) throw new WorkspaceToolError('INVALID_ENCODING', `${relative} is not UTF-8 text`, { path: relative });
  return bytes.toString('utf8');
}

export async function readFiles(policy: WorkspacePolicy, requests: ReadRequest[]): Promise<{ files: ReadResult[]; errors: Array<{ path: string; code: string; message: string }> }> {
  if (!Array.isArray(requests) || !requests.length) throw new WorkspaceToolError('INVALID_ARGUMENT', 'files must be a non-empty array');
  if (requests.length > LIMITS.readFilesPerCall) throw new WorkspaceToolError('INVALID_ARGUMENT', `read at most ${LIMITS.readFilesPerCall} files per call`);
  const files: ReadResult[] = [];
  const errors: Array<{ path: string; code: string; message: string }> = [];
  let budget = LIMITS.readTotalChars;
  for (const request of requests) {
    try {
      const relative = normalizeRelative(request?.path);
      const text = await readText(policy, relative);
      const lines = text.split('\n');
      const start = Math.max(1, Math.floor(Number(request.startLine) || 1));
      const end = Math.min(lines.length, Math.floor(Number(request.endLine) || lines.length));
      let content = lines.slice(start - 1, end).join('\n');
      let truncated = false;
      if (content.length > budget) {
        content = content.slice(0, Math.max(0, budget));
        truncated = true;
      }
      budget -= content.length;
      files.push({ path: relative, sha256: sha256(text), totalLines: lines.length, startLine: start, endLine: end, content, truncated });
    } catch (error) {
      if (!(error instanceof WorkspaceToolError)) throw error;
      errors.push({ path: String(request?.path ?? ''), code: error.code, message: error.message });
    }
  }
  return { files, errors };
}

/** Reads current text or null when missing. Used by write and patch for stale checks. */
export async function currentText(policy: WorkspacePolicy, relative: string): Promise<string | null> {
  try {
    return await readText(policy, relative);
  } catch (error) {
    if (error instanceof WorkspaceToolError && error.code === 'PATH_NOT_FOUND') return null;
    throw error;
  }
}

export type PlannedWrite = { path: string; full: string; before: string | null; after: string | null };

/**
 * Commits a validated plan atomically: every file is staged to a sibling temp file,
 * then renamed. If any rename fails, already-committed files are restored.
 */
export async function commitWrites(plan: PlannedWrite[]): Promise<Changeset> {
  const staged: Array<{ item: PlannedWrite; temp: string | null }> = [];
  try {
    for (const item of plan) {
      if (item.after === null) { staged.push({ item, temp: null }); continue; }
      await mkdir(path.dirname(item.full), { recursive: true });
      const temp = `${item.full}.deplai-${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(temp, item.after, { encoding: 'utf8', flag: 'wx' });
      staged.push({ item, temp });
    }
  } catch (error) {
    await Promise.all(staged.map(entry => entry.temp ? rm(entry.temp, { force: true }) : null));
    throw error;
  }
  const committed: PlannedWrite[] = [];
  try {
    for (const { item, temp } of staged) {
      if (temp) await rename(temp, item.full);
      else await rm(item.full, { force: true });
      committed.push(item);
    }
  } catch (error) {
    for (const item of committed.reverse()) {
      if (item.before === null) await rm(item.full, { force: true }).catch(() => undefined);
      else await writeFile(item.full, item.before, 'utf8').catch(() => undefined);
    }
    await Promise.all(staged.map(entry => entry.temp ? rm(entry.temp, { force: true }) : null));
    throw error;
  }
  return changeset(plan.map(item => describeChange(item.path, item.before, item.after)));
}

export type WriteRequest = { path: string; content: string; expectedSha256?: string };

export async function writeFiles(policy: WorkspacePolicy, requests: WriteRequest[]): Promise<Changeset> {
  if (!Array.isArray(requests) || !requests.length) throw new WorkspaceToolError('INVALID_ARGUMENT', 'files must be a non-empty array');
  if (requests.length > LIMITS.writeFilesPerCall) throw new WorkspaceToolError('INVALID_ARGUMENT', `write at most ${LIMITS.writeFilesPerCall} files per call`);
  const plan: PlannedWrite[] = [];
  const seen = new Set<string>();
  for (const request of requests) {
    const relative = normalizeRelative(request?.path);
    if (seen.has(relative)) throw new WorkspaceToolError('INVALID_ARGUMENT', `${relative} appears twice in one write`, { path: relative });
    seen.add(relative);
    if (typeof request.content !== 'string') throw new WorkspaceToolError('INVALID_ARGUMENT', `${relative} content must be a string`, { path: relative });
    if (request.content.includes('\u0000')) throw new WorkspaceToolError('INVALID_ENCODING', `${relative} content contains NUL bytes`, { path: relative });
    if (Buffer.byteLength(request.content, 'utf8') > LIMITS.writeFileBytes) throw new WorkspaceToolError('FILE_TOO_LARGE', `${relative} exceeds ${LIMITS.writeFileBytes} bytes`, { path: relative });
    const target = await resolveWritable(policy, relative);
    const before = target.exists ? await currentText(policy, relative) : null;
    if (request.expectedSha256 && (before === null ? null : sha256(before)) !== request.expectedSha256) {
      throw new WorkspaceToolError('STALE_FILE', `${relative} changed since it was read; read it again before writing`, { path: relative, currentSha256: before === null ? null : sha256(before) });
    }
    if (before === request.content) continue;
    plan.push({ path: relative, full: target.full, before, after: request.content });
  }
  return commitWrites(plan);
}
