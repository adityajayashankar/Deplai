import test from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationWorkspace, ExecutionRecord, ExecutionTraceRecord, MessageRecord } from '@/lib/deplai-build/conversation-types';
import type { AgentRuntimeView } from '@/lib/deplai-build/runtime-view';
import type { ExecutionRevisionView } from '@/lib/deplai-build/revision-view';
import { emptyGateEvidence, type RuntimeGateEvidence } from '@/lib/deplai-build/runtime-gate-evidence';
import {
  apiEndpoints,
  buildPlan,
  checkGroups,
  checkLabel,
  composeRequest,
  databaseTables,
  executionFiles,
  executionLog,
  failureView,
  fileTree,
  previewView,
  retryTarget,
  revisionOf,
  testCounts,
  transcriptItems,
} from './workspace-model';

const C = '00000000-0000-4000-8000-0000000000c1';
const K = '00000000-0000-4000-8000-0000000000a1';
const E1 = '00000000-0000-4000-8000-0000000000e1';
const E2 = '00000000-0000-4000-8000-0000000000e2';

function trace(taskId: string, specialist: string, extra: Partial<ExecutionTraceRecord>): ExecutionTraceRecord {
  return {
    taskId, specialist, model: 'm', runtime: 'legacy', modelCalls: 3, iterationsUsed: 3, maxIterations: 20, finishReasons: [], toolCallsUsed: 9, toolBudget: 40,
    inputTokens: 1, outputTokens: 1, totalTokens: 2, requestedOutputTokens: 1, effectiveOutputTokens: 1, capSource: 'x', skillInjections: [], filesRead: [], filesChanged: [],
    verification: 'PASS', verificationRuns: [], completionToolCalls: 1, completionRejections: 0, completionRejectionReasons: [], repeatedActionFingerprints: [], durationMs: 45_000, status: 'completed',
    ...extra,
  };
}

