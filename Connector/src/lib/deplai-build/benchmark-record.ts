import type { ExecutionTraceRecord } from './conversation-types';
import type { RuntimeGateEvidence } from './runtime-gate-evidence';

/**
 * Frozen summary of one live benchmark build. It is derived only from the stored
 * evidence (traces, revision chain, runtime gate, usage rows), never from a claim.
 */
export type BenchmarkRecord = {
  version: 1;
  prompt: string;
  model: string;
  runtime: Array<'legacy' | 'pi'>;
  conversationId: string;
  executionId: string;
  specId: string | null;
  specVersion: number | null;
  status: string;
  headRevisionId: string | null;
  revisions: Array<{ kind: string; taskId: string | null; revisionId: string }>;
  tasks: Array<{
    taskId: string;
    specialist: string;
    runtime: 'legacy' | 'pi';
    status: ExecutionTraceRecord['status'];
    code: string | null;
    sourceRevisionId: string | null;
    verificationIds: string[];
    verificationPassed: boolean;
    /** The task declared no task-level checks, so only the runtime gate on the head revision can verify it. */
    gateVerified: boolean;
    modelTurns: number;
    toolCalls: number;
    compactions: number;
    repairEpochs: number;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
  }>;
  gate: {
    revisionId: string;
    status: RuntimeGateEvidence['status'];
    migration: boolean;
    health: { database: boolean; backend: boolean; frontend: boolean };
    openApi: boolean;
    schemaFuzz: boolean;
    browser: { passed: boolean; desktop: boolean; mobile: boolean; consoleErrors: number };
    accessibility: boolean;
    security: { passed: boolean; checks: Array<{ id: string; status: string }> };
    critics: { product: number; visual: number; code: number; blockers: number };
    repairs: number;
    repairTriggers: Array<{ taskId: string; source: 'runtime' | 'review' }>;
  } | null;
  totals: { modelTurns: number; toolCalls: number; compactions: number; repairEpochs: number; inputTokens: number; outputTokens: number; wallTimeMs: number };
  usageRows: number;
};

export type BenchmarkEvidence = {
  conversationId: string;
  executionId: string | null;
  specId?: string | null;
  specVersion?: number | null;
  executionStatus?: string | null;
  traces?: unknown;
  revisions?: Array<{ kind: string; taskId: string | null; revisionId: string }>;
  headRevisionId?: string | null;
  runtimeGate?: Omit<RuntimeGateEvidence, 'logs'> | null;
  openRouter?: unknown;
  durationMs?: number;
};

const CORE_SPECIALISTS = ['database-architect', 'backend-engineer', 'auth-rbac-engineer', 'frontend-engineer'] as const;

function traces(input: unknown): ExecutionTraceRecord[] {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? (input as { agentTraces?: unknown }).agentTraces : input;
  return Array.isArray(value) ? value.filter((item): item is ExecutionTraceRecord => Boolean(item && typeof item === 'object' && typeof (item as ExecutionTraceRecord).taskId === 'string')) : [];
}

type UsageRow = { model?: unknown; inputTokens?: unknown; outputTokens?: unknown };

