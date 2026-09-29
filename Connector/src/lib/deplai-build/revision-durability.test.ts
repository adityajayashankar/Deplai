import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService, type RecordedExecution } from './conversation-service';
import { ConversationAccessError, type ExecutionDiagnostics, type ExecutionProgress, type ExecutionTraceRecord } from './conversation-types';
import { resetConversationActivity } from './conversation-activity';
import { createMemoryRevisionStore, type RevisionStore } from './revision-store';
import { RevisionNotInExecution } from './revision-view';
import { composeFixSeed } from './fix-seed';
import AdmZip from 'adm-zip';
import { readExecutionArchive, readExecutionFile, readExecutionRevision } from './revision-http';
import { emptyGateEvidence, RUNTIME_GATE_ARTIFACT } from './runtime-gate-evidence';
import { checkGroups, executionLog, failureView } from '../../features/deplai-build/agent-workspace/workspace-model';

/**
 * Stage 0 durability proof over the real service and revision-store contracts: a failed
 * build's source, checks and failure survive a process restart; retry and fix create new
 * executions with independent state; the old build stays inspectable.
 */

const USER = 'user-a';
const OTHER = 'user-b';
const K = '00000000-0000-4000-8000-0000000000a1';
const E1 = '00000000-0000-4000-8000-0000000000e1';
const E2 = '00000000-0000-4000-8000-0000000000e2';
const E3 = '00000000-0000-4000-8000-0000000000e3';
const SPEC = { id: '00000000-0000-4000-8000-0000000000c1', version: 1, interviewId: K, originalRequest: 'Build a project tracker for small teams' };

const CONTRACTS = { '.deplai/contracts/api.openapi.json': '{"openapi":"3.1.0","paths":{}}\n', '.deplai/contracts/database.json': '{"engine":"postgresql","tables":[]}\n' };
const DATABASE = { ...CONTRACTS, 'database/schema.sql': 'CREATE TABLE projects (id bigint primary key);\n' };
const FAILED = { ...DATABASE, 'apps/api/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n', 'apps/api/test_api.py': 'def test_member():\n    assert False\n' };

function trace(taskId: string, specialist: string, extra: Partial<ExecutionTraceRecord>): ExecutionTraceRecord {
  return {
    taskId, specialist, model: 'z-ai/glm-5.3-flash', runtime: 'legacy', modelCalls: 3, iterationsUsed: 3, maxIterations: 20, finishReasons: [], toolCallsUsed: 9, toolBudget: 40,
    inputTokens: 1, outputTokens: 1, totalTokens: 2, requestedOutputTokens: 1, effectiveOutputTokens: 1, capSource: 'x', skillInjections: [], filesRead: [], filesChanged: [],
    verification: 'PASS', verificationRuns: [], completionToolCalls: 1, completionRejections: 0, completionRejectionReasons: [], repeatedActionFingerprints: [], durationMs: 45_000, status: 'completed',
    ...extra,
  };
}

function progress(executionId: string, status: ExecutionProgress['status'], leaseExpiresAt: string | null): ExecutionProgress {
  return {
    executionId, conversationId: '', specId: SPEC.id, specVersion: 1, sequence: 3, status, checkpoint: 'implementing',
    startedAt: '2026-01-01T00:00:00.000Z', lastHeartbeatAt: '2026-01-01T00:00:00.000Z', lastProgressAt: '2026-01-01T00:00:00.000Z', activityAt: null,
    workerId: 'worker-1', leaseExpiresAt, activeTask: null,
    tasks: [
      { id: 'task-database', title: 'Schema', specialist: 'database-architect', status: 'completed', activity: null, target: null, startedAt: '2026-01-01T00:00:01.000Z' },
      { id: 'task-backend', title: 'API', specialist: 'backend-engineer', status: status === 'running' ? 'running' : 'failed', activity: null, target: 'apps/api', startedAt: '2026-01-01T00:00:02.000Z' },
    ],
    activity: null, activityTarget: null, attempt: null, attemptLimit: null, findingCount: null, failure: null,
    history: [{ sequence: 1, eventId: `${executionId}:1`, checkpoint: 'implementing', label: 'Building the application', at: '2026-01-01T00:00:01.000Z', taskId: 'task-database' }],
  };
}

