import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  SOURCE_FILE_COUNT_LIMIT,
  SOURCE_TREE_LIMIT,
  isBinaryBytes,
  isRevisionPath,
  readSourceTree,
  sourceDigest,
} from './project-revision';

/**
 * Durable generated-source revisions.
 *
 * A worktree is disposable. A revision is the content-addressed record of the generated
 * source at one point of an execution and is scoped to the conversation's project. Each
 * execution references an ordered chain of revisions; its head is the last entry.
 * Deplai metadata under `.deplai/` (other than contracts) and verifier evidence are
 * execution artifacts, so they never change revision identity.
 */

export const REVISION_KINDS = ['contracts', 'task', 'failed', 'repair', 'ready'] as const;
export type RevisionKind = typeof REVISION_KINDS[number];

export type CaptureContext = {
  userId: string;
  conversationId: string;
  executionId: string;
  kind: RevisionKind;
  taskId?: string | null;
  title?: string;
};

export type ExecutionRevision = {
  sequence: number;
  projectId: string;
  revisionId: string;
  parentRevisionId: string | null;
  kind: RevisionKind;
  taskId: string | null;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
};

export type CapturedRevision = ExecutionRevision & { appended: boolean; skipped: { binary: string[] } };

export type ManifestEntry = { path: string; sha256: string; size: number };

/** A file read from a revision. `text` is null for binary content. */
export type RevisionBlob = { bytes: Buffer; binary: boolean; text: string | null };

export type ArtifactEntry = { name: string; sha256: string; size: number; revisionId: string | null; createdAt: string };

export type ExecutionLineage = { parentExecutionId: string | null; seedRevisionId: string | null };

export class RevisionCaptureError extends Error {
  readonly code = 'REVISION_CAPTURE_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'RevisionCaptureError';
  }
}

