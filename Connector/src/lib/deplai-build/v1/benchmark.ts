import type { ExecutionTraceRecord } from '../conversation-types';
import type { GateResult } from './ready-gate';

/**
 * nextjs-v1 benchmark record. Every number is derived from stored evidence: task telemetry
 * rows, browser evaluation rows, the ready-gate artifact, the revision chain and gateway
 * usage rows. Nothing is taken from a model's own claim.
 */

export type ToolStats = {
  calls: Record<string, number>;
  failures: Record<string, number>;
  readCalls: number;
  filesRead: number;
  /** Every write_files/apply_patch attempt, including rejected ones. */
  editCalls: number;
  editsApplied: number;
  filesEdited: number;
  invalidPatch: number;
  staleFile: number;
  /** Milliseconds from task start to the first call that changed a file. */
  firstWriteMs: number | null;
};

export function emptyToolStats(): ToolStats {
  return { calls: {}, failures: {}, readCalls: 0, filesRead: 0, editCalls: 0, editsApplied: 0, filesEdited: 0, invalidPatch: 0, staleFile: 0, firstWriteMs: null };
}

export function recordToolEvent(stats: ToolStats, event: { tool: string; ok: boolean; code?: string; files?: number; changedPaths: string[] }, elapsedMs: number): void {
  stats.calls[event.tool] = (stats.calls[event.tool] ?? 0) + 1;
  if (!event.ok) stats.failures[event.code ?? 'FAILED'] = (stats.failures[event.code ?? 'FAILED'] ?? 0) + 1;
  if (event.code === 'INVALID_PATCH') stats.invalidPatch += 1;
  if (event.code === 'STALE_FILE') stats.staleFile += 1;
  if (event.tool === 'read_files') { stats.readCalls += 1; stats.filesRead += event.files ?? 0; }
  if (event.tool === 'write_files' || event.tool === 'apply_patch') {
    stats.editCalls += 1;
    if (event.ok) { stats.editsApplied += 1; stats.filesEdited += event.changedPaths.length; }
  }
  if (event.changedPaths.length && stats.firstWriteMs === null) stats.firstWriteMs = elapsedMs;
}

export type V1BenchmarkTask = {
  taskId: string;
  attempt: number;
  bundleId: string;
  model: string;
  outcome: string;
  durationMs: number;
  usage: { modelCalls: number; inputTokens: number; outputTokens: number; cachedTokens: number; toolCalls: number } | null;
  repairRounds: number;
  checks: Array<{ id: string; ok: boolean }>;
  tools: ToolStats | null;
};

export type V1BenchmarkEvaluation = { epoch: number; evaluator: string; status: string; findings: Array<{ severity?: unknown }>; evidence: unknown };

export type V1BenchmarkEvidence = {
  productId: string;
  prompt: string;
  conversationId: string;
  executionId: string | null;
  executionStatus: string | null;
  /** Execution start and the first moment the gate passed, from durable timestamps. */
  startedAt: string | null;
  readyAt: string | null;
  durationMs: number;
  /** In execution order. */
  tasks: V1BenchmarkTask[];
  gate: GateResult | null;
  evaluations: V1BenchmarkEvaluation[];
  revisions: Array<{ kind: string; taskId: string | null; revisionId: string }>;
  usage: Array<{ model?: unknown; inputTokens?: unknown; outputTokens?: unknown }>;
};

export type V1BenchmarkRecord = {
  version: 1;
  stack: 'nextjs-v1';
  productId: string;
  prompt: string;
  model: string;
  promptBundles: string[];
  conversationId: string;
  executionId: string;
  status: string;
  completion: boolean;
  build: boolean;
  previewReady: boolean;
  headRevisionId: string | null;
  revisions: Array<{ kind: string; taskId: string | null; revisionId: string }>;
  /** Tasks that captured a revision but have no telemetry row, so their counts are absent from the totals. */
  missingTelemetry: string[];
  tasks: Array<{ taskId: string; attempt: number; outcome: string; modelTurns: number; toolCalls: number; repairRounds: number; invalidPatch: number; staleFile: number; durationMs: number }>;
  browser: { desktop: boolean; mobile: boolean; journeys: Array<{ id: string; status: string }> };
  findings: { epochs: number; final: Record<'BLOCKING' | 'MAJOR' | 'MINOR', number> };
  totals: {
    modelTurns: number;
    toolCalls: number;
    workerRepairRounds: number;
    healEpochs: number;
    readCalls: number;
    filesPerRead: number;
    editCalls: number;
    filesPerEdit: number;
    invalidPatch: number;
    staleFile: number;
    inputTokens: number;
    outputTokens: number;
    timeToFirstWriteMs: number | null;
    timeToReadyMs: number | null;
    wallTimeMs: number;
  };
  usageRows: number;
};

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0);
const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 100) / 100 : 0);