function harness() {
  const db = createMemoryConversationDatabase();
  const store = createMemoryRevisionStore();
  let tick = 0;
  let n = 0;
  const make = () => createConversationService(db, {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 1, tick++)).toISOString(),
    id: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    readFiles: () => [],
    writeFiles: () => undefined,
    hasFiles: () => false,
    revisions: store,
    log: () => undefined,
  });
  return { db, store, make };
}

type Service = ReturnType<ReturnType<typeof harness>['make']>;

function recorded(conversationId: string, executionId: string, status: RecordedExecution['status'], diagnostics: ExecutionDiagnostics | null, lease: string | null = null): RecordedExecution {
  return {
    userId: USER, conversationId, clarificationId: K, executionId, spec: SPEC, summary: 'Project tracker', decisions: [], events: ['BuildSpecCreated'],
    status, diagnostics, progress: { ...progress(executionId, status === 'running' ? 'running' : status, lease), conversationId },
  };
}

async function failedBackendBuild(service: Service, store: RevisionStore, conversationId: string, executionId: string) {
  await service.recordExecution(recorded(conversationId, executionId, 'running', null));
  const context = { userId: USER, conversationId, executionId };
  const contracts = await store.captureFiles(CONTRACTS, { ...context, kind: 'contracts' });
  const database = await store.captureFiles(DATABASE, { ...context, kind: 'task', taskId: 'task-database' });
  const failed = await store.captureFiles(FAILED, { ...context, kind: 'failed', taskId: 'task-backend' });
  const diagnostics: ExecutionDiagnostics = {
    failure: { code: 'REPAIR_DECISION_REQUIRED', message: 'Agent task task-backend failed: REPAIR_DECISION_REQUIRED', taskId: 'task-backend', specialist: 'backend-engineer', failedAt: '2026-01-01T00:05:00.000Z' },
    agentTraces: [
      trace('task-database', 'database-architect', {
        sourceRevisionId: database.revisionId,
        filesChanged: ['database/schema.sql'],
        verificationRuns: [{ id: 'verification-1', command: ['postgres-schema', 'database/schema.sql'], state: 'passed', exitCode: 0, summary: 'CREATE TABLE', rerunCount: 1 }],
      }),
      trace('task-backend', 'backend-engineer', {
        status: 'failed', code: 'REPAIR_DECISION_REQUIRED', verification: 'FAIL', sourceRevisionId: failed.revisionId,
        filesChanged: ['apps/api/main.py', 'apps/api/test_api.py'],
        verificationRuns: [{ id: 'verification-2', command: ['python', '-m', 'pytest', 'apps/api'], state: 'failed', exitCode: 1, summary: '===== 1 failed in 0.20s =====', rerunCount: 1 }],
      }),
    ],
    verificationRuns: [], durableArtifacts: [], temporaryWorktreeDiscarded: true, diagnosticsIncomplete: false,
  };
  await service.recordExecution(recorded(conversationId, executionId, 'failed', diagnostics));
  return { contracts, database, failed };
}

async function openConversation(service: Service) {
  const conversation = await service.create(USER);
  await service.beginRequest(USER, conversation.id, SPEC.originalRequest);
  await service.saveClarification(USER, conversation.id, { id: K, understanding: 'A tracker for small teams.', questions: [] }, SPEC.originalRequest);
  await service.beginRun(USER, conversation.id, K, []);
  return conversation.id;
}

