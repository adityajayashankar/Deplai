import type { RuntimeRecord } from './preview-runtime-types';

const byRuntime = new Map<string, RuntimeRecord>();
const byExecution = new Map<string, RuntimeRecord>();
const byPreview = new Map<string, RuntimeRecord>();

export function registerRuntime(record: RuntimeRecord): void {
  const execution = byExecution.get(record.identity.executionId);
  if (execution && execution.runtimeId !== record.runtimeId) throw new Error('Execution is already bound to a preview runtime.');
  const preview = byPreview.get(record.previewId);
  if (preview && preview.runtimeId !== record.runtimeId) throw new Error('Preview id belongs to another execution.');
  byRuntime.set(record.runtimeId, record);
  byExecution.set(record.identity.executionId, record);
  byPreview.set(record.previewId, record);
}

export function getRuntime(runtimeId: string): RuntimeRecord | null {
  return byRuntime.get(runtimeId) ?? null;
}

export function getRuntimeByExecution(executionId: string): RuntimeRecord | null {
  return byExecution.get(executionId) ?? null;
}

export function getRuntimeByPreview(previewId: string): RuntimeRecord | null {
  return byPreview.get(previewId) ?? null;
}

export function listRuntimes(): RuntimeRecord[] {
  return [...byRuntime.values()];
}

export function claimPreviewOrigin(executionId: string, origin: string): boolean {
  const record = byExecution.get(executionId);
  if (!record || record.cancelled || record.status === 'stopped' || record.status === 'failed') return false;
  for (const other of byRuntime.values()) {
    if (other.runtimeId !== record.runtimeId && other.origin === origin) return false;
  }
  record.origin = origin;
  return true;
}

export function retargetRuntime(executionId: string, revisionId: string): boolean {
  const record = byExecution.get(executionId);
  if (!record || !record.cleaned || !/^[a-f0-9]{64}$/i.test(revisionId) || record.identity.revisionId === revisionId) return false;
  record.identity = { ...record.identity, revisionId };
  record.browser = null;
  return true;
}

export function healthyPreview(previewId: string): { origin: string; previewId: string; executionId: string; revisionId: string } | null {
  const record = byPreview.get(previewId);
  if (!record || record.status !== 'healthy' || record.cancelled || !record.origin) return null;
  if (record.identity.revisionId.length < 8) return null;
  return { origin: record.origin, previewId: record.previewId, executionId: record.identity.executionId, revisionId: record.identity.revisionId };
}
