import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentModel } from '../agent-model';
import { makeFinding } from '../critics/findings';
import { createMemoryRevisionStore } from '../revision-store';
import type { RunTaskInput, CodingWorkerOutcome } from '../worker/coding-worker';
import type { BrowserEvaluation } from './evaluate';
import { PRODUCT_SPEC_ARTIFACT, runV1Pipeline, V1BuildError, type PreviewOps, type V1PipelineInput } from './pipeline';
import type { V1Preview } from './preview';
import { coreJourneys, type ProductSpec } from './product-spec';
import { SHOPPING_REQUEST } from './product-spec.test';

const EXECUTION = '11111111-2222-4333-8444-555555555555';
const CONVERSATION = '99999999-2222-4333-8444-555555555555';

const noModel: AgentModel = { complete: async () => ({ text: 'not a product spec', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }) };

function fakeWorkers(options: { fail?: string } = {}) {
  const calls: Array<{ taskId: string; system: string; user: string; checks: string[]; writePaths: string[]; protectedPaths: string[] }> = [];
  let destroyed = 0;
  return {
    calls,
    destroyed: () => destroyed,
    runner: {
      async runTask(input: RunTaskInput): Promise<CodingWorkerOutcome> {
        calls.push({ taskId: input.taskId, system: input.job.system, user: input.job.user, checks: input.job.checks.map(item => item.id), writePaths: input.job.writePaths, protectedPaths: input.job.protectedPaths });
        const failed = options.fail === input.taskId;
        const file = path.join(input.workspace, 'app', 'generated', `${input.taskId}.ts`);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `export const task = ${JSON.stringify(input.taskId)};\n`);
        input.onEvent?.({ t: 'event', kind: 'tool', tool: 'write_files', ok: true, durationMs: 1, changedPaths: [`app/generated/${input.taskId}.ts`] });
        input.onEvent?.({ t: 'event', kind: 'check', result: { id: 'typecheck', command: 'npx tsc --noEmit', ok: !failed, exitCode: failed ? 2 : 0, durationMs: 5, output: failed ? 'error TS2322' : '', timedOut: false } });
        return {
          containerName: `cw-${input.taskId}`,
          result: {
            status: failed ? 'failed' : 'completed',
            code: failed ? 'REPAIR_BUDGET_EXHAUSTED' : 'TASK_COMPLETED',
            summary: failed ? 'Type errors remain.' : `Implemented ${input.taskId}.`,
            changedPaths: [`app/generated/${input.taskId}.ts`],
            checks: [{ id: 'typecheck', command: 'npx tsc --noEmit', ok: !failed, exitCode: failed ? 2 : 0, durationMs: 5, output: '', timedOut: false }],
            usage: { modelCalls: 3, inputTokens: 1000, outputTokens: 400, cachedTokens: 0, toolCalls: 4 },
            repairRounds: failed ? 3 : 0,
            durationMs: 10,
          },
          crash: null,
          hello: { node: 'v22', uid: 10001 },
          exitCode: 0,
          modelCalls: 3,
          durationMs: 10,
        };
      },
      async destroyExecution() { destroyed += 1; },
    },
  };
}

function fakePreviews() {
  const booted: Array<{ revisionId: string; files: string[] }> = [];
  const stopped: string[] = [];
  const ops: PreviewOps = {
    start: async (input) => {
      const generated = path.join(input.source, 'app', 'generated');
      booted.push({ revisionId: input.revisionId, files: existsSync(generated) ? readdirSync(generated) : [] });
      assert.ok(existsSync(path.join(input.source, 'package.json')), 'preview source is a materialized revision');
      for (const phase of ['prepare', 'database', 'health'] as const) input.onPhase?.(phase, 'started');
      return {
        previewId: `p-${booted.length}`, executionId: input.executionId, conversationId: input.conversationId, userId: input.userId, revisionId: input.revisionId,
        status: 'healthy', origin: 'http://127.0.0.1:45555', phases: [], failure: null, accounts: [],
        image: { runtime: 'deplai-nextjs-runtime:1.0.0', runtimeId: null, database: 'postgres:16-alpine' },
        startedAt: new Date().toISOString(), readyAt: new Date().toISOString(),
      } satisfies V1Preview;
    },
    stop: async (id) => { stopped.push(id); },
    stopExecution: async () => undefined,
  };
  return { ops, booted, stopped };
}

