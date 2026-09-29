import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExecutionTraceRecord } from '../conversation-types';
import { compareInvalidPatch, emptyToolStats, recordToolEvent, v1BenchmarkRecord, v1ReadyGaps, type V1BenchmarkEvidence } from './benchmark';
import { evaluateReadyGate } from './ready-gate';

function tools(events: Array<Parameters<typeof recordToolEvent>[1] & { at: number }>) {
  const stats = emptyToolStats();
  for (const { at, ...event } of events) recordToolEvent(stats, event, at);
  return stats;
}

const usage = { modelCalls: 4, inputTokens: 1000, outputTokens: 200, cachedTokens: 0, toolCalls: 6 };
const REV = (n: number) => String(n).repeat(64).slice(0, 64);

function evidence(overrides: Partial<V1BenchmarkEvidence> = {}): V1BenchmarkEvidence {
  const preview = { status: 'healthy', revisionId: REV(3) } as Parameters<typeof evaluateReadyGate>[0]['preview'];
  const gate = evaluateReadyGate({ revisionId: REV(3), durable: true, preview, homeRendered: { desktop: true, mobile: true }, coreJourneyIds: ['browse'], journeys: [{ journeyId: 'browse', status: 'passed', reason: null }], findings: [], evaluations: [], evaluationIncomplete: null });
  return {
    productId: 'shopping', prompt: 'Build a shop', conversationId: 'c1', executionId: 'e1', executionStatus: 'ready',
    startedAt: '2026-09-29T10:00:00.000Z', readyAt: '2026-09-29T10:20:00.000Z', durationMs: 1_210_000,
    tasks: [
      { taskId: 'task-data', attempt: 1, bundleId: 'b1', model: 'z-ai/glm-5.3-flash', outcome: 'completed', durationMs: 60_000, usage, repairRounds: 0, checks: [], tools: tools([{ tool: 'read_files', ok: true, files: 3, changedPaths: [], at: 5_000 }, { tool: 'write_files', ok: true, files: 2, changedPaths: ['prisma/schema.prisma', 'prisma/seed.ts'], at: 20_000 }]) },
      { taskId: 'task-app', attempt: 1, bundleId: 'b1', model: 'z-ai/glm-5.3-flash', outcome: 'TASK_FAILED', durationMs: 90_000, usage, repairRounds: 3, checks: [], tools: tools([{ tool: 'apply_patch', ok: false, code: 'INVALID_PATCH', changedPaths: [], at: 1_000 }, { tool: 'apply_patch', ok: false, code: 'STALE_FILE', changedPaths: [], at: 2_000 }]) },
      { taskId: 'task-app', attempt: 2, bundleId: 'b1', model: 'z-ai/glm-5.3-flash', outcome: 'completed', durationMs: 50_000, usage, repairRounds: 1, checks: [], tools: tools([{ tool: 'apply_patch', ok: true, files: 1, changedPaths: ['app/page.tsx'], at: 3_000 }]) },
    ],
    gate,
    evaluations: [
      { epoch: 1, evaluator: 'browser', status: 'completed', findings: [{ severity: 'MAJOR' }], evidence: {} },
      { epoch: 2, evaluator: 'browser', status: 'completed', findings: [{ severity: 'MINOR' }], evidence: {} },
      { epoch: 2, evaluator: 'journey', status: 'completed', findings: [], evidence: { journeys: [{ id: 'browse', status: 'passed' }] } },
    ],
    revisions: [{ kind: 'task', taskId: 'task-data', revisionId: REV(1) }, { kind: 'repair', taskId: 'task-repair-1', revisionId: REV(2) }, { kind: 'ready', taskId: null, revisionId: REV(3) }],
    usage: [{ model: 'z-ai/glm-5.3-flash', inputTokens: 5000, outputTokens: 900 }, { model: 'gemini:gemini-3.5-flash-lite', inputTokens: 700, outputTokens: 100 }],
    ...overrides,
  };
}