function failedExecution(id = E1, createdAt = '2026-09-27T09:10:00.000Z'): ExecutionRecord {
  return {
    id, conversationId: C, specId: 's1', specVersion: 1, clarificationId: K, userId: 'u', previewId: null, previewUrl: null, codebaseId: id,
    status: 'failed', note: 'Agent task task-backend failed: REPAIR_DECISION_REQUIRED: The final repair decision turn made no edit.', summary: '', quality: null, events: [], decisions: [],
    diagnostics: {
      failure: { code: 'REPAIR_DECISION_REQUIRED', message: 'Agent task task-backend failed: REPAIR_DECISION_REQUIRED: no edit', taskId: 'task-backend', specialist: 'backend-engineer', failedAt: '2026-09-27T09:23:06.758Z' },
      agentTraces: [
        trace('task-database', 'database-architect', {
          filesChanged: ['database/schema.sql', 'database/schema.test.js'],
          verificationRuns: [
            { id: 'verification-1', command: ['node', '--test', 'database/schema.test.js'], state: 'passed', exitCode: 0, summary: 'ℹ tests 6 ℹ pass 6 ℹ fail 0', rerunCount: 1 },
            { id: 'verification-2', command: ['postgres-schema', 'database/schema.sql'], state: 'passed', exitCode: 0, summary: 'CREATE TABLE', rerunCount: 1 },
          ],
        }),
        trace('task-backend', 'backend-engineer', {
          status: 'failed', code: 'REPAIR_DECISION_REQUIRED', modelCalls: 6, verification: 'FAIL',
          filesChanged: ['apps/api/requirements.txt', 'apps/api/main.py', 'apps/api/test_api.py'],
          verificationRuns: [
            { id: 'verification-1', command: ['python', '-m', 'py_compile', 'apps/api/main.py'], state: 'passed', exitCode: 0, summary: '', rerunCount: 1 },
            { id: 'verification-2', command: ['python', '-m', 'pytest', 'apps/api'], state: 'failed', exitCode: 1, summary: 'ERROR apps/api/test_api.py::test_member - InFailedSqlTransaction ===== 4 passed, 5 warnings, 8 errors in 0.83s ===== code: PYTEST_FAILED', rerunCount: 2, startedAt: '2026-09-27T09:20:00.000Z' },
            { id: 'verification-3', command: ['openapi-check', '.deplai/contracts/api.openapi.json', 'apps/api'], state: 'passed', exitCode: 0, summary: 'OpenAPI paths', rerunCount: 1 },
            { id: 'verification-4', command: ['postgres-api', 'apps/api', 'database/schema.sql'], state: 'passed', exitCode: 0, summary: 'PROBE_APP_WRITE', rerunCount: 1 },
          ],
        }),
      ],
      verificationRuns: [], durableArtifacts: [], temporaryWorktreeDiscarded: true, diagnosticsIncomplete: false,
    },
    progress: {
      executionId: id, conversationId: C, specId: 's1', specVersion: 1, sequence: 82, status: 'failed', checkpoint: 'failed',
      startedAt: createdAt, lastHeartbeatAt: createdAt, lastProgressAt: createdAt, activityAt: null, workerId: 'w', leaseExpiresAt: null, activeTask: null,
      tasks: [
        { id: 'task-database', title: 'Finalize the data schema', specialist: 'database-architect', status: 'completed', activity: null, target: null, startedAt: '2026-09-27T09:10:01.000Z' },
        { id: 'task-backend', title: 'Implement the API', specialist: 'backend-engineer', status: 'failed', activity: null, target: 'apps/api', startedAt: '2026-09-27T09:11:00.000Z' },
        { id: 'task-auth', title: 'Add roles', specialist: 'auth-rbac-engineer', status: 'queued', activity: null, target: null, startedAt: null },
        { id: 'task-frontend', title: 'Build the interface', specialist: 'frontend-engineer', status: 'queued', activity: null, target: null, startedAt: null },
        { id: 'task-preview', title: 'Start the preview', specialist: 'runtime-engineer', status: 'queued', activity: null, target: null, startedAt: null },
        { id: 'task-browser', title: 'Check flows', specialist: 'browser-qa', status: 'queued', activity: null, target: null, startedAt: null },
      ],
      activity: null, activityTarget: null, attempt: null, attemptLimit: null, findingCount: null,
      failure: { code: 'REPAIR_DECISION_REQUIRED', message: 'Agent task task-backend failed: REPAIR_DECISION_REQUIRED: no edit', taskId: 'task-backend', specialist: 'backend-engineer', lastActivity: 'apps/api' },
      history: [
        { sequence: 1, eventId: `${id}:1`, checkpoint: 'planning', label: 'Planning application', at: createdAt, taskId: null },
        { sequence: 4, eventId: `${id}:4`, checkpoint: 'implementing', label: 'Building the application', at: '2026-09-27T09:10:01.000Z', taskId: 'task-database' },
        { sequence: 82, eventId: `${id}:82`, checkpoint: 'failed', label: 'Build stopped', at: '2026-09-27T09:23:06.758Z', taskId: 'task-backend' },
      ],
    },
    createdAt, updatedAt: '2026-09-27T09:23:06.782Z',
  };
}

function message(sequence: number, kind: MessageRecord['kind'], body: string, refId: string | null, createdAt: string): MessageRecord {
  return { id: `m${sequence}`, conversationId: C, sequence, role: kind === 'request' || kind === 'answers' ? 'user' : 'assistant', kind, body, refId, createdAt };
}

function workspace(executions: ExecutionRecord[], messages: MessageRecord[], status: ConversationWorkspace['conversation']['status'] = 'blocked'): ConversationWorkspace {
  return {
    conversation: { id: C, userId: 'u', title: 'Build a project tracker', status, createdAt: '2026-09-27T09:00:00.000Z', updatedAt: '2026-09-27T09:23:06.782Z' },
    messages,
    clarifications: [{ id: K, conversationId: C, userId: 'u', requestText: 'Build a project tracker for teams', understanding: 'x', questions: [], choices: {}, custom: {}, status: 'accepted', createdAt: '2026-09-27T09:01:00.000Z', updatedAt: '2026-09-27T09:01:00.000Z' }],
    specs: [],
    executions,
    revisions: {},
  };
}

const NO_REVISION = { view: null, load: 'idle' as const, error: '' };
const R1 = '1'.repeat(64);
const R2 = '2'.repeat(64);

function revisionView(executionId: string, files: ExecutionRevisionView['files'], extra: Partial<ExecutionRevisionView> = {}): ExecutionRevisionView {
  const entry = { sequence: 1, revisionId: R1, parentRevisionId: null, kind: 'failed' as const, taskId: null, fileCount: files.length, totalBytes: 10, createdAt: '2026-09-27T09:23:00.000Z' };
  return { executionId, source: 'revision', lineage: { parentExecutionId: null, seedRevisionId: null }, revisions: [entry], selected: entry, baseline: null, files, runtimeGate: null, artifacts: [], ...extra };
}