function evaluation(spec: ProductSpec, findings: BrowserEvaluation['findings']): BrowserEvaluation {
  return {
    findings,
    incomplete: null,
    evidence: {},
    snapshots: [],
    journeys: coreJourneys(spec).map(item => ({ journeyId: item.id, title: item.title, role: item.role, status: 'passed' as const, reason: null, claim: 'ok', steps: [], postconditions: [], finalUrl: '/', pageErrors: [], modelCalls: 2, durationMs: 5, screenshotArtifact: null })),
    evaluations: [],
    homeRendered: { desktop: true, mobile: true },
  };
}

function baseInput(overrides: Partial<V1PipelineInput>): V1PipelineInput {
  return {
    userId: 'user-1', organizationId: 'org-1', conversationId: CONVERSATION, executionId: EXECUTION,
    request: SHOPPING_REQUEST, decisions: [], mode: { kind: 'create' },
    model: noModel, evaluator: async () => { throw new Error('unused'); },
    revisions: createMemoryRevisionStore(),
    ...overrides,
  };
}

test('nextjs-v1 pipeline: DAG tasks run in workers, previews boot from durable revisions, an overflow is self-healed, the gate passes', async () => {
  const workers = fakeWorkers();
  const previews = fakePreviews();
  const revisions = createMemoryRevisionStore();
  const events: string[] = [];
  const notices: string[] = [];
  const telemetry: string[] = [];
  const overflow = makeFinding('layout', { severity: 'MAJOR', category: 'horizontal-overflow', page: '/products', viewport: 'mobile', evidence: 'Document 520px at 390px', description: '/products scrolls horizontally at mobile width.' });
  const result = await runV1Pipeline(baseInput({
    revisions,
    workers: workers.runner,
    previews: previews.ops,
    evaluate: async (_preview, epoch, spec) => evaluation(spec, epoch === 0 ? [overflow] : []),
    recordTask: async record => { telemetry.push(`${record.taskId}:${record.bundle.bundleId.slice(0, 8)}`); },
    emit: async notice => { notices.push(`${notice.checkpoint}:${notice.activity}`); },
    onEvent: type => events.push(type),
  }));

  assert.equal(result.gate.ready, true, result.gate.blocking.join('; '));
  assert.equal(result.heal.stop, 'clean');
  assert.equal(result.compiler.kind, 'deterministic', 'an invalid analyst answer falls back to the deterministic compiler');
  assert.deepEqual(workers.calls.map(call => call.taskId), ['task-data-model', 'task-application', 'task-auth', 'task-integration', 'task-repair-1'].filter(id => id !== 'task-auth' || result.spec.auth.required));
  for (const call of workers.calls) {
    assert.ok(call.protectedPaths.includes('package.json'));
    assert.match(call.system, /SKILLS \(Deplai-maintained guidance/);
  }
  const repair = workers.calls.at(-1)!;
  assert.match(repair.user, /untrusted-workspace-data/);
  assert.match(repair.user, /horizontal-overflow on \/products/);
  assert.deepEqual(repair.checks, ['prismaGenerate', 'typecheck', 'build']);

  assert.equal(previews.booted.length, 2);
  assert.ok(previews.booted[0].files.includes('task-integration.ts'), 'first preview contains every DAG task output');
  assert.ok(previews.booted[1].files.includes('task-repair-1.ts'), 'second preview is the repaired child revision');
  assert.notEqual(previews.booted[0].revisionId, previews.booted[1].revisionId);
  assert.deepEqual(previews.stopped, ['p-1'], 'the pre-repair preview is released');
  assert.equal(result.preview.revisionId, result.revisionId);

  const chain = await revisions.chain(EXECUTION);
  assert.deepEqual(chain.map(item => `${item.kind}:${item.taskId ?? ''}`).slice(0, 2), ['task:starter', 'task:task-data-model']);
  assert.ok(chain.some(item => item.kind === 'repair' && item.taskId === 'task-repair-1'));
  assert.equal(chain.at(-1)!.revisionId, result.revisionId);
  const spec = JSON.parse((await revisions.readArtifact('user-1', EXECUTION, PRODUCT_SPEC_ARTIFACT))!) as ProductSpec;
  assert.equal(spec.stackProfile, 'nextjs-v1');
  const gate = JSON.parse((await revisions.readArtifact('user-1', EXECUTION, 'ready-gate.json'))!) as { gate: { ready: boolean } };
  assert.equal(gate.gate.ready, true);

  assert.equal(telemetry.length, workers.calls.length);
  assert.equal(workers.destroyed(), 1, 'workers of the execution are destroyed');
  assert.ok(notices.includes('preview_starting:starting_preview'));
  assert.ok(notices.includes('repairing:repairing'));
  assert.ok(events.includes('ReadyForReview'));
  assert.ok(result.files['app/generated/task-repair-1.ts']);
});

test('nextjs-v1 pipeline: a failed task stops the build with its code, records a failed revision and never starts a preview', async () => {
  const workers = fakeWorkers({ fail: 'task-application' });
  const previews = fakePreviews();
  const revisions = createMemoryRevisionStore();
  await assert.rejects(
    runV1Pipeline(baseInput({ revisions, workers: workers.runner, previews: previews.ops, evaluate: async () => { throw new Error('not reached'); } })),
    (error: unknown) => error instanceof V1BuildError && error.code === 'REPAIR_BUDGET_EXHAUSTED' && /typecheck did not pass/.test(error.message) && error.tasks.length === 2,
  );
  assert.equal(previews.booted.length, 0);
  const chain = await revisions.chain(EXECUTION);
  assert.equal(chain.at(-1)!.kind, 'failed');
  assert.equal(workers.destroyed(), 1);
});

test('nextjs-v1 pipeline: a persistent BLOCKING finding exhausts three epochs and the gate refuses Ready', async () => {
  const workers = fakeWorkers();
  const previews = fakePreviews();
  const broken = makeFinding('runtime', { severity: 'BLOCKING', category: 'server-error', page: '/cart', evidence: 'GET /cart -> 500', description: '/cart does not load.' });
  await assert.rejects(
    runV1Pipeline(baseInput({ workers: workers.runner, previews: previews.ops, evaluate: async (_p, _e, spec) => evaluation(spec, [broken]) })),
    (error: unknown) => error instanceof V1BuildError && error.code === 'PREVIEW_NOT_READY' && Boolean(error.gate) && /no-blocking-findings/.test(error.message),
  );
  assert.equal(previews.booted.length, 3);
  assert.equal(workers.calls.filter(call => call.taskId.startsWith('task-repair')).length, 2);
});

test('nextjs-v1 pipeline: modify restores the parent revision, appends the modification and runs only the modify task', async () => {
  const revisions = createMemoryRevisionStore();
  const first = fakeWorkers();
  const created = await runV1Pipeline(baseInput({ revisions, workers: first.runner, previews: fakePreviews().ops, evaluate: async (_p, _e, spec) => evaluation(spec, []) }));
  const workers = fakeWorkers();
  const child = '22222222-2222-4333-8444-555555555555';
  const modified = await runV1Pipeline(baseInput({
    revisions,
    executionId: child,
    workers: workers.runner,
    previews: fakePreviews().ops,
    evaluate: async (_p, _e, spec) => evaluation(spec, []),
    mode: { kind: 'modify', request: 'Add a wishlist page', seed: { parentExecutionId: EXECUTION, projectId: created.projectId, revisionId: created.revisionId, spec: created.spec, failure: null } },
  }));
  assert.deepEqual(workers.calls.map(call => call.taskId), ['task-modify']);
  assert.match(workers.calls[0].user, /Add a wishlist page/);
  assert.equal(modified.compiler.kind, 'seed');
  assert.equal(modified.spec.modifications.at(-1)?.request, 'Add a wishlist page');
  assert.ok(modified.files['app/generated/task-integration.ts'], 'parent source is carried forward');
  assert.ok(modified.files['app/generated/task-modify.ts']);
  assert.deepEqual(await revisions.lineage(child), { parentExecutionId: EXECUTION, seedRevisionId: created.revisionId });
});