test('a failed build restores its exact source, checks and failure after a restart, and retry and fix stay independent', async () => {
  resetConversationActivity();
  const { store, make } = harness();
  const before = make();
  const conversationId = await openConversation(before);
  const captured = await failedBackendBuild(before, store, conversationId, E1);
  assert.notEqual(captured.database.revisionId, captured.failed.revisionId);

  // A late progress event for the failed build changes nothing.
  const frozen = (await before.workspace(USER, conversationId)).executions.find((item) => item.id === E1)!;
  await before.applyProgress(USER, { kind: 'heartbeat', executionId: E1, conversationId, at: '2026-01-01T00:09:00.000Z' } as never);
  assert.deepEqual((await before.workspace(USER, conversationId)).executions.find((item) => item.id === E1)!.progress, frozen.progress);

  // Simulated process restart: in-memory activity is gone, durable state is not.
  resetConversationActivity();
  const after = make();
  const restored = await after.workspace(USER, conversationId);
  assert.equal(restored.conversation.status, 'blocked');
  assert.deepEqual(restored.revisions[E1], { source: 'revision', headRevisionId: captured.failed.revisionId, kind: 'failed', fileCount: Object.keys(FAILED).length, totalBytes: captured.failed.totalBytes });

  const view = await after.executionRevision(USER, conversationId, E1);
  assert.equal(view.source, 'revision');
  assert.equal(view.selected?.revisionId, captured.failed.revisionId);
  assert.deepEqual(view.revisions.map((item) => item.kind), ['contracts', 'task', 'failed']);
  assert.deepEqual(view.files.map((file) => file.path).sort(), Object.keys(FAILED).sort());
  assert.equal(view.files.find((file) => file.path === '.deplai/contracts/database.json')?.generated, true);
  for (const [relative, contents] of Object.entries(FAILED)) {
    assert.equal((await after.executionFile(USER, conversationId, E1, captured.failed.revisionId, relative))?.contents, contents);
  }
  const earlier = await after.executionRevision(USER, conversationId, E1, captured.database.revisionId);
  assert.deepEqual(earlier.files.map((file) => file.path).sort(), Object.keys(DATABASE).sort());
  assert.equal(earlier.baseline?.revisionId, captured.contracts.revisionId);

  const execution = restored.executions.find((item) => item.id === E1)!;
  const failure = failureView(execution)!;
  assert.equal(failure.code, 'REPAIR_DECISION_REQUIRED');
  assert.equal(failure.taskId, 'task-backend');
  const groups = checkGroups(execution, null, view.runtimeGate);
  assert.equal(groups.find((group) => group.taskId === 'task-database')?.revisionId, captured.database.revisionId);
  assert.equal(groups.find((group) => group.taskId === 'task-backend')?.kind, 'failed');
  assert.equal(groups.find((group) => group.taskId === 'task-backend')?.revisionId, captured.failed.revisionId);

  // Retry: a new execution with its own state; the failed build stays selectable and intact.
  await after.beginRun(USER, conversationId, K, [], { retry: true });
  await after.recordExecution(recorded(conversationId, E2, 'running', null));
  const retried = await store.captureFiles({ ...CONTRACTS, 'database/schema.sql': 'CREATE TABLE teams (id bigint primary key);\n' }, { userId: USER, conversationId, executionId: E2, kind: 'task', taskId: 'task-database' });
  await after.applyProgress(USER, { kind: 'heartbeat', executionId: E1, conversationId, at: '2026-01-01T00:10:00.000Z' } as never);
  const during = await after.workspace(USER, conversationId);
  assert.equal(during.executions.length, 2);
  assert.equal(during.revisions[E2]?.headRevisionId, retried.revisionId);
  assert.equal(during.revisions[E1]?.headRevisionId, captured.failed.revisionId);
  assert.deepEqual(during.executions.find((item) => item.id === E1)!.progress, frozen.progress);
  assert.equal(executionLog(during, during.executions.find((item) => item.id === E2)!, null).some((entry) => entry.id.includes(E1)), false);
  assert.equal((await after.executionFile(USER, conversationId, E1, captured.failed.revisionId, 'apps/api/main.py'))?.contents, FAILED['apps/api/main.py']);
  await assert.rejects(after.executionFile(USER, conversationId, E1, retried.revisionId, 'database/schema.sql'), RevisionNotInExecution);
  await assert.rejects(after.executionRevision(USER, conversationId, E2, captured.failed.revisionId), RevisionNotInExecution);
  const retriedView = await after.executionRevision(USER, conversationId, E2);
  assert.equal(retriedView.baseline?.revisionId, captured.failed.revisionId);
  assert.equal(retriedView.files.find((file) => file.path === 'database/schema.sql')?.change, 'changed');
  assert.equal(retriedView.files.some((file) => file.path === 'apps/api/main.py'), false);
  await after.recordExecution({ ...recorded(conversationId, E2, 'failed', null), diagnostics: { failure: { code: 'BUILD_BLOCKED', message: 'Stopped.', taskId: null, specialist: null, failedAt: '2026-01-01T00:11:00.000Z' }, agentTraces: [], verificationRuns: [], durableArtifacts: [], temporaryWorktreeDiscarded: true, diagnosticsIncomplete: false } });

  // Fix: seeded from build 1's stored revision, composed only from durable records.
  const begun = await after.beginRun(USER, conversationId, K, [], { fixOf: E1 });
  assert.equal(begun.fixTarget?.id, E1);
  const seed = await composeFixSeed(store, USER, begun.fixTarget!);
  assert.equal(seed.seedRevisionId, captured.failed.revisionId);
  assert.equal(seed.failedTaskId, 'task-backend');
  assert.deepEqual(seed.carriedTasks.map((task) => [task.taskId, task.sourceRevisionId]), [['task-database', captured.database.revisionId]]);
  assert.match(seed.failure, /Failing verifier: python -m pytest apps\/api exited 1/);

  await after.recordExecution(recorded(conversationId, E3, 'running', null));
  await store.recordLineage(E3, { parentExecutionId: E1, seedRevisionId: seed.seedRevisionId });
  const worktree = await mkdtemp(path.join(tmpdir(), 'revision-fix-'));
  try {
    await store.materialize(USER, seed.projectId, seed.seedRevisionId, worktree);
    const seeded = await store.capture(worktree, { userId: USER, conversationId, executionId: E3, kind: 'contracts' });
    assert.equal(seeded.revisionId, captured.failed.revisionId);
    await writeFile(path.join(worktree, 'apps', 'api', 'test_api.py'), 'def test_member():\n    assert True\n', 'utf8');
    const repaired = await store.capture(worktree, { userId: USER, conversationId, executionId: E3, kind: 'task', taskId: 'task-backend' });
    assert.notEqual(repaired.revisionId, captured.failed.revisionId);
    const fixView = await after.executionRevision(USER, conversationId, E3);
    assert.deepEqual(fixView.lineage, { parentExecutionId: E1, seedRevisionId: captured.failed.revisionId });
    assert.equal(fixView.baseline?.label, 'the failed revision this fix started from');
    assert.deepEqual(fixView.files.filter((file) => file.change !== 'unchanged').map((file) => `${file.path}:${file.change}`), ['apps/api/test_api.py:changed']);
    const original = await after.executionRevision(USER, conversationId, E1);
    assert.equal(original.selected?.revisionId, captured.failed.revisionId);
    assert.equal((await after.executionFile(USER, conversationId, E1, captured.failed.revisionId, 'apps/api/test_api.py'))?.contents, FAILED['apps/api/test_api.py']);
  } finally {
    await rm(worktree, { recursive: true, force: true });
  }
});