export interface RevisionStore {
  /** Captures a worktree byte-exact, including binary assets. */
  capture(root: string, context: CaptureContext): Promise<CapturedRevision>;
  captureFiles(files: Record<string, string>, context: CaptureContext, blobs?: Record<string, Buffer>): Promise<CapturedRevision>;
  attachArtifacts(context: Omit<CaptureContext, 'kind'>, artifacts: Record<string, string>, revisionId: string | null): Promise<void>;
  chain(executionId: string): Promise<ExecutionRevision[]>;
  heads(executionIds: string[]): Promise<Record<string, ExecutionRevision>>;
  manifest(projectId: string, revisionId: string): Promise<ManifestEntry[]>;
  /** Text content, or null when missing or binary. */
  readFile(userId: string, projectId: string, revisionId: string, relative: string): Promise<string | null>;
  readBlob(userId: string, projectId: string, revisionId: string, relative: string): Promise<RevisionBlob | null>;
  artifacts(executionId: string): Promise<ArtifactEntry[]>;
  readArtifact(userId: string, executionId: string, name: string): Promise<string | null>;
  materialize(userId: string, projectId: string, revisionId: string, target: string): Promise<string[]>;
  recordLineage(executionId: string, lineage: ExecutionLineage): Promise<void>;
  lineage(executionId: string): Promise<ExecutionLineage>;
  deleteConversation(userId: string, conversationId: string, executionIds: string[]): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{64}$/;
const ARTIFACT_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const TASK_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function assertRevisionPath(relative: string): string[] {
  if (typeof relative !== 'string' || !relative || relative.length > 512 || /[\\:\x00-\x1f]/.test(relative) || path.win32.isAbsolute(relative) || path.posix.isAbsolute(relative)) {
    throw new RevisionCaptureError('Revision path is invalid.');
  }
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new RevisionCaptureError('Revision path is invalid.');
  return parts;
}

function sha(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function checkContext(context: Omit<CaptureContext, 'kind'> & { kind?: RevisionKind }) {
  if (!context.userId || context.userId.length > 36) throw new RevisionCaptureError('Revision owner is invalid.');
  if (!context.conversationId || context.conversationId.length > 36) throw new RevisionCaptureError('Revision conversation is invalid.');
  if (!UUID.test(context.executionId)) throw new RevisionCaptureError('Revision execution is invalid.');
  if (context.kind && !REVISION_KINDS.includes(context.kind)) throw new RevisionCaptureError('Revision kind is invalid.');
  if (context.taskId && !TASK_ID.test(context.taskId)) throw new RevisionCaptureError('Revision task is invalid.');
}

type Prepared = {
  revisionId: string;
  entries: Array<ManifestEntry & { contents: string | Buffer }>;
  artifacts: Record<string, string>;
  totalBytes: number;
};

/** Splits a tree into revision source and execution artifacts and enforces the capture limits. */
export function prepareRevision(files: Record<string, string>, blobs: Record<string, Buffer> = {}): Prepared {
  const entries: Prepared['entries'] = [];
  const artifacts: Record<string, string> = {};
  let totalBytes = 0;
  for (const relative of [...new Set([...Object.keys(files), ...Object.keys(blobs)])].sort()) {
    const contents: string | Buffer = relative in blobs ? blobs[relative] : files[relative];
    if (!isRevisionPath(relative)) {
      const name = relative.startsWith('.deplai/') ? relative.slice('.deplai/'.length) : relative;
      if (ARTIFACT_NAME.test(name) && typeof contents === 'string') artifacts[name] = contents;
      continue;
    }
    assertRevisionPath(relative);
    const size = Buffer.byteLength(contents);
    totalBytes += size;
    entries.push({ path: relative, sha256: sha(contents), size, contents });
  }
  if (entries.length > SOURCE_FILE_COUNT_LIMIT) throw new RevisionCaptureError(`Generated source has ${entries.length} files; the revision limit is ${SOURCE_FILE_COUNT_LIMIT}.`);
  if (totalBytes > SOURCE_TREE_LIMIT) throw new RevisionCaptureError(`Generated source is ${totalBytes} bytes; the revision limit is ${SOURCE_TREE_LIMIT}.`);
  return { revisionId: sourceDigest(files, blobs), entries, artifacts, totalBytes };
}

async function readCaptureTree(root: string) {
  const tree = await readSourceTree(root, { includeBinary: true });
  if (tree.oversized.length) throw new RevisionCaptureError(`Generated files exceed the revision file limit (1 MB text, 4 MB binary): ${tree.oversized.slice(0, 5).join(', ')}.`);
  return tree;
}

function blobOf(bytes: Buffer): RevisionBlob {
  const binary = isBinaryBytes(bytes);
  return { bytes, binary, text: binary ? null : bytes.toString('utf8') };
}

async function writeMaterialized(target: string, files: Array<{ path: string; contents: string | Buffer }>) {
  await mkdir(target, { recursive: true });
  const root = path.resolve(target);
  for (const file of files) {
    const parts = assertRevisionPath(file.path);
    const full = path.resolve(root, ...parts);
    const relative = path.relative(root, full);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new RevisionCaptureError('Revision path is outside the target.');
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      const info = await lstat(parent).catch(() => null);
      if (info?.isSymbolicLink()) throw new RevisionCaptureError('Revision target contains a symlink.');
    }
    const existing = await lstat(full).catch(() => null);
    if (existing?.isSymbolicLink()) throw new RevisionCaptureError('Revision target contains a symlink.');
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, file.contents);
  }
  return files.map(file => file.path);
}

async function assertEmptyTarget(target: string) {
  const entries = await readdir(target).catch(() => []);
  if (entries.length) throw new RevisionCaptureError('Materialize target must be empty.');
}

// ---------------------------------------------------------------------------
// Memory store: tests and local diagnostics.
// ---------------------------------------------------------------------------

