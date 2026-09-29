import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService } from './conversation-service';
import type { ConversationWorkspace, ExecutionProgress, ExecutionRecord } from './conversation-types';
import { abandonStaleProgress, classifyLiveness, closeProgress, deriveExecutionPresentation, EXECUTION_LIVENESS, mergeAuthoritativeWorkspace, noticeFromRuntime, projectRelativePath, reduceProgress, seedExecutionProgress, signalFromNotice } from './execution-progress';
import { createProgressSession } from './execution-reporter';
import { leaseOwned, releaseLease } from './execution-lease';

const at = '2026-09-26T12:00:00.000Z';
const baseMs = Date.parse(at);

function iso(offsetMs: number) {
  return new Date(baseMs + offsetMs).toISOString();
}

function progress(overrides: Partial<ExecutionProgress> = {}): ExecutionProgress {
  return {
    ...seedExecutionProgress({
      executionId: '00000000-0000-4000-8000-000000000101',
      conversationId: '00000000-0000-4000-8000-000000000001',
      specId: '00000000-0000-4000-8000-000000000201',
      specVersion: 1,
      at,
      workerId: 'worker-a',
    }),
    ...overrides,
  };
}

function execution(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  const current = progress();
  return {
    id: current.executionId,
    conversationId: current.conversationId,
    specId: current.specId,
    specVersion: 1,
    clarificationId: '00000000-0000-4000-8000-000000000301',
    userId: 'user-a',
    previewId: null,
    previewUrl: null,
    codebaseId: current.executionId,
    status: 'running',
    note: '',
    summary: 'Plan',
    quality: null,
    events: [],
    decisions: [],
    diagnostics: null,
    progress: current,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function workspace(overrides: Partial<ConversationWorkspace> = {}): ConversationWorkspace {
  return {
    conversation: {
      id: '00000000-0000-4000-8000-000000000001',
      userId: 'user-a',
      title: 'Hosting site',
      status: 'writing',
      createdAt: at,
      updatedAt: at,
    },
    messages: [],
    clarifications: [],
    specs: [],
    executions: [],
    revisions: {},
    ...overrides,
  };
}

test('normal build checkpoints follow server progress and do not go stale', () => {
  let current = progress();
  const steps: Array<{ checkpoint: ExecutionProgress['checkpoint']; title: string; id: string }> = [
    { checkpoint: 'planning', title: 'Planning', id: 'plan' },
    { checkpoint: 'implementing', title: 'Database', id: 'task-database' },
    { checkpoint: 'implementing', title: 'API', id: 'task-backend' },
    { checkpoint: 'implementing', title: 'Frontend', id: 'task-frontend' },
    { checkpoint: 'visual_review', title: 'Review', id: 'review' },
  ];
  const headlines: string[] = [];
  for (const [index, step] of steps.entries()) {
    const signal = signalFromNotice(current, {
      checkpoint: step.checkpoint,
      activity: step.checkpoint === 'visual_review' ? 'reviewing' : 'editing_file',
      target: step.id === 'task-database' ? 'database/schema.sql' : null,
      taskId: step.id.startsWith('task-') ? step.id : null,
      taskTitle: step.title,
      specialist: step.id === 'task-database' ? 'database-architect' : step.id === 'task-frontend' ? 'frontend-engineer' : 'backend-engineer',
      taskStatus: 'running',
      tasks: step.id.startsWith('task-') ? [
        { id: 'task-database', title: 'Database', specialist: 'database-architect', status: step.id === 'task-database' ? 'running' : 'completed' },
        { id: 'task-backend', title: 'API', specialist: 'backend-engineer', status: step.id === 'task-backend' ? 'running' : step.id === 'task-database' ? 'queued' : 'completed' },
        { id: 'task-frontend', title: 'Frontend', specialist: 'frontend-engineer', status: step.id === 'task-frontend' ? 'running' : 'queued' },
      ] : null,
    }, iso(index * 1000), 'worker-a');
    const reduced = reduceProgress(current, signal);
    assert.equal(reduced.changed, true);
    current = reduced.progress!;
    const view = deriveExecutionPresentation(workspace({ executions: [execution({ progress: current, updatedAt: iso(index * 1000) })] }), baseMs + index * 1000);
    headlines.push(view.headline);
    assert.notEqual(view.tone, 'stale');
    assert.equal(view.spinner, true);
  }
  assert.match(headlines[1], /Database/);
  assert.match(headlines[2], /API/);
  assert.match(headlines[3], /Frontend/);
  assert.match(headlines[4], /visual quality/);
  const ready = closeProgress(current, { executionId: current.executionId, conversationId: current.conversationId, specId: current.specId, specVersion: 1, status: 'ready', at: iso(6000) });
  const done = deriveExecutionPresentation(workspace({
    conversation: { ...workspace().conversation, status: 'done' },
    executions: [execution({ status: 'ready', progress: ready })],
  }), baseMs + 6000);
  assert.equal(done.headline, 'Ready to review');
  assert.equal(done.spinner, false);
  assert.equal(done.timeline.some((item) => item.id === 'building' && item.state === 'done'), true);
});

test('a long model request stays alive while heartbeats continue', () => {
  const current = progress({
    checkpoint: 'implementing',
    activity: 'requesting_model',
    activityAt: iso(0),
    lastProgressAt: iso(0),
    lastHeartbeatAt: iso(40_000),
    activeTask: { id: 'task-database', title: 'Database', specialist: 'database-architect', status: 'running', activity: 'requesting_model', target: null, startedAt: at },
  });
  const now = baseMs + 45_000;
  assert.equal(classifyLiveness(current, now), 'alive');
  const view = deriveExecutionPresentation(workspace({ executions: [execution({ progress: current })] }), now);
  assert.equal(view.tone, 'progress');
  assert.match(view.headline, /still working/);
  assert.match(view.detail || '', /Model request in progress/);
  assert.equal(view.heartbeatLabel, 'Worker connected');
  assert.notEqual(view.tone, 'stale');
});

test('a dead heartbeat is stale and is not treated as failure', () => {
  const current = progress({
    checkpoint: 'implementing',
    activity: 'editing_file',
    activityTarget: 'database/schema.sql',
    lastHeartbeatAt: iso(0),
    lastProgressAt: iso(0),
    leaseExpiresAt: iso(EXECUTION_LIVENESS.leaseMs),
    activeTask: { id: 'task-database', title: 'Database', specialist: 'database-architect', status: 'running', activity: 'editing_file', target: 'database/schema.sql', startedAt: at },
  });
  const now = baseMs + 80_000;
  assert.equal(classifyLiveness(current, now), 'stale');
  const view = deriveExecutionPresentation(workspace({ executions: [execution({ progress: current })] }), now);
  assert.equal(view.tone, 'stale');
  assert.equal(view.headline, 'Build status may be stale');
  assert.match(view.detail || '', /Checking the execution/);
  assert.equal(view.spinner, false);
  assert.notEqual(view.tone, 'failed');
  assert.equal(abandonStaleProgress(current, iso(80_000), true), null);
  const recovered = abandonStaleProgress({ ...current, leaseExpiresAt: iso(10_000) }, iso(80_000), false);
  assert.equal(recovered?.status, 'paused');
  assert.equal(recovered?.failure?.code, 'RECOVERY_REQUIRED');
  assert.equal(recovered?.checkpoint, 'paused');
});

test('a later snapshot replaces a missed task event', () => {
  const backend = progress({ sequence: 4, checkpoint: 'implementing', activeTask: { id: 'task-backend', title: 'API', specialist: 'backend-engineer', status: 'running', activity: 'editing_file', target: null, startedAt: at } });
  const frontend = progress({ sequence: 8, checkpoint: 'implementing', activeTask: { id: 'task-frontend', title: 'Frontend', specialist: 'frontend-engineer', status: 'running', activity: 'editing_file', target: null, startedAt: at } });
  const local = workspace({ executions: [execution({ progress: backend })] });
  const server = workspace({ executions: [execution({ progress: frontend })] });
  const merged = mergeAuthoritativeWorkspace(server, local);
  assert.equal(merged.executions[0]?.progress?.sequence, 8);
  assert.equal(merged.executions[0]?.progress?.activeTask?.id, 'task-frontend');
  const view = deriveExecutionPresentation(merged, baseMs + 1000);
  assert.match(view.headline, /Frontend/);
});

test('a late event cannot regress the checkpoint', () => {
  const current = progress({ sequence: 5, checkpoint: 'repairing', activity: 'repairing' });
  const late = signalFromNotice(progress({ sequence: 3, checkpoint: 'verifying' }), { checkpoint: 'verifying', activity: 'verification_running' }, iso(1000), 'worker-a');
  assert.equal(late.kind, 'progress');
  if (late.kind !== 'progress') return;
  const reduced = reduceProgress(current, { ...late, sequence: 4 });
  assert.equal(reduced.changed, false);
  assert.equal(reduced.progress?.checkpoint, 'repairing');
});

test('blocked overrides a running checkpoint', () => {
  const view = deriveExecutionPresentation(workspace({
    conversation: { ...workspace().conversation, status: 'blocked' },
    executions: [execution({
      status: 'blocked',
      progress: progress({ checkpoint: 'implementing', activity: 'requesting_model', status: 'running' }),
    })],
  }), baseMs);
  assert.equal(view.tone, 'blocked');
  assert.equal(view.headline, 'Blocked');
  assert.equal(view.spinner, false);
  assert.equal(view.checkpoint === 'waiting_for_user', false);
  assert.doesNotMatch(view.composerPlaceholder, /Describe the product/);
  assert.doesNotMatch(view.headline, /working/i);
});

test('zero questions do not show waiting and a build checkpoint does', () => {
  const idle = deriveExecutionPresentation(workspace({
    conversation: { ...workspace().conversation, status: 'asking' },
    clarifications: [{
      id: 'q', conversationId: '00000000-0000-4000-8000-000000000001', userId: 'user-a', requestText: 'Build a hosting site',
      understanding: 'Understood', questions: [], choices: {}, custom: {}, status: 'open', createdAt: at, updatedAt: at,
    }],
  }), baseMs);
  assert.notEqual(idle.tone, 'waiting');
  assert.doesNotMatch(idle.headline, /Waiting/);
  const building = deriveExecutionPresentation(workspace({
    executions: [execution({ progress: progress({ checkpoint: 'planning', activity: 'preparing' }) })],
  }), baseMs);
  assert.equal(building.tone, 'progress');
  assert.match(building.headline, /Planning/);
  assert.notEqual(building.tone, 'waiting');
});

test('unanswered questions wait and do not show implementation', () => {
  const view = deriveExecutionPresentation(workspace({
    conversation: { ...workspace().conversation, status: 'asking' },
    clarifications: [{
      id: 'q', conversationId: '00000000-0000-4000-8000-000000000001', userId: 'user-a', requestText: 'Build something',
      understanding: 'The request is vague', questions: [{ id: 'audience', field: 'audience', prompt: 'Who is it for?', recommendationId: 'teams', options: [] }],
      choices: {}, custom: {}, status: 'open', createdAt: at, updatedAt: at,
    }],
  }), baseMs);
  assert.equal(view.tone, 'waiting');
  assert.equal(view.headline, 'Waiting for your answers');
  assert.equal(view.timeline.some((item) => item.id === 'building'), false);
  assert.equal(view.spinner, false);
});

test('failed execution diagnostics survive in the presentation', () => {
  const failed = closeProgress(progress({
    checkpoint: 'implementing',
    activity: 'reading_file',
    activityTarget: 'database/schema.sql',
    activeTask: { id: 'task-database', title: 'Database', specialist: 'database-architect', status: 'running', activity: 'reading_file', target: 'database/schema.sql', startedAt: at },
  }), {
    executionId: '00000000-0000-4000-8000-000000000101',
    conversationId: '00000000-0000-4000-8000-000000000001',
    specId: '00000000-0000-4000-8000-000000000201',
    specVersion: 1,
    status: 'failed',
    at: iso(5000),
    failure: { code: 'AGENT_NON_PROGRESS', message: 'Repeated the same action', taskId: 'task-database', specialist: 'database-architect', lastActivity: 'database/schema.sql' },
  });
  const view = deriveExecutionPresentation(workspace({
    conversation: { ...workspace().conversation, status: 'blocked' },
    executions: [execution({
      status: 'failed',
      progress: failed,
      diagnostics: {
        failure: { code: 'AGENT_NON_PROGRESS', message: 'Repeated the same action', taskId: 'task-database', specialist: 'database-architect', failedAt: iso(5000) },
        agentTraces: [{
          taskId: 'task-database', specialist: 'database-architect', model: 'glm', runtime: 'legacy', modelCalls: 4,
          iterationsUsed: 4, maxIterations: 8, finishReasons: [], toolCallsUsed: 2, toolBudget: 10, inputTokens: 1, outputTokens: 1, totalTokens: 2,
          requestedOutputTokens: 1, effectiveOutputTokens: 1, capSource: 'internal', skillInjections: [], filesRead: ['database/schema.sql'], filesChanged: [],
          verification: 'NOT_RUN', verificationRuns: [], completionToolCalls: 0, completionRejections: 0, completionRejectionReasons: [], repeatedActionFingerprints: [],
          durationMs: 1, status: 'failed', code: 'AGENT_NON_PROGRESS',
        }],
        verificationRuns: [], durableArtifacts: [], temporaryWorktreeDiscarded: true, diagnosticsIncomplete: false,
      },
    })],
  }), baseMs + 5000);
  assert.equal(view.tone, 'failed');
  assert.equal(view.headline, 'Build stopped');
  assert.match(view.detail || '', /AGENT_NON_PROGRESS/);
  assert.equal(view.failure?.lastActivity, 'database/schema.sql');
  assert.equal(view.failure?.modelTurns, 4);
  assert.equal(view.spinner, false);
});

test('heartbeat does not count as progress and foreign executions cannot overwrite state', () => {
  const current = progress({ lastProgressAt: at, lastHeartbeatAt: at });
  const beat = reduceProgress(current, {
    kind: 'heartbeat', at: iso(12_000), executionId: current.executionId, conversationId: current.conversationId, workerId: 'worker-a', leaseMs: EXECUTION_LIVENESS.leaseMs,
  });
  assert.equal(beat.progress?.lastProgressAt, at);
  assert.equal(beat.progress?.lastHeartbeatAt, iso(12_000));
  assert.equal(beat.progress?.sequence, current.sequence);
  const foreign = reduceProgress(current, {
    kind: 'progress', sequence: 9, at: iso(1000), executionId: '00000000-0000-4000-8000-000000000999', conversationId: current.conversationId,
    specId: current.specId, specVersion: 1, workerId: 'worker-b', checkpoint: 'ready', status: 'ready', activity: null, target: null,
    taskId: null, specialist: null, taskTitle: null, taskStatus: null, tasks: null, attempt: null, attemptLimit: null, findingCount: null, failure: null,
  });
  assert.equal(foreign.changed, false);
  assert.equal(foreign.progress?.executionId, current.executionId);
  assert.equal(projectRelativePath('C:\\secret\\.env'), null);
  assert.equal(projectRelativePath('database/schema.sql'), 'database/schema.sql');
});

test('refresh restores the persisted checkpoint and a dead lease pauses the execution', async () => {
  let tick = 0;
  const service = createConversationService(createMemoryConversationDatabase(), {
    now: () => new Date(baseMs + tick++ * 1000).toISOString(),
    id: (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(),
  });
  const conversation = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000aa';
  await service.beginRequest('user-a', conversation.id, 'Build a hosting website for developers');
  await service.saveClarification('user-a', conversation.id, {
    id: interviewId,
    understanding: 'A hosting website',
    questions: [],
  }, 'Build a hosting website for developers');
  await service.beginRun('user-a', conversation.id, interviewId, []);
  const executionId = '00000000-0000-4000-8000-0000000000bb';
  const specId = '00000000-0000-4000-8000-0000000000cc';
  const seeded = seedExecutionProgress({ executionId, conversationId: conversation.id, specId, specVersion: 1, at: iso(0), workerId: 'worker-a' });
  await service.recordExecution({
    userId: 'user-a', conversationId: conversation.id, clarificationId: interviewId, executionId,
    spec: { id: specId, version: 1, interviewId, originalRequest: 'Build a hosting website for developers' },
    summary: 'Hosting site', decisions: [], events: ['BuildSpecCreated'], status: 'running', diagnostics: null, progress: seeded,
  });
  const signal = signalFromNotice(seeded, {
    checkpoint: 'implementing', activity: 'editing_file', target: 'database/schema.sql', taskId: 'task-database', taskTitle: 'Database', specialist: 'database-architect', taskStatus: 'running',
    tasks: [
      { id: 'task-database', title: 'Database', specialist: 'database-architect', status: 'running' },
      { id: 'task-backend', title: 'API', specialist: 'backend-engineer', status: 'queued' },
    ],
  }, iso(2000), 'worker-a');
  await service.applyProgress('user-a', signal);
  const loaded = await service.workspace('user-a', conversation.id);
  assert.equal(loaded.executions[0]?.progress?.checkpoint, 'implementing');
  assert.equal(loaded.executions[0]?.progress?.activeTask?.id, 'task-database');
  assert.equal(loaded.executions[0]?.progress?.activityTarget, 'database/schema.sql');
  const view = deriveExecutionPresentation(loaded, Date.parse(loaded.executions[0]!.progress!.lastHeartbeatAt) + 1000);
  assert.match(view.headline, /Database/);
  assert.equal(loaded.conversation.status, 'writing');
  const expired = { ...loaded.executions[0]!.progress!, leaseExpiresAt: iso(-120_000), lastHeartbeatAt: iso(-120_000) };
  await service.recordExecution({
    userId: 'user-a', conversationId: conversation.id, clarificationId: interviewId, executionId,
    spec: { id: specId, version: 1, interviewId, originalRequest: 'Build a hosting website for developers' },
    summary: 'Hosting site', decisions: [], events: ['BuildSpecCreated'], status: 'running', diagnostics: null,
    progress: expired,
  });
  assert.equal(leaseOwned(executionId, baseMs + 10_000), false);
  const recovered = await service.workspace('user-a', conversation.id);
  assert.equal(recovered.conversation.status, 'paused');
  assert.equal(recovered.executions[0]?.status, 'paused');
  assert.equal(recovered.executions[0]?.progress?.failure?.code, 'RECOVERY_REQUIRED');
  const paused = deriveExecutionPresentation(recovered, baseMs + 20_000);
  assert.equal(paused.tone, 'paused');
  assert.equal(paused.spinner, false);
});

test('progress events stay ordered inside one execution session', async () => {
  const seen: number[] = [];
  const session = createProgressSession({
    executionId: '00000000-0000-4000-8000-000000000101',
    conversationId: '00000000-0000-4000-8000-000000000001',
    specId: '00000000-0000-4000-8000-000000000201',
    specVersion: 1,
    heartbeatMs: 60_000,
    now: () => at,
    apply: async (signal) => { if (signal.kind === 'progress') seen.push(signal.sequence); },
  });
  try {
    await session.emit({ checkpoint: 'architecting', activity: 'preparing' });
    await session.emit({ checkpoint: 'implementing', activity: 'requesting_model', taskId: 'task-database', taskTitle: 'Database', specialist: 'database-architect', taskStatus: 'running' });
    assert.deepEqual(seen, [2, 3]);
  } finally {
    session.stop();
    releaseLease('00000000-0000-4000-8000-000000000101');
  }
});

test('execution progress is stored on the agent execution table', () => {
  const sql = readFileSync(path.resolve(process.cwd(), 'migrations/20260926_agent_conversations.sql'), 'utf8');
  assert.match(sql, /progress_json JSON NULL/);
  const script = readFileSync(path.resolve(process.cwd(), 'scripts/apply-build-migration.ts'), 'utf8');
  assert.match(script, /progress_json/);
});

test('a completed database task stays completed when the backend task fails', () => {
  const tasks = [
    { id: 'task-database', title: 'Create the database schema', specialist: 'database-architect', status: 'completed' as const },
    { id: 'task-backend', title: 'Implement the FastAPI service', specialist: 'backend-engineer', status: 'running' as const },
  ];
  let current = progress({
    checkpoint: 'implementing',
    tasks: tasks.map(task => ({ ...task, activity: null, target: null, startedAt: at })),
    activeTask: { id: 'task-backend', title: 'Implement the FastAPI service', specialist: 'backend-engineer', status: 'running', activity: 'editing_file', target: 'apps/api/main.py', startedAt: at },
  });
  const downgraded = reduceProgress(current, signalFromNotice(current, {
    checkpoint: 'implementing',
    activity: 'editing_file',
    target: 'apps/api/main.py',
    taskId: 'task-backend',
    taskTitle: 'Implement the FastAPI service',
    specialist: 'backend-engineer',
    taskStatus: 'running',
    tasks: [
      { id: 'task-database', title: 'Create the database schema', specialist: 'database-architect', status: 'queued' },
      { id: 'task-backend', title: 'Implement the FastAPI service', specialist: 'backend-engineer', status: 'running' },
    ],
  }, iso(1000), 'worker-a'));
  current = downgraded.progress!;
  assert.equal(current.tasks.find(task => task.id === 'task-database')?.status, 'completed');
  const failed = closeProgress(current, {
    executionId: current.executionId,
    conversationId: current.conversationId,
    specId: current.specId,
    specVersion: 1,
    status: 'failed',
    at: iso(2000),
    failure: { code: 'ITERATION_LIMIT', message: 'Agent task task-backend failed: ITERATION_LIMIT', taskId: 'task-backend', specialist: 'backend-engineer', lastActivity: null },
  });
  assert.equal(failed.tasks.find(task => task.id === 'task-database')?.status, 'completed');
  assert.equal(failed.tasks.find(task => task.id === 'task-backend')?.status, 'failed');
  const repairing = reduceProgress(current, signalFromNotice(current, noticeFromRuntime(
    { id: 'task-backend', title: 'Implement the FastAPI service', specialist: 'backend-engineer' },
    { kind: 'phase', phase: 'repairing' },
  ), iso(1500), 'worker-a'));
  assert.equal(repairing.progress?.tasks.find(task => task.id === 'task-database')?.status, 'completed');
  assert.equal(repairing.progress?.tasks.find(task => task.id === 'task-backend')?.status, 'repairing');
});