function usageRows(input: unknown): UsageRow[] {
  return Array.isArray(input) ? input.filter((row): row is UsageRow => Boolean(row && typeof row === 'object')) : [];
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function benchmarkRecord(evidence: BenchmarkEvidence, prompt: string, model?: string): BenchmarkRecord {
  if (!evidence.executionId) throw new Error('Benchmark evidence has no execution id.');
  const stored = traces(evidence.traces);
  const rows = usageRows(evidence.openRouter);
  const observedModels = [...new Set(stored.map((trace) => trace.model).filter((value): value is string => typeof value === 'string' && value.length > 0))];
  const tasks = stored.map((trace) => ({
    taskId: trace.taskId,
    specialist: trace.specialist,
    runtime: trace.runtime === 'pi' ? 'pi' as const : 'legacy' as const,
    status: trace.status,
    code: trace.code ?? null,
    sourceRevisionId: trace.sourceRevisionId ?? null,
    verificationIds: trace.verificationRuns.map((run) => run.id),
    verificationPassed: trace.verification === 'PASS',
    gateVerified: trace.status === 'completed' && trace.verification === 'NOT_RUN' && trace.verificationRuns.length === 0,
    modelTurns: trace.modelCalls,
    toolCalls: trace.toolCallsUsed,
    compactions: trace.compactionEvents ?? 0,
    repairEpochs: trace.lifecycle?.repairEpochs?.length ?? 0,
    inputTokens: count(trace.inputTokens),
    outputTokens: count(trace.outputTokens),
    durationMs: trace.durationMs,
  }));
  const gate = evidence.runtimeGate ?? null;
  const sum = (pick: (task: BenchmarkRecord['tasks'][number]) => number) => tasks.reduce((total, task) => total + pick(task), 0);
  return {
    version: 1,
    prompt,
    model: model || observedModels.join(', ') || 'unknown',
    runtime: [...new Set(tasks.map((task) => task.runtime))],
    conversationId: evidence.conversationId,
    executionId: evidence.executionId,
    specId: evidence.specId ?? null,
    specVersion: evidence.specVersion ?? null,
    status: evidence.executionStatus ?? 'unknown',
    headRevisionId: evidence.headRevisionId ?? null,
    revisions: (evidence.revisions ?? []).map((item) => ({ kind: item.kind, taskId: item.taskId, revisionId: item.revisionId })),
    tasks,
    gate: gate ? {
      revisionId: gate.revisionId,
      status: gate.status,
      migration: gate.migration?.passed === true,
      health: { database: gate.health?.database === true, backend: gate.health?.backend === true, frontend: gate.health?.frontend === true },
      openApi: gate.openApi?.passed === true,
      schemaFuzz: gate.schemaFuzz?.passed === true,
      browser: { passed: gate.browser?.passed === true, desktop: gate.browser?.desktop === true, mobile: gate.browser?.mobile === true, consoleErrors: gate.browser?.consoleErrors ?? 0 },
      accessibility: gate.accessibility?.passed === true,
      security: { passed: gate.security?.passed === true, checks: (gate.security?.checks ?? []).map((check) => ({ id: check.id, status: check.status })) },
      critics: { product: gate.critics?.product.length ?? 0, visual: gate.critics?.visual.length ?? 0, code: gate.critics?.code.length ?? 0, blockers: gate.critics?.blockers.length ?? 0 },
      repairs: gate.repairs,
      repairTriggers: (gate.repairTriggers ?? []).map((item) => ({ taskId: item.taskId, source: item.source })),
    } : null,
    totals: {
      modelTurns: sum((task) => task.modelTurns),
      toolCalls: sum((task) => task.toolCalls),
      compactions: sum((task) => task.compactions),
      repairEpochs: sum((task) => task.repairEpochs),
      // Gateway usage rows also meter critic, repair, and planning calls that no task trace owns.
      inputTokens: rows.length ? rows.reduce((total, row) => total + count(row.inputTokens), 0) : sum((task) => task.inputTokens),
      outputTokens: rows.length ? rows.reduce((total, row) => total + count(row.outputTokens), 0) : sum((task) => task.outputTokens),
      wallTimeMs: evidence.durationMs ?? 0,
    },
    usageRows: rows.length,
  };
}

/** Every Ready requirement the record does not prove. An empty list is a Ready baseline. */
export function readyGaps(record: BenchmarkRecord): string[] {
  const gaps: string[] = [];
  const gate = record.gate;
  const gateProvedHead = Boolean(gate && gate.status === 'passed' && record.headRevisionId && gate.revisionId === record.headRevisionId && gate.browser.passed);
  if (record.status !== 'ready') gaps.push(`status is ${record.status}`);
  for (const specialist of CORE_SPECIALISTS) {
    const task = record.tasks.filter((item) => item.specialist === specialist).at(-1);
    if (!task) gaps.push(`${specialist} did not run`);
    else if (task.status !== 'completed') gaps.push(`${specialist} ${task.status}`);
    else if (task.gateVerified ? !gateProvedHead : !task.verificationPassed || !task.verificationIds.length) gaps.push(`${specialist} has no passing verification`);
  }
  if (!gate) return [...gaps, 'no runtime gate evidence'];
  if (gate.status !== 'passed') gaps.push('runtime gate failed');
  if (!record.headRevisionId || gate.revisionId !== record.headRevisionId) gaps.push('runtime gate did not verify the head revision');
  if (!gate.migration) gaps.push('database schema not applied');
  if (!gate.health.database || !gate.health.backend || !gate.health.frontend) gaps.push('runtime not healthy');
  if (!gate.openApi) gaps.push('OpenAPI contract not matched');
  if (!gate.schemaFuzz) gaps.push('API robustness not proven');
  if (!gate.browser.passed || !gate.browser.desktop || !gate.browser.mobile) gaps.push('browser acceptance not proven on desktop and mobile');
  if (!gate.accessibility) gaps.push('accessibility not proven');
  if (!gate.security.passed) gaps.push('security baseline not passed');
  if (gate.critics.blockers) gaps.push('critic blockers remain');
  return gaps;
}

export type BenchmarkComparison = Record<keyof BenchmarkRecord['totals'] | 'tasksCompleted' | 'tasksTotal', { baseline: number; candidate: number; delta: number }>;

export function compareBenchmarks(baseline: BenchmarkRecord, candidate: BenchmarkRecord): BenchmarkComparison {
  const row = (a: number, b: number) => ({ baseline: a, candidate: b, delta: b - a });
  const completed = (record: BenchmarkRecord) => record.tasks.filter((task) => task.status === 'completed').length;
  return {
    modelTurns: row(baseline.totals.modelTurns, candidate.totals.modelTurns),
    toolCalls: row(baseline.totals.toolCalls, candidate.totals.toolCalls),
    compactions: row(baseline.totals.compactions, candidate.totals.compactions),
    repairEpochs: row(baseline.totals.repairEpochs, candidate.totals.repairEpochs),
    inputTokens: row(baseline.totals.inputTokens, candidate.totals.inputTokens),
    outputTokens: row(baseline.totals.outputTokens, candidate.totals.outputTokens),
    wallTimeMs: row(baseline.totals.wallTimeMs, candidate.totals.wallTimeMs),
    tasksCompleted: row(completed(baseline), completed(candidate)),
    tasksTotal: row(baseline.tasks.length, candidate.tasks.length),
  };
}