export function createMemoryRevisionStore(options: { now?: () => string } = {}): RevisionStore & { objectCount(userId: string): number } {
  const now = options.now ?? (() => new Date().toISOString());
  const projects = new Map<string, { id: string; userId: string }>();
  const revisions = new Map<string, { projectId: string; id: string; parentRevisionId: string | null; executionId: string; kind: RevisionKind; fileCount: number; totalBytes: number; createdAt: string; verification: string }>();
  const files = new Map<string, ManifestEntry[]>();
  const objects = new Map<string, Buffer>();
  const chains = new Map<string, ExecutionRevision[]>();
  const artifactRows = new Map<string, Map<string, ArtifactEntry & { userId: string }>>();
  const lineages = new Map<string, ExecutionLineage>();
  const executionConversation = new Map<string, string>();
  const key = (projectId: string, revisionId: string) => `${projectId}:${revisionId}`;
  const objectKey = (userId: string, digest: string) => `${userId}:${digest}`;

  function project(userId: string, conversationId: string) {
    const found = projects.get(conversationId);
    if (found) {
      if (found.userId !== userId) throw new RevisionCaptureError('Revision project belongs to another owner.');
      return found.id;
    }
    const id = randomUUID();
    projects.set(conversationId, { id, userId });
    return id;
  }

  async function store(prepared: Prepared, context: CaptureContext, skipped: { binary: string[] }): Promise<CapturedRevision> {
    checkContext(context);
    const projectId = project(context.userId, context.conversationId);
    executionConversation.set(context.executionId, context.conversationId);
    const chain = chains.get(context.executionId) ?? [];
    const head = chain.at(-1);
    const existing = revisions.get(key(projectId, prepared.revisionId));
    if (existing && (context.kind === 'ready' || context.kind === 'failed')) existing.verification = context.kind === 'ready' ? 'verified' : 'failed';
    if (head && head.revisionId === prepared.revisionId) return { ...head, appended: false, skipped };
    for (const entry of prepared.entries) objects.set(objectKey(context.userId, entry.sha256), gzipSync(entry.contents));
    const createdAt = now();
    const parentRevisionId = head?.revisionId ?? lineages.get(context.executionId)?.seedRevisionId ?? null;
    if (!existing) {
      revisions.set(key(projectId, prepared.revisionId), { projectId, id: prepared.revisionId, parentRevisionId, executionId: context.executionId, kind: context.kind, fileCount: prepared.entries.length, totalBytes: prepared.totalBytes, createdAt, verification: context.kind === 'ready' ? 'verified' : context.kind === 'failed' ? 'failed' : 'pending' });
      files.set(key(projectId, prepared.revisionId), prepared.entries.map(({ path: p, sha256, size }) => ({ path: p, sha256, size })));
    }
    const entry: ExecutionRevision = {
      sequence: (head?.sequence ?? 0) + 1,
      projectId,
      revisionId: prepared.revisionId,
      parentRevisionId: existing?.parentRevisionId ?? parentRevisionId,
      kind: context.kind,
      taskId: context.taskId ?? null,
      fileCount: prepared.entries.length,
      totalBytes: prepared.totalBytes,
      createdAt,
    };
    chains.set(context.executionId, [...chain, entry]);
    if (Object.keys(prepared.artifacts).length) await attachArtifacts(context, prepared.artifacts, prepared.revisionId);
    return { ...entry, appended: true, skipped };
  }

  async function attachArtifacts(context: Omit<CaptureContext, 'kind'>, artifacts: Record<string, string>, revisionId: string | null) {
    checkContext(context);
    executionConversation.set(context.executionId, context.conversationId);
    const rows = artifactRows.get(context.executionId) ?? new Map();
    for (const [name, contents] of Object.entries(artifacts)) {
      if (!ARTIFACT_NAME.test(name)) continue;
      const digest = sha(contents);
      objects.set(objectKey(context.userId, digest), gzipSync(contents));
      rows.set(name, { name, sha256: digest, size: Buffer.byteLength(contents, 'utf8'), revisionId, createdAt: now(), userId: context.userId });
    }
    artifactRows.set(context.executionId, rows);
  }

  function readBytes(userId: string, digest: string): Buffer | null {
    const found = objects.get(objectKey(userId, digest));
    if (!found) return null;
    const bytes = gunzipSync(found);
    if (sha(bytes) !== digest) throw new RevisionCaptureError('Revision object failed its integrity check.');
    return bytes;
  }

  function readObject(userId: string, digest: string): string | null {
    return readBytes(userId, digest)?.toString('utf8') ?? null;
  }

  function entryOf(userId: string, projectId: string, revisionId: string, relative: string) {
    if (ownerOf(projectId) !== userId) return null;
    return files.get(key(projectId, revisionId))?.find(item => item.path === relative) ?? null;
  }

  function ownerOf(projectId: string) {
    for (const value of projects.values()) if (value.id === projectId) return value.userId;
    return null;
  }

  return {
    async capture(root, context) {
      const tree = await readCaptureTree(root);
      return store(prepareRevision(tree.files, tree.blobs), context, { binary: [] });
    },
    async captureFiles(input, context, blobs) {
      return store(prepareRevision(input, blobs), context, { binary: [] });
    },
    attachArtifacts,
    async chain(executionId) {
      return [...(chains.get(executionId) ?? [])];
    },
    async heads(executionIds) {
      const out: Record<string, ExecutionRevision> = {};
      for (const id of executionIds) {
        const head = chains.get(id)?.at(-1);
        if (head) out[id] = head;
      }
      return out;
    },
    async manifest(projectId, revisionId) {
      return [...(files.get(key(projectId, revisionId)) ?? [])];
    },
    async readFile(userId, projectId, revisionId, relative) {
      const entry = entryOf(userId, projectId, revisionId, relative);
      const bytes = entry ? readBytes(userId, entry.sha256) : null;
      return bytes ? blobOf(bytes).text : null;
    },
    async readBlob(userId, projectId, revisionId, relative) {
      const entry = entryOf(userId, projectId, revisionId, relative);
      const bytes = entry ? readBytes(userId, entry.sha256) : null;
      return bytes ? blobOf(bytes) : null;
    },
    async artifacts(executionId) {
      return [...(artifactRows.get(executionId)?.values() ?? [])].map(({ userId: _owner, ...rest }) => rest).sort((a, b) => a.name.localeCompare(b.name));
    },
    async readArtifact(userId, executionId, name) {
      const row = artifactRows.get(executionId)?.get(name);
      if (!row || row.userId !== userId) return null;
      return readObject(userId, row.sha256);
    },
    async materialize(userId, projectId, revisionId, target) {
      if (ownerOf(projectId) !== userId) throw new RevisionCaptureError('Revision is not owned by this user.');
      const manifest = files.get(key(projectId, revisionId));
      if (!manifest) throw new RevisionCaptureError('Revision was not found.');
      await assertEmptyTarget(target);
      return writeMaterialized(target, manifest.map(entry => {
        const contents = readBytes(userId, entry.sha256);
        if (contents == null) throw new RevisionCaptureError('Revision object is missing.');
        return { path: entry.path, contents };
      }));
    },
    async recordLineage(executionId, lineage) {
      lineages.set(executionId, lineage);
    },
    async lineage(executionId) {
      return lineages.get(executionId) ?? { parentExecutionId: null, seedRevisionId: null };
    },
    async deleteConversation(userId, conversationId, executionIds) {
      const found = projects.get(conversationId);
      if (found && found.userId !== userId) return;
      for (const id of executionIds) {
        chains.delete(id);
        artifactRows.delete(id);
        lineages.delete(id);
        executionConversation.delete(id);
      }
      if (found) {
        for (const [k, value] of revisions) if (value.projectId === found.id) { revisions.delete(k); files.delete(k); }
        projects.delete(conversationId);
      }
      const referenced = new Set<string>();
      for (const [k, entries] of files) {
        const owner = ownerOf(k.split(':')[0]);
        if (owner === userId) for (const entry of entries) referenced.add(entry.sha256);
      }
      for (const rows of artifactRows.values()) for (const row of rows.values()) if (row.userId === userId) referenced.add(row.sha256);
      for (const k of [...objects.keys()]) {
        const [owner, digest] = k.split(':');
        if (owner === userId && !referenced.has(digest)) objects.delete(k);
      }
    },
    objectCount(userId) {
      return [...objects.keys()].filter(k => k.startsWith(`${userId}:`)).length;
    },
  };
}

