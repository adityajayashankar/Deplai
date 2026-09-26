export type FileSaveRequest = { baseRevision: string; currentRevision: string; baseHash: string; currentHash: string };

export function evaluateFileSave(input: FileSaveRequest): { ok: true } | { ok: false; code: 'REVISION_CONFLICT' } {
  if (input.baseRevision !== input.currentRevision || input.baseHash !== input.currentHash) return { ok: false, code: 'REVISION_CONFLICT' };
  return { ok: true };
}

export type BrowserCodeCache = {
  authoritative: false;
  projectId: string;
  revisionId: string;
  fileHash: string;
  dirty: boolean;
};

export function browserCacheRecord(input: { projectId: string; revisionId: string; fileHash: string; dirty?: boolean }): BrowserCodeCache {
  return { authoritative: false, projectId: input.projectId, revisionId: input.revisionId, fileHash: input.fileHash, dirty: Boolean(input.dirty) };
}