test('tool statistics count files per call, patch failures and time to first write', () => {
  const stats = tools([
    { tool: 'read_files', ok: true, files: 4, changedPaths: [], at: 100 },
    { tool: 'apply_patch', ok: false, code: 'INVALID_PATCH', changedPaths: [], at: 200 },
    { tool: 'write_files', ok: true, files: 2, changedPaths: ['a.ts', 'b.ts'], at: 900 },
    { tool: 'apply_patch', ok: true, files: 1, changedPaths: ['a.ts'], at: 1200 },
  ]);
  assert.equal(stats.readCalls, 1);
  assert.equal(stats.filesRead, 4);
  assert.equal(stats.editCalls, 3);
  assert.equal(stats.editsApplied, 2);
  assert.equal(stats.filesEdited, 3);
  assert.equal(stats.invalidPatch, 1);
  assert.equal(stats.firstWriteMs, 900);
  assert.deepEqual(stats.failures, { INVALID_PATCH: 1 });
});

test('the v1 benchmark record is derived from stored telemetry, evaluations, gate and usage', () => {
  const record = v1BenchmarkRecord(evidence());
  assert.equal(record.model, 'z-ai/glm-5.3-flash');
  assert.equal(record.completion, true, 'a task that failed and then completed on its next attempt counts as completed');
  assert.equal(record.previewReady, true);
  assert.equal(record.build, true);
  assert.equal(record.headRevisionId, REV(3));
  assert.equal(record.totals.invalidPatch, 1);
  assert.equal(record.totals.staleFile, 1);
  assert.equal(record.totals.filesPerRead, 3);
  assert.equal(record.totals.filesPerEdit, 1.5);
  assert.equal(record.totals.timeToFirstWriteMs, 20_000);
  assert.equal(record.totals.timeToReadyMs, 1_200_000);
  assert.equal(record.totals.healEpochs, 1);
  assert.deepEqual(record.findings.final, { BLOCKING: 0, MAJOR: 0, MINOR: 1 });
  assert.equal(record.totals.inputTokens, 5700, 'gateway usage rows include critic calls no task owns');
  assert.deepEqual(record.browser.journeys, [{ id: 'browse', status: 'passed' }]);
  assert.deepEqual(record.missingTelemetry, ['task-repair-1']);
  assert.deepEqual(v1ReadyGaps(record), ['telemetry missing for task-repair-1']);
  const complete = evidence();
  complete.revisions = complete.revisions.filter(item => item.kind !== 'repair');
  assert.deepEqual(v1ReadyGaps(v1BenchmarkRecord(complete)), []);
});

test('ready gaps name every unproven Preview Ready requirement', () => {
  const failed = v1BenchmarkRecord(evidence({ executionStatus: 'blocked', readyAt: null, gate: null, evaluations: [] }));
  const gaps = v1ReadyGaps(failed);
  assert.ok(gaps.includes('status is blocked'));
  assert.ok(gaps.includes('the preview did not build and start'));
  assert.ok(gaps.includes('no core journey evidence'));
  assert.ok(gaps.includes('the Ready gate did not pass'));
  assert.equal(failed.totals.timeToReadyMs, null);
  const swapped = evidence();
  swapped.tasks = swapped.tasks.map(task => ({ ...task, model: 'x-ai/grok-4' }));
  assert.ok(v1ReadyGaps(v1BenchmarkRecord(swapped)).includes('coding model was x-ai/grok-4'));
  assert.throws(() => v1BenchmarkRecord(evidence({ executionId: null })));
});

test('INVALID_PATCH rate compares legacy tool observations with v1 edits', () => {
  const legacy = [{ toolObservations: [
    { turn: 1, tool: 'edit_file', target: 'a', result: 'INVALID_PATCH' },
    { turn: 2, tool: 'edit_file', target: 'a', result: 'ok' },
    { turn: 3, tool: 'write_file', target: 'b', result: 'ok' },
    { turn: 4, tool: 'read_file', target: 'b', result: 'ok' },
  ] }] as unknown as ExecutionTraceRecord[];
  const comparison = compareInvalidPatch(legacy, v1BenchmarkRecord(evidence()));
  assert.deepEqual(comparison.legacy, { editCalls: 3, invalidPatch: 1, rate: 0.33 });
  assert.deepEqual(comparison.v1, { editCalls: 4, invalidPatch: 1, rate: 0.25 });
});