const baseMessages = [
  message(1, 'request', 'Build a project tracker for teams', null, '2026-09-27T09:00:30.000Z'),
  message(2, 'understanding', 'The request already decides the product-defining facts.', K, '2026-09-27T09:01:00.000Z'),
  message(3, 'milestone', 'Specifying the product, implementing it, and checking it against the request.', K, '2026-09-27T09:09:59.000Z'),
  message(4, 'error', 'Agent task task-backend failed: REPAIR_DECISION_REQUIRED', E1, '2026-09-27T09:23:06.782Z'),
];

test('check labels use product language instead of runner names', () => {
  assert.equal(checkLabel(['python', '-m', 'py_compile', 'apps/api/main.py']), 'Python compile');
  assert.equal(checkLabel(['python', '-m', 'pytest', 'apps/api']), 'pytest');
  assert.equal(checkLabel(['openapi-check', 'x', 'y']), 'OpenAPI contract');
  assert.equal(checkLabel(['postgres-api', 'apps/api']), 'Database/API integration check');
  assert.deepEqual(testCounts('===== 4 passed, 5 warnings, 8 errors in 0.83s'), { passed: 4, failed: 0, errors: 8, skipped: 0 });
  assert.deepEqual(testCounts('ℹ tests 6 ℹ pass 6 ℹ fail 0'), { passed: 6, failed: 0, errors: 0, skipped: 0 });
  assert.equal(testCounts('CREATE TABLE'), null);
});

test('plan marks database done, backend failed, and later stages not reached', () => {
  const plan = buildPlan(failedExecution());
  const byId = Object.fromEntries(plan.map((stage) => [stage.id, stage]));
  assert.deepEqual(plan.map((stage) => stage.id), ['understand', 'plan', 'architecture', 'build', 'preview', 'review', 'final']);
  assert.equal(byId.understand.kind, 'success');
  assert.equal(byId.build.kind, 'failed');
  assert.equal(byId.preview.kind, 'pending');
  assert.deepEqual(byId.build.tasks.map((task) => `${task.label}:${task.kind}`), ['Database:success', 'Backend:failed', 'Authentication:pending', 'Frontend:pending']);
  assert.deepEqual(byId.preview.tasks.map((task) => task.label), ['Preview runtime']);
  assert.deepEqual(byId.review.tasks.map((task) => task.label), ['Browser checks']);
  const backend = byId.build.tasks[1];
  assert.equal(backend.modelTurns, 6);
  assert.equal(backend.failedCheck, 'pytest');
  assert.deepEqual(backend.checks, { passed: 3, failed: 1, total: 4 });
});

test('failure view explains the blocker in user language and keeps the raw code', () => {
  const failure = failureView(failedExecution())!;
  assert.equal(failure.title, 'Backend build stopped');
  assert.equal(failure.summary, 'pytest failed during backend verification.');
  assert.equal(failure.explanation, 'Deplai could not safely repair the backend automatically.');
  assert.equal(failure.code, 'REPAIR_DECISION_REQUIRED');
  assert.deepEqual(failure.counts, { passed: 4, failed: 0, errors: 8, skipped: 0 });
  assert.equal(failure.modelTurns, 6);
});

test('checks group by task and report queued tasks as not reached', () => {
  const groups = checkGroups(failedExecution(), null);
  assert.equal(groups[0].title, 'Database verification');
  assert.equal(groups[0].kind, 'success');
  assert.equal(groups[1].kind, 'failed');
  assert.deepEqual(groups[1].rows.map((row) => `${row.label}:${row.state}`), ['Python compile:passed', 'pytest:failed', 'OpenAPI contract:passed', 'Database/API integration check:passed']);
  assert.equal(groups[2].note, 'Not reached in this build.');
});

test('transcript folds the failure message into its execution block', () => {
  const items = transcriptItems(workspace([failedExecution()], baseMessages));
  assert.deepEqual(items.map((item) => item.type), ['request', 'questions', 'execution']);
  const block = items[2];
  assert.equal(block.type === 'execution' && block.executionId, E1);
  assert.equal(block.type === 'execution' && block.errors.length, 1);
});

