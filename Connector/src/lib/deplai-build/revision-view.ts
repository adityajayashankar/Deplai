import type { CodeFile, ExecutionRecord } from './conversation-types';
import type { ExecutionRevision, ManifestEntry, RevisionStore } from './revision-store';
import { parseGateEvidence, RUNTIME_GATE_ARTIFACT, type RuntimeGateEvidence } from './runtime-gate-evidence';
import { isSecretPath } from './agent-tools';
import { isRevisionPath } from './project-revision';

/**
 * Read-only projection of one execution's durable source for the workspace inspector.
 * Pure over a RevisionStore; callers must already have checked conversation ownership and
 * that the execution belongs to the conversation.
 */

export const LEGACY_REVISION = 'legacy';

export type RevisionFileChange = 'new' | 'changed' | 'unchanged';

export type RevisionFileView = {
  path: string;
  size: number;
  change: RevisionFileChange | null;
  /** Written by Deplai (contracts and metadata) rather than by a specialist. */
  generated: boolean;
};

export type RevisionEntryView = Pick<ExecutionRevision, 'sequence' | 'revisionId' | 'parentRevisionId' | 'kind' | 'taskId' | 'fileCount' | 'totalBytes' | 'createdAt'>;

export type ExecutionRevisionView = {
  executionId: string;
  source: 'revision' | 'legacy' | 'none';
  lineage: { parentExecutionId: string | null; seedRevisionId: string | null };
  revisions: RevisionEntryView[];
  /** The revision whose files are listed: the requested one, else the head. */
  selected: RevisionEntryView | null;
  /** What `change` is measured against. */
  baseline: { revisionId: string; label: string } | null;
  files: RevisionFileView[];
  runtimeGate: RuntimeGateEvidence | null;
  artifacts: string[];
};

/** Per-execution head summary sent with every workspace poll instead of file contents. */
export type RevisionSummary = {
  source: 'revision' | 'legacy';
  headRevisionId: string | null;
  kind: string | null;
  fileCount: number | null;
  totalBytes: number | null;
};

/** `binary` files carry no text; the viewer shows a placeholder and Download Code has the bytes. */
export type RevisionFileContent = { path: string; revisionId: string; size: number; contents: string; binary?: boolean };

const DIGEST = /^[0-9a-f]{64}$/;

function entry(revision: ExecutionRevision): RevisionEntryView {
  const { sequence, revisionId, parentRevisionId, kind, taskId, fileCount, totalBytes, createdAt } = revision;
  return { sequence, revisionId, parentRevisionId, kind, taskId, fileCount, totalBytes, createdAt };
}

function isGenerated(relative: string) {
  return relative.startsWith('.deplai/');
}

export async function revisionSummaries(store: RevisionStore | undefined, executions: ExecutionRecord[], legacy: (execution: ExecutionRecord) => boolean): Promise<Record<string, RevisionSummary | null>> {
  const heads = store && executions.length ? await store.heads(executions.map(item => item.id)).catch(() => ({} as Record<string, ExecutionRevision>)) : {};
  const out: Record<string, RevisionSummary | null> = {};
  for (const execution of executions) {
    const head = heads[execution.id];
    if (head) out[execution.id] = { source: 'revision', headRevisionId: head.revisionId, kind: head.kind, fileCount: head.fileCount, totalBytes: head.totalBytes };
    else out[execution.id] = legacy(execution) ? { source: 'legacy', headRevisionId: null, kind: null, fileCount: null, totalBytes: null } : null;
  }
  return out;
}

export async function executionRevisionView(input: {
  store: RevisionStore | undefined;
  userId: string;
  execution: ExecutionRecord;
  /** Earlier execution of the same conversation, used as the baseline for a normal build's head. */
  previous: ExecutionRecord | null;
  revisionId?: string | null;
  readLegacy: (execution: ExecutionRecord) => CodeFile[];
}): Promise<ExecutionRevisionView> {
  const { store, userId, execution } = input;
  const chain = store ? await store.chain(execution.id) : [];
  const lineage = store ? await store.lineage(execution.id) : { parentExecutionId: null, seedRevisionId: null };
  if (!chain.length) {
    const legacy = input.readLegacy(execution).filter(file => file.path !== '.deplai/preview.html');
    return {
      executionId: execution.id,
      source: legacy.length ? 'legacy' : 'none',
      lineage,
      revisions: [],
      selected: null,
      baseline: null,
      files: legacy.map(file => ({ path: file.path, size: Buffer.byteLength(file.contents, 'utf8'), change: null, generated: isGenerated(file.path) })),
      runtimeGate: null,
      artifacts: [],
    };
  }
  const head = chain.at(-1)!;
  const requested = input.revisionId ? chain.find(item => item.revisionId === input.revisionId) : head;
  if (!requested) throw new RevisionNotInExecution();
  const baseline = await baselineFor(store!, requested, requested === head, lineage.seedRevisionId, input.previous);
  const [manifest, prior, artifacts, gateRaw] = await Promise.all([
    store!.manifest(requested.projectId, requested.revisionId),
    baseline ? store!.manifest(baseline.projectId, baseline.revisionId) : Promise.resolve([] as ManifestEntry[]),
    store!.artifacts(execution.id),
    store!.readArtifact(userId, execution.id, RUNTIME_GATE_ARTIFACT),
  ]);
  const before = new Map(prior.map(item => [item.path, item.sha256]));
  return {
    executionId: execution.id,
    source: 'revision',
    lineage,
    revisions: chain.map(entry),
    selected: entry(requested),
    baseline: baseline ? { revisionId: baseline.revisionId, label: baseline.label } : null,
    files: manifest.map(item => ({
      path: item.path,
      size: item.size,
      change: baseline ? (!before.has(item.path) ? 'new' : before.get(item.path) === item.sha256 ? 'unchanged' : 'changed') : 'new',
      generated: isGenerated(item.path),
    })),
    runtimeGate: parseGateEvidence(gateRaw),
    artifacts: artifacts.map(item => item.name),
  };
}

