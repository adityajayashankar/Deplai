export type FailureCategory = 'VISUAL' | 'FRONTEND_RUNTIME' | 'API' | 'DATABASE' | 'AUTH' | 'QUEUE' | 'RUNTIME' | 'ARCHITECTURE' | 'INTEGRATION' | 'SECURITY';
export type RepairRoute = { category: FailureCategory; owner: string; guidance: string | null };
export type RepairTask = { evidence: string; acceptanceIds: string[]; baseRevision: string; allowedPaths: string[]; context: string; minimalChange: true };
export type RepairAttempt = { status: 'REPAIRED' | 'ROLLED_BACK' | 'BLOCKED'; revision: string; retest: string[] };

const owners: Record<FailureCategory, RepairRoute> = {
  VISUAL: { category: 'VISUAL', owner: 'frontend', guidance: null },
  FRONTEND_RUNTIME: { category: 'FRONTEND_RUNTIME', owner: 'frontend', guidance: null },
  API: { category: 'API', owner: 'backend', guidance: null },
  DATABASE: { category: 'DATABASE', owner: 'database', guidance: null },
  AUTH: { category: 'AUTH', owner: 'auth', guidance: null },
  QUEUE: { category: 'QUEUE', owner: 'queue-worker', guidance: null },
  RUNTIME: { category: 'RUNTIME', owner: 'runtime', guidance: null },
  ARCHITECTURE: { category: 'ARCHITECTURE', owner: 'architect', guidance: null },
  INTEGRATION: { category: 'INTEGRATION', owner: 'integration', guidance: null },
  SECURITY: { category: 'SECURITY', owner: 'security', guidance: 'Security engineer classifies the finding before the owner edits.' },
};

export function routeFailure(category: FailureCategory): RepairRoute {
  return owners[category];
}

export function startRepair(input: { category: FailureCategory; evidence: string; acceptanceIds: string[]; checkpointId: string; baseRevision: string; allowedPaths: string[]; context: string; attempt: number; maxAttempts: number; repairFailed?: boolean }): RepairAttempt & { task: RepairTask | null; route: RepairRoute } {
  if (!/^cp-[a-zA-Z0-9_-]+$/.test(input.checkpointId) || !/^[a-f0-9]{40}$/.test(input.baseRevision)) throw new Error('Repair requires a checkpoint and known-good revision');
  const route = routeFailure(input.category);
  if (input.attempt > input.maxAttempts) return { status: 'BLOCKED', revision: input.baseRevision, retest: [], task: null, route };
  const task: RepairTask = { evidence: input.evidence, acceptanceIds: input.acceptanceIds, baseRevision: input.baseRevision, allowedPaths: input.allowedPaths, context: input.context, minimalChange: true };
  if (input.repairFailed) return { status: 'ROLLED_BACK', revision: input.baseRevision, retest: [], task, route };
  return { status: 'REPAIRED', revision: input.baseRevision, retest: ['failing-check', 'regression', 'preview-restart', 'revision-consistency', 'verifier'], task, route };
}