test('a build interrupted by a restart pauses and keeps the source it had captured', async () => {
  resetConversationActivity();
  const { store, make } = harness();
  const before = make();
  const conversationId = await openConversation(before);
  await before.recordExecution(recorded(conversationId, E1, 'running', null, '2026-01-01T00:00:30.000Z'));
  const partial = await store.captureFiles(DATABASE, { userId: USER, conversationId, executionId: E1, kind: 'task', taskId: 'task-database' });
  resetConversationActivity();
  const after = make();
  const restored = await after.workspace(USER, conversationId);
  assert.equal(restored.conversation.status, 'paused');
  assert.equal(restored.executions[0]?.status, 'paused');
  assert.equal(restored.revisions[E1]?.headRevisionId, partial.revisionId);
  assert.equal((await after.executionFile(USER, conversationId, E1, partial.revisionId, 'database/schema.sql'))?.contents, DATABASE['database/schema.sql']);
});

test('stored runtime-gate evidence restores checks and logs for its own build only', async () => {
  resetConversationActivity();
  const { store, make } = harness();
  const service = make();
  const conversationId = await openConversation(service);
  const { failed } = await failedBackendBuild(service, store, conversationId, E1);
  const evidence = { ...emptyGateEvidence(E1, failed.revisionId), failure: { code: 'API_CONTRACT_DIVERGENCE', message: 'GET /projects missing', service: 'api' }, openApi: { passed: false, divergence: ['GET /projects'] }, logs: { router: [], postgres: [], api: ['ERROR not found'], web: [] }, recordedAt: '2026-01-01T00:06:00.000Z' };
  await store.attachArtifacts({ userId: USER, conversationId, executionId: E1 }, { [RUNTIME_GATE_ARTIFACT]: JSON.stringify(evidence) }, failed.revisionId);
  resetConversationActivity();
  const view = await make().executionRevision(USER, conversationId, E1);
  assert.equal(view.runtimeGate?.revisionId, failed.revisionId);
  const workspace = await make().workspace(USER, conversationId);
  const execution = workspace.executions[0]!;
  assert.deepEqual(checkGroups(execution, null, view.runtimeGate).filter((group) => group.id.startsWith('gate:')).map((group) => group.title), ['Preview runtime', 'API contract']);
  assert.ok(executionLog(workspace, execution, null, view.runtimeGate).some((entry) => entry.text === 'ERROR not found'));
});