test('a retry becomes a second execution block bound to the newer execution', () => {
  const retried = failedExecution(E2, '2026-09-27T09:30:01.000Z');
  const messages = [
    ...baseMessages,
    message(5, 'milestone', 'Retrying the build from the accepted specification.', K, '2026-09-27T09:30:00.000Z'),
  ];
  const items = transcriptItems(workspace([failedExecution(), { ...retried, status: 'running', diagnostics: null }], messages, 'writing'));
  const blocks = items.filter((item) => item.type === 'execution');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type === 'execution' && blocks[0].executionId, E1);
  assert.equal(blocks[1].type === 'execution' && blocks[1].executionId, E2);
  assert.equal(blocks[1].type === 'execution' && blocks[1].retry, true);
});

test('retry is offered only when the server would accept it', () => {
  assert.equal(retryTarget(workspace([failedExecution()], baseMessages))?.id, K);
  assert.equal(retryTarget(workspace([failedExecution()], baseMessages, 'done')), null);
  const newer = [...baseMessages, message(5, 'request', 'Build something else entirely', null, '2026-09-27T09:40:00.000Z')];
  assert.equal(retryTarget(workspace([failedExecution()], newer)), null);
});

test('files fall back to changed paths when a build has no stored revision', () => {
  const set = executionFiles(workspace([failedExecution()], baseMessages), failedExecution(), NO_REVISION);
  assert.equal(set.retained, false);
  assert.equal(set.source, 'trace');
  assert.equal(set.revisionId, null);
  assert.equal(set.files.length, 5);
  const tree = fileTree(set.files);
  assert.deepEqual(tree.map((node) => node.name), ['apps', 'database']);
  assert.deepEqual(tree[0].children[0].children.map((node) => node.name), ['main.py', 'requirements.txt', 'test_api.py']);
});

test('a failed build lists its stored revision with change and generated markers', () => {
  const failed = failedExecution();
  const ws = workspace([failed], baseMessages);
  ws.revisions = { [E1]: { source: 'revision', headRevisionId: R1, kind: 'failed', fileCount: 3, totalBytes: 10 } };
  const view = revisionView(E1, [
    { path: '.deplai/contracts/api.openapi.json', size: 2, change: 'unchanged', generated: true },
    { path: 'apps/api/main.py', size: 4, change: 'changed', generated: false },
    { path: 'apps/api/new.py', size: 4, change: 'new', generated: false },
  ], { baseline: { revisionId: R2, label: 'the previous build' } });
  const set = executionFiles(ws, failed, { view, load: 'ready', error: '' });
  assert.equal(set.retained, true);
  assert.equal(set.source, 'revision');
  assert.equal(set.revisionId, R1);
  assert.equal(set.baseline, 'the previous build');
  assert.deepEqual(set.files.map((file) => `${file.path}:${file.change}:${file.generated}`), [
    '.deplai/contracts/api.openapi.json:unchanged:true', 'apps/api/main.py:changed:false', 'apps/api/new.py:new:false',
  ]);
});

test('files never show another build\'s revision while the selected build loads', () => {
  const ws = workspace([failedExecution(E1), failedExecution(E2, '2026-09-27T10:00:00.000Z')], baseMessages);
  ws.revisions = { [E2]: { source: 'revision', headRevisionId: R2, kind: 'failed', fileCount: 1, totalBytes: 1 } };
  const stale = revisionView(E1, [{ path: 'old.py', size: 1, change: null, generated: false }]);
  const set = executionFiles(ws, failedExecution(E2, '2026-09-27T10:00:00.000Z'), { view: stale, load: 'loading', error: '' });
  assert.equal(set.source, 'loading');
  assert.equal(set.files.length, 0);
});

test('contracts render only from the retained contract file', () => {
  const api = JSON.stringify({ paths: { '/tasks': { get: { operationId: 'listTasks', security: [{ bearer: [] }], responses: { 200: {} } }, post: { operationId: 'createTask', requestBody: {}, responses: { 201: {} } } } } });
  const database = JSON.stringify({ engine: 'postgresql', tables: [{ name: 'tasks', columns: [{ name: 'id', type: 'bigint', primaryKey: true, generation: 'identity' }, { name: 'project_id', type: 'bigint', references: 'projects.id' }, { name: 'status', type: 'text', enumValues: ['todo', 'done'] }], checks: [], indexes: ['tasks_project_idx'] }] });
  assert.deepEqual(apiEndpoints(api)?.map((item) => `${item.method} ${item.path} ${item.auth}`), ['GET /tasks true', 'POST /tasks false']);
  const tables = databaseTables(database)!;
  assert.equal(tables.tables[0].columns[1].references, 'projects.id');
  assert.deepEqual(tables.tables[0].columns[2].enumValues, ['todo', 'done']);
  assert.equal(apiEndpoints(null), null);
  assert.equal(databaseTables('not json'), null);
});