// ---------------------------------------------------------------------------
// MySQL store: the product path.
// ---------------------------------------------------------------------------

type Sql = <T>(sql: string, params?: unknown[]) => Promise<T>;

export type RevisionSqlIo = {
  query: Sql;
  transaction: <T>(work: (exec: Sql) => Promise<T>) => Promise<T>;
  lock: <T>(name: string, work: () => Promise<T>) => Promise<T>;
};

const STAMP = (column: string) => `CONCAT(DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.'), LPAD(MICROSECOND(${column}) DIV 1000, 3, '0'), 'Z')`;

function sqlTime(iso: string) {
  return new Date(iso).toISOString().slice(0, 23).replace('T', ' ');
}

function chainRow(row: Record<string, unknown>): ExecutionRevision {
  const kind = REVISION_KINDS.includes(row.kind as RevisionKind) ? row.kind as RevisionKind : 'task';
  return {
    sequence: Number(row.sequence_no),
    projectId: String(row.project_id),
    revisionId: String(row.revision_id),
    parentRevisionId: row.parent_revision_id ? String(row.parent_revision_id) : null,
    kind,
    taskId: row.task_id ? String(row.task_id) : null,
    fileCount: Number(row.file_count ?? 0),
    totalBytes: Number(row.total_bytes ?? 0),
    createdAt: String(row.created_at),
  };
}