test('revision reads are bound to the owning user and conversation', async () => {
  resetConversationActivity();
  const { store, make } = harness();
  const service = make();
  const conversationId = await openConversation(service);
  const { failed } = await failedBackendBuild(service, store, conversationId, E1);
  const other = await service.create(USER);
  await assert.rejects(service.executionRevision(USER, other.id, E1), /not found/i);
  await assert.rejects(service.executionFile(USER, other.id, E1, failed.revisionId, 'apps/api/main.py'), /not found/i);
  await assert.rejects(service.executionRevision(OTHER, conversationId, E1), ConversationAccessError);
  await assert.rejects(service.executionFile(OTHER, conversationId, E1, failed.revisionId, 'apps/api/main.py'), ConversationAccessError);
  assert.equal(await store.readFile(OTHER, failed.projectId, failed.revisionId, 'apps/api/main.py'), null);
  await assert.rejects(service.executionRevision(USER, conversationId, 'not-a-uuid'), /not found/i);
});

test('source routes require a session, validate input and never read across owners', async () => {
  resetConversationActivity();
  const { store, make } = harness();
  const service = make();
  const conversationId = await openConversation(service);
  const { failed, database } = await failedBackendBuild(service, store, conversationId, E1);
  const other = await service.create(USER);

  assert.equal((await readExecutionRevision(service, null, conversationId, E1, null)).status, 401);
  assert.equal((await readExecutionFile(service, null, conversationId, E1, failed.revisionId, 'apps/api/main.py')).status, 401);

  const ok = await readExecutionRevision(service, USER, conversationId.toUpperCase(), E1, null);
  assert.equal(ok.status, 200);
  assert.equal((ok.body.revision as { selected: { revisionId: string } }).selected.revisionId, failed.revisionId);
  const file = await readExecutionFile(service, USER, conversationId, E1, failed.revisionId, 'apps/api/main.py');
  assert.equal(file.status, 200);
  assert.equal((file.body.file as { contents: string }).contents, FAILED['apps/api/main.py']);
  assert.equal((await readExecutionFile(service, USER, conversationId, E1, database.revisionId, 'apps/api/main.py')).status, 404);

  assert.equal((await readExecutionRevision(service, OTHER, conversationId, E1, null)).status, 403);
  assert.equal((await readExecutionFile(service, OTHER, conversationId, E1, failed.revisionId, 'apps/api/main.py')).status, 403);
  assert.equal((await readExecutionRevision(service, USER, other.id, E1, null)).status, 404);
  assert.equal((await readExecutionFile(service, USER, other.id, E1, failed.revisionId, 'apps/api/main.py')).status, 404);

  assert.equal((await readExecutionRevision(service, USER, conversationId, E1, 'HEAD')).status, 404);
  assert.equal((await readExecutionRevision(service, USER, conversationId, E1, '0'.repeat(64))).status, 404);
  assert.equal((await readExecutionRevision(service, USER, conversationId, 'not-an-id', null)).status, 404);
  for (const unsafe of ['../secrets', 'apps/../../etc/passwd', '/etc/passwd', 'C:\\Windows\\win.ini', 'apps/./main.py', 'a'.repeat(513), '']) {
    assert.equal((await readExecutionFile(service, USER, conversationId, E1, failed.revisionId, unsafe)).status, 404, unsafe);
  }
  assert.equal((await readExecutionFile(service, USER, conversationId, E1, 'latest', 'apps/api/main.py')).status, 404);

  const base = await readExecutionFile(service, USER, conversationId, E1, failed.revisionId, 'database/schema.sql', true);
  assert.equal(base.status, 404, 'the first build head has no baseline');
  const parent = await readExecutionFile(service, USER, conversationId, E1, database.revisionId, '.deplai/contracts/api.openapi.json', true);
  assert.equal(parent.status, 200);
  assert.equal((parent.body.file as { contents: string; baseline: string }).contents, CONTRACTS['.deplai/contracts/api.openapi.json']);
  assert.equal((parent.body.file as { baseline: string }).baseline, 'the previous revision of this build');
  assert.equal((await readExecutionFile(service, USER, conversationId, E1, database.revisionId, 'database/schema.sql', true)).status, 404, 'new file has no baseline');
  assert.equal((await readExecutionFile(service, OTHER, conversationId, E1, database.revisionId, '.deplai/contracts/api.openapi.json', true)).status, 403);
  assert.equal((await readExecutionFile(service, USER, conversationId, E1, 'legacy', 'apps/api/main.py', true)).status, 404);
});

