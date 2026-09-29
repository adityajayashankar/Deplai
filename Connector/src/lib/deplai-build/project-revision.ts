import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isSecretPath } from './agent-tools';

/** Directories that are build output, caches or VCS state rather than generated source. */
export const SOURCE_SKIP_DIRS = new Set(['node_modules', '.git', '.next', '__pycache__', '.venv', '.pytest_cache', '.ruff_cache', '.mypy_cache', 'coverage']);
export const SOURCE_FILE_LIMIT = 1_000_000;
export const BINARY_FILE_LIMIT = 4_000_000;
export const SOURCE_TREE_LIMIT = 25_000_000;
export const SOURCE_FILE_COUNT_LIMIT = 2_000;

export type SourceTree = {
  files: Record<string, string>;
  /** Byte-exact binary files; only populated when requested. */
  blobs: Record<string, Buffer>;
  binary: string[];
  oversized: string[];
  totalBytes: number;
};

/** Text is NUL-free bytes that round-trip through UTF-8. Anything else is stored byte-exact. */
export function isBinaryBytes(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true;
  return !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

/**
 * Generated source that defines a revision. Deplai metadata and verifier evidence live
 * beside the source but are execution artifacts, so they never change revision identity.
 */
export function isRevisionPath(relative: string): boolean {
  if (relative === 'NOT_READY.txt' || relative === 'runtime-diagnostics.json') return false;
  if (relative.startsWith('.deplai-runtime/')) return false;
  return !relative.startsWith('.deplai/') || relative.startsWith('.deplai/contracts/');
}

/** Digest over path and raw bytes; a text-only tree hashes exactly as before binary support. */
export function sourceDigest(files: Record<string, string>, blobs: Record<string, Buffer> = {}): string {
  const hash = createHash('sha256');
  for (const file of [...new Set([...Object.keys(files), ...Object.keys(blobs)])].filter(isRevisionPath).sort()) {
    hash.update(file).update('\0').update(file in blobs ? blobs[file] : files[file]).update('\0');
  }
  return hash.digest('hex');
}

/**
 * Reads text files under root, skipping caches, symlinks and secret paths. Binary files are
 * reported, and read byte-exact only with `includeBinary`. Oversized files are never read.
 */
export async function readSourceTree(root: string, options: { includeBinary?: boolean } = {}): Promise<SourceTree> {
  const tree: SourceTree = { files: {}, blobs: {}, binary: [], oversized: [], totalBytes: 0 };
  const walk = async (relative: string) => {
    const dir = path.join(root, ...relative.split('/').filter(Boolean));
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SOURCE_SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (isSecretPath(next)) continue;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) {
        const bytes = await readFile(path.join(dir, entry.name));
        const binary = bytes.length <= BINARY_FILE_LIMIT && isBinaryBytes(bytes);
        if (bytes.length > (binary ? BINARY_FILE_LIMIT : SOURCE_FILE_LIMIT)) { tree.oversized.push(next); continue; }
        if (binary) {
          tree.binary.push(next);
          if (options.includeBinary) { tree.blobs[next] = bytes; tree.totalBytes += bytes.length; }
          continue;
        }
        tree.files[next] = bytes.toString('utf8');
        tree.totalBytes += bytes.length;
      }
    }
  };
  await walk('');
  return tree;
}

export type ProjectRecord = {
  id: string;
  ownerId: string;
  name: string;
  canonicalRevisionId: string | null;
  conversationIds: string[];
  executionIds: string[];
};

export type RevisionRecord = {
  revisionId: string;
  parentRevisionId: string | null;
  projectId: string;
  executionId: string;
  createdAt: string;
  verification: 'pending' | 'verified' | 'failed';
  kind: 'git' | 'content-digest';
};

export function createProject(input: { id: string; ownerId: string; name: string }): ProjectRecord {
  return { id: input.id, ownerId: input.ownerId, name: input.name, canonicalRevisionId: null, conversationIds: [], executionIds: [] };
}

export function attachConversation(project: ProjectRecord, conversationId: string): ProjectRecord {
  if (project.conversationIds.includes(conversationId)) return project;
  return { ...project, conversationIds: [...project.conversationIds, conversationId] };
}

export function recordRevision(project: ProjectRecord, revision: RevisionRecord): ProjectRecord {
  const next = { ...project, executionIds: project.executionIds.includes(revision.executionId) ? project.executionIds : [...project.executionIds, revision.executionId] };
  if (revision.verification === 'verified') next.canonicalRevisionId = revision.revisionId;
  return next;
}

export async function commitWorktree(root: string, message: string): Promise<RevisionRecord & { sha: string }> {
  const env = gitEnv();
  await runGit(root, ['init'], env);
  await runGit(root, ['add', '-A'], env);
  await runGit(root, ['commit', '-m', message, '--allow-empty'], env);
  const sha = (await runGit(root, ['rev-parse', 'HEAD'], env)).trim();
  return {
    sha,
    revisionId: sha,
    parentRevisionId: null,
    projectId: '',
    executionId: '',
    createdAt: new Date().toISOString(),
    verification: 'pending',
    kind: 'git',
  };
}

export async function snapshotFailedWorktree(root: string, destinationRoot: string, userId: string, executionId: string): Promise<string> {
  const target = path.join(destinationRoot, safeSegment(userId), safeSegment(executionId));
  await mkdir(target, { recursive: true });
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    await cp(path.join(root, entry.name), path.join(target, entry.name), { recursive: true, force: true });
  }
  await writeFile(path.join(target, 'NOT_READY.txt'), 'This failed execution snapshot is not a canonical project revision and is not Ready.\n', 'utf8');
  return target;
}

export async function readSnapshotMarker(dir: string): Promise<string> {
  return readFile(path.join(dir, 'NOT_READY.txt'), 'utf8');
}

function safeSegment(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  if (!clean) throw new Error('Snapshot identity is empty');
  return clean;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: process.env.NODE_ENV ?? 'production',
    PATH: process.env.PATH ?? '',
    Path: process.env.Path ?? process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
    GIT_AUTHOR_NAME: 'Deplai Agent',
    GIT_AUTHOR_EMAIL: 'agent@deplai.local',
    GIT_COMMITTER_NAME: 'Deplai Agent',
    GIT_COMMITTER_EMAIL: 'agent@deplai.local',
  };
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, shell: false, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += String(chunk); });
    child.stderr.on('data', chunk => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(err || out || `git ${args[0]} failed`));
      else resolve(out);
    });
  });
}

export async function removeSnapshot(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