function latestAttempts(tasks: V1BenchmarkTask[]): Map<string, V1BenchmarkTask> {
  const latest = new Map<string, V1BenchmarkTask>();
  for (const task of tasks) if ((latest.get(task.taskId)?.attempt ?? 0) <= task.attempt) latest.set(task.taskId, task);
  return latest;
}

export function v1BenchmarkRecord(evidence: V1BenchmarkEvidence): V1BenchmarkRecord {
  if (!evidence.executionId) throw new Error('Benchmark evidence has no execution id.');
  const tasks = evidence.tasks;
  const sum = (pick: (task: V1BenchmarkTask) => number) => tasks.reduce((total, task) => total + pick(task), 0);
  const tools = (task: V1BenchmarkTask) => task.tools ?? emptyToolStats();
  let elapsed = 0;
  let firstWrite: number | null = null;
  for (const task of tasks) {
    const write = tools(task).firstWriteMs;
    if (write !== null) { firstWrite = elapsed + write; break; }
    elapsed += task.durationMs;
  }
  const epochs = [...new Set(evidence.evaluations.map(item => item.epoch))].sort((a, b) => a - b);
  const last = epochs.at(-1);
  const final = { BLOCKING: 0, MAJOR: 0, MINOR: 0 };
  for (const row of evidence.evaluations.filter(item => item.epoch === last)) {
    for (const finding of row.findings) if (finding.severity === 'BLOCKING' || finding.severity === 'MAJOR' || finding.severity === 'MINOR') final[finding.severity] += 1;
  }
  const journeyRow = evidence.evaluations.find(item => item.epoch === last && item.evaluator === 'journey');
  const journeys = ((journeyRow?.evidence as { journeys?: Array<{ id?: unknown; status?: unknown }> } | undefined)?.journeys ?? []).map(item => ({ id: String(item.id ?? ''), status: String(item.status ?? '') }));
  const gateOk = (id: string) => Boolean(evidence.gate?.checks.find(item => item.id === id)?.ok);
  const models = [...new Set(tasks.map(task => task.model).filter(Boolean))];
  const usageRows = evidence.usage.filter(row => row && typeof row === 'object');
  const readCalls = sum(task => tools(task).readCalls);
  const editCalls = sum(task => tools(task).editCalls);
  const startedAt = evidence.startedAt ? Date.parse(evidence.startedAt) : NaN;
  const readyAt = evidence.readyAt ? Date.parse(evidence.readyAt) : NaN;
  return {
    version: 1,
    stack: 'nextjs-v1',
    productId: evidence.productId,
    prompt: evidence.prompt,
    model: models.length === 1 ? models[0] : models.join(',') || 'unknown',
    promptBundles: [...new Set(tasks.map(task => task.bundleId))],
    conversationId: evidence.conversationId,
    executionId: evidence.executionId,
    status: evidence.executionStatus ?? 'unknown',
    completion: tasks.length > 0 && [...latestAttempts(tasks).values()].every(task => task.outcome === 'completed'),
    build: gateOk('preview-healthy'),
    previewReady: Boolean(evidence.gate?.ready) && evidence.executionStatus === 'ready',
    headRevisionId: evidence.revisions.at(-1)?.revisionId ?? null,
    revisions: evidence.revisions,
    missingTelemetry: [...new Set(evidence.revisions
      .filter(item => (item.kind === 'task' || item.kind === 'repair') && item.taskId && item.taskId !== 'starter')
      .map(item => item.taskId as string))].filter(id => !tasks.some(task => task.taskId === id)),
    tasks: tasks.map(task => ({ taskId: task.taskId, attempt: task.attempt, outcome: task.outcome, modelTurns: task.usage?.modelCalls ?? 0, toolCalls: task.usage?.toolCalls ?? 0, repairRounds: task.repairRounds, invalidPatch: tools(task).invalidPatch, staleFile: tools(task).staleFile, durationMs: task.durationMs })),
    browser: { desktop: gateOk('desktop-render'), mobile: gateOk('mobile-render'), journeys },
    findings: { epochs: epochs.length, final },
    totals: {
      modelTurns: sum(task => task.usage?.modelCalls ?? 0),
      toolCalls: sum(task => task.usage?.toolCalls ?? 0),
      workerRepairRounds: sum(task => task.repairRounds),
      healEpochs: Math.max(0, epochs.length - 1),
      readCalls,
      filesPerRead: ratio(sum(task => tools(task).filesRead), readCalls),
      editCalls,
      filesPerEdit: ratio(sum(task => tools(task).filesEdited), sum(task => tools(task).editsApplied ?? 0)),
      invalidPatch: sum(task => tools(task).invalidPatch),
      staleFile: sum(task => tools(task).staleFile),
      inputTokens: usageRows.length ? usageRows.reduce((total, row) => total + num(row.inputTokens), 0) : sum(task => task.usage?.inputTokens ?? 0),
      outputTokens: usageRows.length ? usageRows.reduce((total, row) => total + num(row.outputTokens), 0) : sum(task => task.usage?.outputTokens ?? 0),
      timeToFirstWriteMs: firstWrite,
      timeToReadyMs: Number.isFinite(startedAt) && Number.isFinite(readyAt) ? Math.max(0, readyAt - startedAt) : null,
      wallTimeMs: evidence.durationMs,
    },
    usageRows: usageRows.length,
  };
}

