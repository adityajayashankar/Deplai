import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkRecord, compareBenchmarks, readyGaps, type BenchmarkEvidence } from './benchmark-record';
import { emptyGateEvidence } from './runtime-gate-evidence';

const HEAD = 'a'.repeat(64);

function trace(taskId: string, specialist: string, runtime: 'legacy' | 'pi', extra: Record<string, unknown> = {}) {
  return {
    taskId, specialist, model: 'z-ai/glm-5.3-flash', runtime, modelCalls: 4, toolCallsUsed: 10, inputTokens: 1000, outputTokens: 200, durationMs: 60_000,
    compactionEvents: 0, sourceRevisionId: HEAD, verification: 'PASS', status: 'completed',
    verificationRuns: [{ id: `${taskId}:verification-1`, command: ['python', '-m', 'py_compile', 'apps/api/main.py'], state: 'passed', exitCode: 0, summary: '', rerunCount: 1 }],
    lifecycle: { repairEpochs: [] },
    ...extra,
  };
}

function evidence(runtime: 'legacy' | 'pi' = 'legacy'): BenchmarkEvidence {
  const gate = {
    ...emptyGateEvidence('e1', HEAD),
    status: 'passed' as const,
    migration: { passed: true, summary: 'applied' },
    health: { database: true, backend: true, frontend: true },
    openApi: { passed: true, divergence: [] },
    schemaFuzz: { passed: true, summary: 'ok' },
    browser: { passed: true, steps: [], consoleErrors: 0, desktop: true, mobile: true },
    accessibility: { passed: true, detail: '' },
    security: { passed: true, checks: [{ id: 'gitleaks', status: 'passed' as const, detail: '' }] },
    critics: { product: [], visual: [], code: [], blockers: [] },
  };
  const { logs: _logs, ...stored } = gate;
  return {
    conversationId: 'c1',
    executionId: 'e1',
    specId: 's1',
    specVersion: 1,
    executionStatus: 'ready',
    headRevisionId: HEAD,
    revisions: [{ kind: 'ready', taskId: null, revisionId: HEAD }],
    traces: [
      trace('task-database', 'database-architect', runtime),
      trace('task-backend', 'backend-engineer', runtime, { lifecycle: { repairEpochs: [{ id: 'r1' }] } }),
      trace('task-auth', 'auth-rbac-engineer', runtime),
      trace('task-frontend', 'frontend-engineer', runtime),
    ],
    runtimeGate: stored,
    openRouter: [{}, {}],
    durationMs: 900_000,
  };
}

test('a ready benchmark record proves every Ready requirement from stored evidence', () => {
  const record = benchmarkRecord(evidence(), 'prompt', 'z-ai/glm-5.3-flash');
  assert.deepEqual(readyGaps(record), []);
  assert.deepEqual(record.runtime, ['legacy']);
  assert.equal(record.totals.modelTurns, 16);
  assert.equal(record.totals.repairEpochs, 1);
  assert.equal(record.tasks[1].verificationIds[0], 'task-backend:verification-1');
  assert.equal(record.usageRows, 2);
});

test('missing or mismatched evidence is reported, never assumed', () => {
  const noMobile = evidence();
  noMobile.runtimeGate = { ...noMobile.runtimeGate!, browser: { ...noMobile.runtimeGate!.browser!, mobile: false } };
  assert.deepEqual(readyGaps(benchmarkRecord(noMobile, 'p', 'm')), ['browser acceptance not proven on desktop and mobile']);
  const stale = evidence();
  stale.headRevisionId = 'b'.repeat(64);
  assert.ok(readyGaps(benchmarkRecord(stale, 'p', 'm')).includes('runtime gate did not verify the head revision'));
  const failedAuth = evidence();
  (failedAuth.traces as Array<Record<string, unknown>>)[2] = trace('task-auth', 'auth-rbac-engineer', 'legacy', { status: 'failed', verification: 'FAIL' });
  assert.ok(readyGaps(benchmarkRecord(failedAuth, 'p', 'm')).includes('auth-rbac-engineer failed'));
  const noGate = { ...evidence(), runtimeGate: null, executionStatus: 'failed' };
  assert.deepEqual(readyGaps(benchmarkRecord(noGate, 'p', 'm')), ['status is failed', 'no runtime gate evidence']);
  const failedBuild = { ...noGate, traces: { failure: null, agentTraces: noGate.traces } };
  assert.equal(benchmarkRecord(failedBuild, 'p', 'm').tasks.length, 4);
  assert.throws(() => benchmarkRecord({ ...evidence(), executionId: null }, 'p', 'm'));
});

test('the model and token totals come from traces and gateway usage when the runner does not name them', () => {
  const input = { ...evidence(), openRouter: [{ inputTokens: 5000, outputTokens: 700 }, { inputTokens: 1000, outputTokens: 300 }] };
  const record = benchmarkRecord(input, 'p');
  assert.equal(record.model, 'z-ai/glm-5.3-flash');
  assert.equal(record.totals.inputTokens, 6000);
  assert.equal(record.totals.outputTokens, 1000);
  const redacted = { ...evidence(), openRouter: [], traces: (evidence().traces as Array<Record<string, unknown>>).map(({ inputTokens: _i, outputTokens: _o, ...rest }) => rest) };
  assert.equal(benchmarkRecord(redacted, 'p').totals.inputTokens, 0);
});

test('a task without task-level checks is verified only by a passing browser gate on the head revision', () => {
  const unchecked = { verification: 'NOT_RUN', verificationRuns: [] };
  const input = evidence();
  (input.traces as Array<Record<string, unknown>>)[3] = trace('task-frontend', 'frontend-engineer', 'legacy', unchecked);
  assert.deepEqual(readyGaps(benchmarkRecord(input, 'p')), []);
  const noBrowser = evidence();
  (noBrowser.traces as Array<Record<string, unknown>>)[3] = trace('task-frontend', 'frontend-engineer', 'legacy', unchecked);
  noBrowser.runtimeGate = { ...noBrowser.runtimeGate!, status: 'failed', browser: { ...noBrowser.runtimeGate!.browser!, passed: false } };
  assert.ok(readyGaps(benchmarkRecord(noBrowser, 'p')).includes('frontend-engineer has no passing verification'));
  const failedChecks = evidence();
  (failedChecks.traces as Array<Record<string, unknown>>)[1] = trace('task-backend', 'backend-engineer', 'legacy', { verification: 'FAIL' });
  assert.ok(readyGaps(benchmarkRecord(failedChecks, 'p')).includes('backend-engineer has no passing verification'));
});

test('parity comparison reports deltas between the legacy baseline and the Pi candidate', () => {
  const baseline = benchmarkRecord(evidence('legacy'), 'p', 'm');
  const candidate = benchmarkRecord({ ...evidence('pi'), durationMs: 600_000 }, 'p', 'm');
  const comparison = compareBenchmarks(baseline, candidate);
  assert.deepEqual(candidate.runtime, ['pi']);
  assert.deepEqual(comparison.wallTimeMs, { baseline: 900_000, candidate: 600_000, delta: -300_000 });
  assert.deepEqual(comparison.tasksCompleted, { baseline: 4, candidate: 4, delta: 0 });
});