function gateEvidence(executionId: string, extra: Partial<RuntimeGateEvidence> = {}): RuntimeGateEvidence {
  return {
    ...emptyGateEvidence(executionId, R1),
    status: 'failed',
    failure: { code: 'API_CONTRACT_DIVERGENCE', message: 'GET /projects is missing', service: 'api' },
    migration: { passed: true, summary: 'applied' },
    health: { database: true, backend: true, frontend: true },
    openApi: { passed: false, divergence: ['GET /projects missing from running API'] },
    stages: [{ stage: 'Migrations applied', at: '2026-09-27T09:21:00.000Z' }],
    logs: { router: [], postgres: [], api: ['ERROR route not found'], web: [] },
    recordedAt: '2026-09-27T09:22:00.000Z',
    ...extra,
  };
}

test('checks show only the runtime gates that ran, bound to their revision', () => {
  const groups = checkGroups(failedExecution(), null, gateEvidence(E1));
  const gate = groups.filter((group) => group.id.startsWith('gate:'));
  assert.deepEqual(gate.map((group) => group.title), ['Preview runtime', 'API contract']);
  assert.ok(gate.every((group) => group.revisionId === R1));
  assert.equal(gate[1].kind, 'failed');
  assert.match(gate[1].rows[0].summary, /GET \/projects/);
  assert.equal(groups.some((group) => group.id === 'gate:browser' || group.id === 'gate:security'), false);
});

test('gate evidence from another build is never shown', () => {
  const groups = checkGroups(failedExecution(E1), null, gateEvidence(E2));
  assert.equal(groups.some((group) => group.id.startsWith('gate:')), false);
  const log = executionLog(workspace([failedExecution(E1)], baseMessages), failedExecution(E1), null, gateEvidence(E2));
  assert.equal(log.some((entry) => entry.category === 'runtime'), false);
});

test('logs restore stored runtime output for a finished build', () => {
  const log = executionLog(workspace([failedExecution()], baseMessages), failedExecution(), null, gateEvidence(E1));
  assert.ok(log.some((entry) => entry.source === 'API' && entry.text === 'ERROR route not found' && entry.level === 'error'));
  assert.ok(log.some((entry) => entry.text.startsWith('API_CONTRACT_DIVERGENCE')));
});

test('carried tasks and repair epochs are explained on their check group', () => {
  const execution = failedExecution();
  execution.diagnostics!.agentTraces[0] = { ...execution.diagnostics!.agentTraces[0], carriedFrom: E2, sourceRevisionId: R2 };
  execution.diagnostics!.agentTraces[1] = {
    ...execution.diagnostics!.agentTraces[1],
    sourceRevisionId: R1,
    lifecycle: { repairEpochs: [{ id: 'repair-1', sourceVerificationId: 'verification-2', modelTurns: 2, filesChanged: ['apps/api/main.py'], dirty: true, closed: true }] } as ExecutionTraceRecord['lifecycle'],
  };
  const groups = checkGroups(execution, null);
  assert.equal(groups[0].carriedFrom, E2);
  assert.equal(groups[0].revisionId, R2);
  assert.match(groups[0].note ?? '', /Reused unchanged/);
  assert.equal(groups[1].revisionId, R1);
  assert.deepEqual(groups[1].epochs?.map((epoch) => epoch.filesChanged), [['apps/api/main.py']]);
});

test('a finished build shows each task by its durable trace, not a stale progress snapshot', () => {
  const execution = failedExecution();
  execution.progress!.tasks.push(
    { id: 'task-preview-runtime', title: 'Preview runtime', specialist: 'runtime-engineer', status: 'queued', activity: null, target: null, startedAt: null },
    { id: 'task-repair-1', title: 'Repair', specialist: 'debug-repair', status: 'queued', activity: null, target: null, startedAt: null },
  );
  execution.diagnostics!.agentTraces.push(trace('task-repair-1', 'debug-repair', { filesChanged: ['apps/api/main.py'] }));
  const repair = buildPlan(execution).flatMap((stage) => stage.tasks).find((task) => task.id === 'task-repair-1');
  assert.equal(repair?.kind, 'success');
  const groups = checkGroups(execution, null, gateEvidence(E1, {
    repairTriggers: [{ attempt: 1, taskId: 'task-repair-1', source: 'runtime', revisionId: R1, findings: 'FastAPI process exited: SyntaxError' }],
  }));
  assert.equal(groups.some((group) => group.id === 'task-preview-runtime'), false);
  const repairGroup = groups.find((group) => group.id === 'task-repair-1');
  assert.equal(repairGroup?.kind, 'success');
  assert.match(repairGroup?.note ?? '', /^Started by runtime findings: FastAPI process exited/);
  const running = { ...execution, status: 'running' as const };
  assert.equal(buildPlan(running).flatMap((stage) => stage.tasks).find((task) => task.id === 'task-repair-1')?.kind, 'queued');
});