/** Every Preview Ready requirement the record does not prove. Empty means the run reached Preview Ready. */
export function v1ReadyGaps(record: V1BenchmarkRecord): string[] {
  const gaps: string[] = [];
  if (record.status !== 'ready') gaps.push(`status is ${record.status}`);
  if (!record.completion) gaps.push('not every task completed');
  if (!record.build) gaps.push('the preview did not build and start');
  if (!record.browser.desktop || !record.browser.mobile) gaps.push('the home page did not render on desktop and mobile');
  if (!record.browser.journeys.length) gaps.push('no core journey evidence');
  if (record.browser.journeys.some(item => item.status !== 'passed')) gaps.push('a core journey did not pass');
  if (record.findings.final.BLOCKING) gaps.push(`${record.findings.final.BLOCKING} BLOCKING finding(s) remain`);
  if (!record.previewReady) gaps.push('the Ready gate did not pass');
  if (record.model !== 'z-ai/glm-5.3-flash') gaps.push(`coding model was ${record.model}`);
  if (record.missingTelemetry.length) gaps.push(`telemetry missing for ${record.missingTelemetry.join(', ')}`);
  return gaps;
}

export type PatchComparison = Record<'legacy' | 'v1', { editCalls: number; invalidPatch: number; rate: number }>;

/** INVALID_PATCH rate of the legacy tools (from stored tool observations) against nextjs-v1 edits. */
export function compareInvalidPatch(legacyTraces: ExecutionTraceRecord[], v1: V1BenchmarkRecord): PatchComparison {
  const observations = legacyTraces.flatMap(trace => trace.toolObservations ?? []);
  const edits = observations.filter(item => /edit|write|patch/i.test(item.tool));
  const invalid = observations.filter(item => item.result === 'INVALID_PATCH').length;
  return {
    legacy: { editCalls: edits.length, invalidPatch: invalid, rate: ratio(invalid, edits.length) },
    v1: { editCalls: v1.totals.editCalls, invalidPatch: v1.totals.invalidPatch, rate: ratio(v1.totals.invalidPatch, v1.totals.editCalls) },
  };
}