async function baselineFor(store: RevisionStore, selected: ExecutionRevision, isHead: boolean, seedRevisionId: string | null, previous: ExecutionRecord | null): Promise<{ projectId: string; revisionId: string; label: string } | null> {
  if (!isHead) return selected.parentRevisionId ? { projectId: selected.projectId, revisionId: selected.parentRevisionId, label: 'the previous revision of this build' } : null;
  if (seedRevisionId) return { projectId: selected.projectId, revisionId: seedRevisionId, label: 'the failed revision this fix started from' };
  if (!previous) return null;
  const prior = (await store.heads([previous.id]))[previous.id];
  return prior ? { projectId: prior.projectId, revisionId: prior.revisionId, label: 'the previous build' } : null;
}

export async function executionRevisionFile(input: {
  store: RevisionStore | undefined;
  userId: string;
  execution: ExecutionRecord;
  revisionId: string;
  path: string;
  readLegacy: (execution: ExecutionRecord) => CodeFile[];
}): Promise<RevisionFileContent | null> {
  if (input.revisionId === LEGACY_REVISION) {
    const file = input.readLegacy(input.execution).find(item => item.path === input.path);
    return file ? { path: file.path, revisionId: LEGACY_REVISION, size: Buffer.byteLength(file.contents, 'utf8'), contents: file.contents } : null;
  }
  if (!DIGEST.test(input.revisionId) || !input.store) return null;
  const chain = await input.store.chain(input.execution.id);
  const revision = chain.find(item => item.revisionId === input.revisionId);
  if (!revision) throw new RevisionNotInExecution();
  return fileContent(input.store, input.userId, revision.projectId, revision.revisionId, input.path);
}

/** The same file in the revision `executionRevisionView` compares the selected revision against. */
export async function executionBaselineFile(input: {
  store: RevisionStore | undefined;
  userId: string;
  execution: ExecutionRecord;
  previous: ExecutionRecord | null;
  revisionId: string;
  path: string;
}): Promise<(RevisionFileContent & { baseline: string }) | null> {
  if (!DIGEST.test(input.revisionId) || !input.store) return null;
  const chain = await input.store.chain(input.execution.id);
  const selected = chain.find(item => item.revisionId === input.revisionId);
  if (!selected) throw new RevisionNotInExecution();
  const lineage = await input.store.lineage(input.execution.id);
  const baseline = await baselineFor(input.store, selected, selected === chain.at(-1), lineage.seedRevisionId, input.previous);
  if (!baseline) return null;
  const file = await fileContent(input.store, input.userId, baseline.projectId, baseline.revisionId, input.path);
  return file ? { ...file, baseline: baseline.label } : null;
}

export type RevisionArchive = { revisionId: string; files: Array<{ path: string; bytes: Buffer }> };

/** Every source file of one stored revision (the head when `revisionId` is null), byte-exact. */
export async function executionRevisionArchive(input: {
  store: RevisionStore | undefined;
  userId: string;
  execution: ExecutionRecord;
  revisionId: string | null;
}): Promise<RevisionArchive | null> {
  if (!input.store || (input.revisionId !== null && !DIGEST.test(input.revisionId))) return null;
  const chain = await input.store.chain(input.execution.id);
  const revision = input.revisionId === null ? chain.at(-1) : chain.find(item => item.revisionId === input.revisionId);
  if (!revision) {
    if (input.revisionId !== null) throw new RevisionNotInExecution();
    return null;
  }
  const manifest = await input.store.manifest(revision.projectId, revision.revisionId);
  const files: RevisionArchive['files'] = [];
  for (const entry of manifest) {
    if (!isRevisionPath(entry.path) || isSecretPath(entry.path)) continue;
    const blob = await input.store.readBlob(input.userId, revision.projectId, revision.revisionId, entry.path);
    if (!blob) throw new Error(`Stored source is incomplete: ${entry.path} is missing.`);
    files.push({ path: entry.path, bytes: blob.bytes });
  }
  return { revisionId: revision.revisionId, files };
}

async function fileContent(store: RevisionStore, userId: string, projectId: string, revisionId: string, relative: string): Promise<RevisionFileContent | null> {
  const blob = await store.readBlob(userId, projectId, revisionId, relative);
  if (!blob) return null;
  if (blob.binary || blob.text == null) return { path: relative, revisionId, size: blob.bytes.length, contents: '', binary: true };
  return { path: relative, revisionId, size: blob.bytes.length, contents: blob.text };
}

export class RevisionNotInExecution extends Error {
  constructor() {
    super('This revision does not belong to the selected build.');
    this.name = 'RevisionNotInExecution';
  }
}