const CHAIN_SELECT = `SELECT c.execution_id, c.sequence_no, c.project_id, c.revision_id, c.kind, c.task_id, ${STAMP('c.created_at')} AS created_at, r.parent_revision_id, r.file_count, r.total_bytes
  FROM agent_execution_revisions c JOIN agent_project_revisions r ON r.project_id = c.project_id AND r.id = c.revision_id`;

export async function defaultRevisionSqlIo(): Promise<RevisionSqlIo> {
  const db = await import('../db');
  return {
    query: db.query as Sql,
    transaction: work => db.withTransaction(exec => work(exec as Sql)),
    lock: (name, work) => db.withNamedLock(name, 30, work),
  };
}

export function createMysqlRevisionStore(ioOrFactory?: RevisionSqlIo | (() => Promise<RevisionSqlIo>), options: { now?: () => string } = {}): RevisionStore {
  const now = options.now ?? (() => new Date().toISOString());
  let resolved: Promise<RevisionSqlIo> | null = null;
  const io = () => {
    if (!resolved) resolved = typeof ioOrFactory === 'function' ? ioOrFactory() : Promise.resolve(ioOrFactory ?? defaultRevisionSqlIo());
    return resolved;
  };
  // Capture and garbage collection for one owner are serialized so a collection never
  // removes an object that a concurrent capture has written but not yet referenced.
  const ownerLock = (userId: string) => `deplai-rev:${sha(userId).slice(0, 40)}`;

  async function ensureProject(exec: Sql, userId: string, conversationId: string): Promise<string> {
    const linked = await exec<Array<{ project_id: string; user_id: string }>>(
      'SELECT l.project_id, p.user_id FROM agent_project_conversations l JOIN agent_projects p ON p.id = l.project_id WHERE l.conversation_id = ? LIMIT 1',
      [conversationId],
    );
    if (linked[0]) {
      if (linked[0].user_id !== userId) throw new RevisionCaptureError('Revision project belongs to another owner.');
      return linked[0].project_id;
    }
    const owner = await exec<Array<{ title: string }>>('SELECT title FROM agent_conversations WHERE id = ? AND user_id = ? LIMIT 1', [conversationId, userId]);
    const projectId = randomUUID();
    const stamp = sqlTime(now());
    await exec('INSERT INTO agent_projects (id, user_id, name, canonical_revision_id, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)', [projectId, userId, (owner[0]?.title || 'Generated project').slice(0, 255), stamp, stamp]);
    await exec('INSERT INTO agent_project_conversations (project_id, conversation_id, created_at) VALUES (?, ?, ?)', [projectId, conversationId, stamp]);
    return projectId;
  }

  async function putObjects(exec: Sql, userId: string, items: Array<{ sha256: string; contents: string | Buffer }>) {
    const stamp = sqlTime(now());
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.sha256)) continue;
      seen.add(item.sha256);
      await exec(
        'INSERT IGNORE INTO agent_revision_objects (user_id, sha256, size_bytes, encoding, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, item.sha256, Buffer.byteLength(item.contents), 'gzip', gzipSync(item.contents), stamp],
      );
    }
  }

  async function readBytes(exec: Sql, userId: string, digest: string): Promise<Buffer | null> {
    const rows = await exec<Array<{ content: Buffer; encoding: string }>>('SELECT content, encoding FROM agent_revision_objects WHERE user_id = ? AND sha256 = ? LIMIT 1', [userId, digest]);
    if (!rows[0]) return null;
    const raw = Buffer.from(rows[0].content);
    const bytes = rows[0].encoding === 'gzip' ? gunzipSync(raw) : raw;
    if (sha(bytes) !== digest) throw new RevisionCaptureError('Revision object failed its integrity check.');
    return bytes;
  }

  async function readObject(exec: Sql, userId: string, digest: string): Promise<string | null> {
    return (await readBytes(exec, userId, digest))?.toString('utf8') ?? null;
  }

  async function fileBytes(userId: string, projectId: string, revisionId: string, relative: string): Promise<Buffer | null> {
    if (!DIGEST.test(revisionId)) return null;
    const sql = await io();
    const rows = await sql.query<Array<{ sha256: string }>>(
      'SELECT f.sha256 FROM agent_revision_files f JOIN agent_projects p ON p.id = f.project_id WHERE f.project_id = ? AND f.revision_id = ? AND f.path = ? AND p.user_id = ? LIMIT 1',
      [projectId, revisionId, relative, userId],
    );
    return rows[0] ? readBytes(sql.query, userId, rows[0].sha256) : null;
  }

  async function writeArtifacts(exec: Sql, context: Omit<CaptureContext, 'kind'>, artifacts: Record<string, string>, revisionId: string | null) {
    const valid = Object.entries(artifacts).filter(([name]) => ARTIFACT_NAME.test(name));
    await putObjects(exec, context.userId, valid.map(([, contents]) => ({ sha256: sha(contents), contents })));
    const stamp = sqlTime(now());
    for (const [name, contents] of valid) {
      await exec(
        `INSERT INTO agent_execution_artifacts (execution_id, name, user_id, sha256, size_bytes, revision_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE sha256 = VALUES(sha256), size_bytes = VALUES(size_bytes), revision_id = VALUES(revision_id), created_at = VALUES(created_at)`,
        [context.executionId, name, context.userId, sha(contents), Buffer.byteLength(contents, 'utf8'), revisionId, stamp],
      );
    }
  }

  async function store(prepared: Prepared, context: CaptureContext, skipped: { binary: string[] }): Promise<CapturedRevision> {
    checkContext(context);
    const sql = await io();
    return sql.lock(ownerLock(context.userId), () => sql.transaction(async exec => {
      const projectId = await ensureProject(exec, context.userId, context.conversationId);
      const chain = await exec<Array<Record<string, unknown>>>(`${CHAIN_SELECT} WHERE c.execution_id = ? ORDER BY c.sequence_no DESC LIMIT 1 FOR UPDATE`, [context.executionId]);
      const head = chain[0] ? chainRow(chain[0]) : null;
      if (context.kind === 'ready' || context.kind === 'failed') {
        await exec('UPDATE agent_project_revisions SET verification_state = ? WHERE project_id = ? AND id = ?', [context.kind === 'ready' ? 'verified' : 'failed', projectId, prepared.revisionId]);
      }
      if (head && head.revisionId === prepared.revisionId) {
        if (Object.keys(prepared.artifacts).length) await writeArtifacts(exec, context, prepared.artifacts, prepared.revisionId);
        return { ...head, appended: false, skipped };
      }
      const existing = await exec<Array<{ parent_revision_id: string | null }>>('SELECT parent_revision_id FROM agent_project_revisions WHERE project_id = ? AND id = ? LIMIT 1', [projectId, prepared.revisionId]);
      let parentRevisionId = head?.revisionId ?? null;
      if (!parentRevisionId) {
        const lineage = await exec<Array<{ seed_revision_id: string | null }>>('SELECT seed_revision_id FROM agent_executions WHERE id = ? LIMIT 1', [context.executionId]);
        parentRevisionId = lineage[0]?.seed_revision_id ?? null;
      }
      const stamp = sqlTime(now());
      if (!existing[0]) {
        await putObjects(exec, context.userId, prepared.entries);
        await exec(
          `INSERT INTO agent_project_revisions (id, project_id, conversation_id, parent_revision_id, execution_id, kind, verification_state, file_count, total_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [prepared.revisionId, projectId, context.conversationId, parentRevisionId, context.executionId, context.kind, context.kind === 'ready' ? 'verified' : context.kind === 'failed' ? 'failed' : 'pending', prepared.entries.length, prepared.totalBytes, stamp],
        );
        for (const entry of prepared.entries) {
          await exec('INSERT INTO agent_revision_files (project_id, revision_id, path, sha256, size_bytes) VALUES (?, ?, ?, ?, ?)', [projectId, prepared.revisionId, entry.path, entry.sha256, entry.size]);
        }
      }
      const sequence = (head?.sequence ?? 0) + 1;
      await exec(
        'INSERT INTO agent_execution_revisions (execution_id, sequence_no, project_id, revision_id, kind, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [context.executionId, sequence, projectId, prepared.revisionId, context.kind, context.taskId ?? null, stamp],
      );
      await exec('UPDATE agent_executions SET project_id = ?, head_revision_id = ? WHERE id = ? AND user_id = ?', [projectId, prepared.revisionId, context.executionId, context.userId]);
      if (context.kind === 'ready') await exec('UPDATE agent_projects SET canonical_revision_id = ?, updated_at = ? WHERE id = ?', [prepared.revisionId, stamp, projectId]);
      if (Object.keys(prepared.artifacts).length) await writeArtifacts(exec, context, prepared.artifacts, prepared.revisionId);
      return {
        sequence,
        projectId,
        revisionId: prepared.revisionId,
        parentRevisionId: existing[0]?.parent_revision_id ?? parentRevisionId,
        kind: context.kind,
        taskId: context.taskId ?? null,
        fileCount: prepared.entries.length,
        totalBytes: prepared.totalBytes,
        createdAt: now(),
        appended: true,
        skipped,
      };
    }));
  }

  async function manifest(projectId: string, revisionId: string): Promise<ManifestEntry[]> {
    if (!DIGEST.test(revisionId)) return [];
    const sql = await io();
    const rows = await sql.query<Array<{ path: string; sha256: string; size_bytes: number }>>('SELECT path, sha256, size_bytes FROM agent_revision_files WHERE project_id = ? AND revision_id = ? ORDER BY path ASC', [projectId, revisionId]);
    return rows.map(row => ({ path: row.path, sha256: row.sha256, size: Number(row.size_bytes) }));
  }

  return {
    async capture(root, context) {
      const tree = await readCaptureTree(root);
      return store(prepareRevision(tree.files, tree.blobs), context, { binary: [] });
    },
    async captureFiles(input, context, blobs) {
      return store(prepareRevision(input, blobs), context, { binary: [] });
    },
    async attachArtifacts(context, artifacts, revisionId) {
      checkContext(context);
      const sql = await io();
      await sql.lock(ownerLock(context.userId), () => sql.transaction(exec => writeArtifacts(exec, context, artifacts, revisionId)));
    },
    async chain(executionId) {
      const sql = await io();
      const rows = await sql.query<Array<Record<string, unknown>>>(`${CHAIN_SELECT} WHERE c.execution_id = ? ORDER BY c.sequence_no ASC`, [executionId]);
      return rows.map(chainRow);
    },
    async heads(executionIds) {
      const ids = executionIds.filter(id => UUID.test(id));
      if (!ids.length) return {};
      const sql = await io();
      const rows = await sql.query<Array<Record<string, unknown>>>(
        `${CHAIN_SELECT} JOIN (SELECT execution_id, MAX(sequence_no) AS head FROM agent_execution_revisions WHERE execution_id IN (${ids.map(() => '?').join(', ')}) GROUP BY execution_id) h
          ON h.execution_id = c.execution_id AND h.head = c.sequence_no`,
        ids,
      );
      const out: Record<string, ExecutionRevision> = {};
      for (const row of rows) out[String(row.execution_id ?? '')] = chainRow(row);
      return out;
    },
    manifest,
    async readFile(userId, projectId, revisionId, relative) {
      const bytes = await fileBytes(userId, projectId, revisionId, relative);
      return bytes ? blobOf(bytes).text : null;
    },
    async readBlob(userId, projectId, revisionId, relative) {
      const bytes = await fileBytes(userId, projectId, revisionId, relative);
      return bytes ? blobOf(bytes) : null;
    },
    async artifacts(executionId) {
      const sql = await io();
      const rows = await sql.query<Array<Record<string, unknown>>>(`SELECT name, sha256, size_bytes, revision_id, ${STAMP('created_at')} AS created_at FROM agent_execution_artifacts WHERE execution_id = ? ORDER BY name ASC`, [executionId]);
      return rows.map(row => ({ name: String(row.name), sha256: String(row.sha256), size: Number(row.size_bytes), revisionId: row.revision_id ? String(row.revision_id) : null, createdAt: String(row.created_at) }));
    },
    async readArtifact(userId, executionId, name) {
      if (!ARTIFACT_NAME.test(name)) return null;
      const sql = await io();
      const rows = await sql.query<Array<{ sha256: string }>>('SELECT sha256 FROM agent_execution_artifacts WHERE execution_id = ? AND name = ? AND user_id = ? LIMIT 1', [executionId, name, userId]);
      return rows[0] ? readObject(sql.query, userId, rows[0].sha256) : null;
    },
    async materialize(userId, projectId, revisionId, target) {
      const sql = await io();
      const owner = await sql.query<Array<{ user_id: string }>>('SELECT user_id FROM agent_projects WHERE id = ? LIMIT 1', [projectId]);
      if (owner[0]?.user_id !== userId) throw new RevisionCaptureError('Revision is not owned by this user.');
      const entries = await manifest(projectId, revisionId);
      if (!entries.length) throw new RevisionCaptureError('Revision was not found.');
      await assertEmptyTarget(target);
      const contents: Array<{ path: string; contents: Buffer }> = [];
      for (const entry of entries) {
        const bytes = await readBytes(sql.query, userId, entry.sha256);
        if (bytes == null) throw new RevisionCaptureError('Revision object is missing.');
        contents.push({ path: entry.path, contents: bytes });
      }
      return writeMaterialized(target, contents);
    },
    async recordLineage(executionId, lineage) {
      if (!UUID.test(executionId)) throw new RevisionCaptureError('Revision execution is invalid.');
      if (lineage.parentExecutionId && !UUID.test(lineage.parentExecutionId)) throw new RevisionCaptureError('Parent execution is invalid.');
      if (lineage.seedRevisionId && !DIGEST.test(lineage.seedRevisionId)) throw new RevisionCaptureError('Seed revision is invalid.');
      const sql = await io();
      await sql.query('UPDATE agent_executions SET parent_execution_id = ?, seed_revision_id = ? WHERE id = ?', [lineage.parentExecutionId, lineage.seedRevisionId, executionId]);
    },
    async lineage(executionId) {
      const sql = await io();
      const rows = await sql.query<Array<{ parent_execution_id: string | null; seed_revision_id: string | null }>>('SELECT parent_execution_id, seed_revision_id FROM agent_executions WHERE id = ? LIMIT 1', [executionId]);
      return { parentExecutionId: rows[0]?.parent_execution_id ?? null, seedRevisionId: rows[0]?.seed_revision_id ?? null };
    },
    async deleteConversation(userId, conversationId, executionIds) {
      const sql = await io();
      const ids = executionIds.filter(id => UUID.test(id));
      await sql.lock(ownerLock(userId), () => sql.transaction(async exec => {
        if (ids.length) {
          const marks = ids.map(() => '?').join(', ');
          await exec(`DELETE FROM agent_execution_revisions WHERE execution_id IN (${marks})`, ids);
          await exec(`DELETE FROM agent_execution_artifacts WHERE execution_id IN (${marks}) AND user_id = ?`, [...ids, userId]);
        }
        const projects = await exec<Array<{ project_id: string }>>(
          'SELECT l.project_id FROM agent_project_conversations l JOIN agent_projects p ON p.id = l.project_id WHERE l.conversation_id = ? AND p.user_id = ?',
          [conversationId, userId],
        );
        for (const { project_id: projectId } of projects) {
          await exec('DELETE FROM agent_execution_revisions WHERE project_id = ?', [projectId]);
          await exec('DELETE FROM agent_revision_files WHERE project_id = ?', [projectId]);
          await exec('DELETE FROM agent_project_revisions WHERE project_id = ?', [projectId]);
          await exec('DELETE FROM agent_projects WHERE id = ? AND user_id = ?', [projectId, userId]);
        }
        await exec(
          `DELETE o FROM agent_revision_objects o
            WHERE o.user_id = ?
              AND NOT EXISTS (SELECT 1 FROM agent_revision_files f JOIN agent_projects p ON p.id = f.project_id WHERE p.user_id = o.user_id AND f.sha256 = o.sha256)
              AND NOT EXISTS (SELECT 1 FROM agent_execution_artifacts a WHERE a.user_id = o.user_id AND a.sha256 = o.sha256)`,
          [userId],
        );
      }));
    },
  };
}

/** Captures the current worktree as the execution's next revision. Returns null when capture failed; the failure is reported through onError. */
export type RevisionRecorder = (kind: RevisionKind, taskId?: string | null) => Promise<CapturedRevision | null>;

export type RevisionCaptureFailure = { kind: RevisionKind; taskId: string | null; message: string };

export function worktreeRecorder(store: RevisionStore, root: string, context: Omit<CaptureContext, 'kind' | 'taskId'>, onError: (failure: RevisionCaptureFailure) => void): RevisionRecorder {
  return async (kind, taskId = null) => {
    try {
      return await store.capture(root, { ...context, kind, taskId });
    } catch (error) {
      const message = error instanceof RevisionCaptureError ? error.message : 'Generated source could not be stored as a revision.';
      onError({ kind, taskId, message });
      return null;
    }
  };
}

let productionStore: RevisionStore | null = null;

export function productionRevisionStore(): RevisionStore {
  productionStore ??= createMysqlRevisionStore();
  return productionStore;
}