test('a fix milestone marks its execution block as a fix', () => {
  const fixed = failedExecution(E2, '2026-09-27T09:30:01.000Z');
  const messages = [...baseMessages, message(5, 'milestone', `Fixing build ${E1.slice(0, 8)} from its failed revision.`, K, '2026-09-27T09:30:00.000Z')];
  const blocks = transcriptItems(workspace([failedExecution(), fixed], messages)).filter((item) => item.type === 'execution');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type === 'execution' && blocks[1].executionId, E2);
  assert.equal(blocks[1].type === 'execution' && blocks[1].fix, true);
});

test('revision identity prefers the durable head over the preview hash', () => {
  const ready = { ...failedExecution(), status: 'ready' as const, previewUrl: `http://127.0.0.1:4100/#execution=${E1}&revision=abc` };
  assert.equal(revisionOf(ready), 'abc');
  const ws = workspace([ready], baseMessages);
  ws.revisions = { [E1]: { source: 'revision', headRevisionId: R1, kind: 'ready', fileCount: 1, totalBytes: 1 } };
  assert.equal(revisionOf(ready, ws), R1);
});

test('logs are derived from server facts in time order', () => {
  const log = executionLog(workspace([failedExecution()], baseMessages), failedExecution(), null);
  assert.equal(log[0].text, 'Specifying the product, implementing it, and checking it against the request.');
  assert.ok(log.some((entry) => entry.category === 'backend' && /pytest failed \(exit 1\) · 4 passed, 8 errors/.test(entry.text)));
  assert.ok(log.some((entry) => entry.category === 'database' && entry.level === 'success'));
  const sorted = [...log].sort((a, b) => a.at.localeCompare(b.at));
  assert.deepEqual(log.map((entry) => entry.at), sorted.map((entry) => entry.at));
});

test('preview never mounts without a server-issued identity', () => {
  const execution = failedExecution();
  assert.equal(previewView(execution, null).src, null);
  const ready = { ...execution, status: 'ready' as const, previewUrl: `http://127.0.0.1:4100/#execution=${E1}&revision=${'a'.repeat(40)}` };
  const unobserved = previewView(ready, null, R1);
  assert.equal(unobserved.kind, 'stale');
  assert.equal(unobserved.src, null);
  assert.match(unobserved.detail, /No active preview for revision 1111111/);
  const runtime = { executionId: E1, status: 'healthy', revisionId: R1 } as AgentRuntimeView;
  assert.equal(previewView(ready, runtime, R1).kind, 'success');
  assert.equal(previewView({ ...ready, previewUrl: `http://127.0.0.1:4100/#execution=${E2}&revision=x` }, runtime).src, null);
  assert.equal(previewView(ready, { ...runtime, status: 'stopped' }).src, null);
});

test('a finished build never mounts a runtime serving a different revision', () => {
  const ready = { ...failedExecution(), status: 'ready' as const, previewUrl: `http://127.0.0.1:4100/#execution=${E1}&revision=x` };
  const runtime = { executionId: E1, status: 'healthy', revisionId: R2 } as AgentRuntimeView;
  const view = previewView(ready, runtime, R1);
  assert.equal(view.src, null);
  assert.equal(view.label, 'Different revision');
  assert.equal(view.revisionId, R2);
});

test('modify and debug carry the original request within the backend limit', () => {
  assert.equal(composeRequest('build', 'Build a CRM for dentists', [], 'ignored'), 'Build a CRM for dentists');
  assert.equal(composeRequest('modify', 'Move the stats card lower', [], 'Build a tracker'), 'Build a tracker\n\nChange requested: Move the stats card lower');
  const long = composeRequest('debug', 'Fix it', [{ id: 'f', kind: 'failure', label: 'x', text: 'pytest failed' }], 'x'.repeat(3000));
  assert.equal(long.length <= 2000, true);
  assert.match(long, /Fix the previous build failure\. Fix it\n\nContext:\n- pytest failed$/);
});