test('download code zips the stored revision byte-for-byte for its owner only', async () => {
  resetConversationActivity();
  const { store, make } = harness();
  const service = make();
  const conversationId = await openConversation(service);
  const { failed, database } = await failedBackendBuild(service, store, conversationId, E1);
  const logo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
  const withLogo = await store.captureFiles({ ...FAILED, '.env': 'AUTH_SECRET=not-for-download\n', '.env.example': 'AUTH_SECRET=\n' }, { userId: USER, conversationId, executionId: E1, kind: 'task', taskId: 'task-assets' }, { 'public/logo.png': logo });

  const head = await readExecutionArchive(service, USER, conversationId, E1, null);
  assert.ok('zip' in head);
  assert.equal(head.filename, `deplai-${E1.slice(0, 8)}-${withLogo.revisionId.slice(0, 12)}.zip`);
  const entries = new AdmZip(head.zip).getEntries().filter((entry) => !entry.isDirectory);
  const folder = head.filename.replace(/\.zip$/, '');
  const byPath = Object.fromEntries(entries.map((entry) => [entry.entryName.slice(folder.length + 1), entry.getData()]));
  assert.deepEqual(Object.keys(byPath).sort(), [...Object.keys(FAILED), '.env.example', 'public/logo.png'].sort(), 'a real .env is never downloaded');
  assert.ok(byPath['public/logo.png'].equals(logo), 'binary files keep their exact bytes');
  assert.equal(byPath['apps/api/main.py'].toString('utf8'), FAILED['apps/api/main.py']);
  assert.ok(entries.every((entry) => entry.entryName.startsWith(`${folder}/`) && !entry.entryName.includes('..')));

  const again = await readExecutionArchive(service, USER, conversationId, E1, withLogo.revisionId);
  assert.ok('zip' in again && again.zip.equals(head.zip), 'a revision downloads as identical bytes every time');

  const older = await readExecutionArchive(service, USER, conversationId, E1, database.revisionId);
  assert.ok('zip' in older);
  assert.equal(new AdmZip(older.zip).getEntries().some((entry) => entry.entryName.endsWith('apps/api/main.py')), false);

  assert.equal((await readExecutionArchive(service, null, conversationId, E1, null)).status, 401);
  assert.equal((await readExecutionArchive(service, OTHER, conversationId, E1, null)).status, 403);
  const other = await service.create(USER);
  assert.equal((await readExecutionArchive(service, USER, other.id, E1, null)).status, 404);
  assert.equal((await readExecutionArchive(service, USER, conversationId, E1, 'HEAD')).status, 404);
  assert.equal((await readExecutionArchive(service, USER, conversationId, E1, '0'.repeat(64))).status, 404);
  assert.equal((await readExecutionArchive(service, USER, conversationId, 'not-an-id', null)).status, 404);
  assert.ok(failed.revisionId !== withLogo.revisionId);
});
