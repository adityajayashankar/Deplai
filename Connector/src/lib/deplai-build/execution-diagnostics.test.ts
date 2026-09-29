import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clarify } from './assumption-policy';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { BuildBlocked, runBuildPipeline } from './build-pipeline';
import { specHistory } from './build-spec';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService } from './conversation-service';
import { activeSpec } from './conversation-view';
import type { BuildScope } from './contracts';
import { bindExecutionRecorder, terminalCheckpoint, type ExecutionCheckpoint } from './execution-diagnostics';
import { acceptInterview, type InterviewAnswer } from './product-interview';
import { recordedPixelCapture, type VersionedCaptureRequest } from './preview-browser';
import { AgentTaskFailure, executeBuildTask, type TaskAgentTrace } from './task-executor';
import type { BuildTask } from './task-graph';
import { codebaseRoot, readUserCodebase } from './user-codebase';

const guidelines = {
  project_name: 'Deplai VPS Hosting', app_type: 'hosting', design_archetype: 'Clean corporate', theme: 'Paper',
  color_palette: {}, typography: {}, layout_and_navigation: {}, scenes: [{ id: 'plans', title: 'Plans' }],
  instructions_to_main_agent: ['Use the Deplai brand.'],
};
const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };

function serviceFor() {
  const service = createConversationService(createMemoryConversationDatabase(), {
    now: () => new Date().toISOString(),
    id: () => randomUUID(),
  });
  return service;
}

function interview(userId: string, request: string) {
  return acceptInterview(userId, request, JSON.stringify(clarify(request)));
}

function answers(questions: Array<{ id: string; field: string; recommendationId: string }>, brand: 'placeholder' | 'provide' = 'placeholder'): InterviewAnswer[] {
  return questions.map((question) => ({ questionId: question.id, choice: question.field === 'brand' ? brand : question.field === 'content' ? 'placeholder' : question.recommendationId }));
}

async function writingConversation(service: ReturnType<typeof serviceFor>, userId: string, request: string, interviewId: string, understanding: string) {
  const conversation = await service.create(userId);
  await service.beginRequest(userId, conversation.id, request);
  await service.saveClarification(userId, conversation.id, { id: interviewId, understanding, questions: [] }, request);
  await service.beginRun(userId, conversation.id, interviewId, []);
  return conversation;
}

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], usage: { inputTokens: 12, outputTokens: 8, cachedTokens: 0 }, ...partial };
}

function task(partial: Partial<BuildTask> & Pick<BuildTask, 'id' | 'specialist' | 'objective' | 'required_skills' | 'write_paths' | 'expected_artifacts'>): BuildTask {
  return {
    title: partial.objective,
    dependencies: [],
    input_artifacts: [],
    read_paths: partial.write_paths,
    required_tools: ['read', 'edit'],
    acceptance_criteria: ['accept-task'],
    verification_commands: [['node', '--test']],
    rollback_boundary: partial.write_paths[0],
    parallel: false,
    checkpoint_required: true,
    runtime_changes: [],
    ...partial,
  };
}

test('a blocked task-database execution survives worktree cleanup and reopens', async () => {
  const userId = 'user-fail-db';
  const request = 'Build a website for hosting services.';
  const asked = interview(userId, request);
  const service = serviceFor();
  const conversation = await writingConversation(service, userId, request, asked.id, asked.understanding);
  const record = bindExecutionRecorder(service);
  let worktree = '';
  const seen: string[] = [];
  let completed = false;
  const model: AgentModel = { async complete(input) {
    const blob = input.messages.map((message) => message.content).join('\n');
    const taskId = /Task (task-[\w-]+)/.exec(blob)?.[1] ?? '';
    assert.equal(taskId, 'task-database');
    const wrote = (file: string) => input.messages.some((message) => message.role === 'tool' && message.content === `Updated ${file}`);
    if (!wrote('database/schema.sql')) {
      return turn({ toolCalls: [{ id: 'schema', name: 'write', arguments: { path: 'database/schema.sql', content: 'CREATE TABLE projects (\n  id bigint PRIMARY KEY\n);\n' } }] });
    }
    if (!wrote('database/schema.test.js')) {
      return turn({ toolCalls: [{ id: 'testfile', name: 'write', arguments: { path: 'database/schema.test.js', content: "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('schema', () => { assert.equal(1, 2); });\n" } }] });
    }
    if (!completed) {
      completed = true;
      return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary: 'schema written', verificationEvidence: ['schema.test.js failed as expected'] } }] });
    }
    return turn({ text: 'still working', finishReason: 'stop', toolCalls: [] });
  } };

  await assert.rejects(() => runBuildPipeline({
    userId,
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    conversationId: conversation.id,
    agentModel: model,
    capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input),
    recordExecution: async (checkpoint) => {
      seen.push(checkpoint.status);
      if (checkpoint.status === 'running') assert.equal(checkpoint.temporaryWorktree, null);
      if (checkpoint.temporaryWorktree) {
        worktree = checkpoint.temporaryWorktree;
        await access(worktree);
      }
      await record(checkpoint);
    },
  }), (error: unknown) => error instanceof BuildBlocked && /task-database/.test(error.message) && /REPAIR_DECISION_REQUIRED/.test(error.message));

  assert.deepEqual(seen, ['running', 'failed']);
  assert.ok(worktree);
  await assert.rejects(() => access(worktree));
  assert.equal(readUserCodebase(userId, (await service.workspace(userId, conversation.id)).executions[0]?.id || '').length, 0);

  const loaded = await service.workspace(userId, conversation.id);
  assert.equal(loaded.conversation.status, 'blocked');
  assert.equal(loaded.executions.length, 1);
  const execution = loaded.executions[0];
  assert.equal(execution?.status, 'failed');
  assert.equal(execution?.diagnostics?.failure?.code, 'REPAIR_DECISION_REQUIRED');
  assert.equal(execution?.diagnostics?.failure?.taskId, 'task-database');
  assert.equal(execution?.diagnostics?.failure?.specialist, 'database-architect');
  assert.match(execution?.diagnostics?.failure?.message ?? '', /REPAIR_DECISION_REQUIRED/);
  assert.equal(execution?.diagnostics?.temporaryWorktreeDiscarded, true);
  assert.deepEqual(execution?.diagnostics?.durableArtifacts, []);
  assert.equal(execution?.diagnostics?.diagnosticsIncomplete, false);
  const trace = execution?.diagnostics?.agentTraces.find((item) => item.taskId === 'task-database');
  assert.ok(trace);
  assert.equal(trace?.runtime, 'legacy');
  assert.ok((trace?.iterationsUsed ?? 0) > 1);
  assert.ok((trace?.modelCalls ?? 0) > 0);
  assert.equal(trace?.verificationRuns[0]?.state, 'failed');
  assert.equal(trace?.verificationRuns[0]?.command.join(' '), 'node --test database/schema.test.js');
  assert.equal(typeof trace?.verificationRuns[0]?.exitCode, 'number');
  assert.ok((trace?.verificationRuns[0]?.rerunCount ?? 0) >= 1);
  assert.equal(execution?.diagnostics?.verificationRuns.some((item) => item.command.join(' ') === 'node --test database/schema.test.js' && item.state === 'failed'), true);
  const spec = activeSpec(loaded);
  assert.equal(spec?.specId, execution?.specId);
  assert.equal(spec?.version, execution?.specVersion);
  assert.equal(loaded.messages.filter((message) => message.kind === 'error').length, 1);
  const stored = JSON.stringify(execution?.diagnostics);
  assert.equal(stored.includes('password='), false);
  assert.equal(stored.includes('# Skill'), false);

  const again = await service.workspace(userId, conversation.id);
  assert.equal(again.executions[0]?.id, execution?.id);
  assert.equal(again.executions[0]?.diagnostics?.failure?.code, 'REPAIR_DECISION_REQUIRED');
  assert.equal(again.executions[0]?.specVersion, execution?.specVersion);
  assert.equal(again.executions[0]?.diagnostics?.agentTraces.find((item) => item.taskId === 'task-database')?.iterationsUsed, trace?.iterationsUsed);
  assert.equal(again.specs.find((item) => item.specId === execution?.specId && item.version === execution?.specVersion)?.version, execution?.specVersion);
  await service.failRequest(userId, conversation.id, 'Agent task task-database failed: ITERATION_LIMIT: Agent iteration limit reached');
  const afterRoute = await service.workspace(userId, conversation.id);
  assert.equal(afterRoute.messages.filter((message) => message.kind === 'error').length, 1);
  assert.equal(afterRoute.executions.length, 1);
  assert.equal(afterRoute.executions[0]?.diagnostics?.failure?.code, 'REPAIR_DECISION_REQUIRED');
  assert.equal(afterRoute.executions[0]?.diagnostics?.agentTraces.find((item) => item.taskId === 'task-database')?.verificationRuns[0]?.state, 'failed');
});

test('diagnostic persistence failure still discards the worktree and does not claim the trace was stored', async () => {
  const userId = 'user-fail-persist';
  const request = 'Build a website for hosting services.';
  const asked = interview(userId, request);
  const service = serviceFor();
  const conversation = await writingConversation(service, userId, request, asked.id, asked.understanding);
  const record = bindExecutionRecorder(service);
  let worktree = '';
  const logs: string[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => { logs.push(args.map((item) => String(item)).join(' ')); };
  const model: AgentModel = { async complete() { throw Object.assign(new Error('gateway network down'), { code: 'PROVIDER_UNAVAILABLE' }); } };
  try {
    await assert.rejects(() => runBuildPipeline({
      userId,
      interviewId: asked.id,
      answers: answers(asked.questions),
      guidelines,
      conversationId: conversation.id,
      agentModel: model,
      capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input),
      recordExecution: async (checkpoint) => {
        if (checkpoint.status !== 'running' && checkpoint.traces.length > 0 && !checkpoint.diagnosticsIncomplete) {
          if (checkpoint.temporaryWorktree) {
            worktree = checkpoint.temporaryWorktree;
            await access(worktree);
          }
          throw new Error('diagnostics payload failed');
        }
        await record(checkpoint);
      },
    }), (error: unknown) => error instanceof BuildBlocked && /PROVIDER_UNAVAILABLE/.test(error.message));
  } finally {
    console.info = original;
  }
  assert.ok(worktree);
  await assert.rejects(() => access(worktree));
  assert.equal(logs.some((line) => line.includes('execution.diagnostics.persist_failed')), true);
  assert.equal(logs.some((line) => line.includes('gateway network down')), false);
  const loaded = await service.workspace(userId, conversation.id);
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.executions[0]?.diagnostics?.failure?.code, 'PROVIDER_UNAVAILABLE');
  assert.equal(loaded.executions[0]?.diagnostics?.failure?.taskId, 'task-database');
  assert.equal(loaded.executions[0]?.diagnostics?.diagnosticsIncomplete, true);
  assert.equal(loaded.executions[0]?.diagnostics?.agentTraces.length, 0);
  assert.equal(loaded.conversation.status, 'blocked');
});

test('a total diagnostics write failure still deletes the worktree and failRequest keeps a blocked execution', async () => {
  const userId = 'user-fail-store';
  const request = 'Build a website for hosting services.';
  const asked = interview(userId, request);
  const service = serviceFor();
  const conversation = await writingConversation(service, userId, request, asked.id, asked.understanding);
  const record = bindExecutionRecorder(service);
  let worktree = '';
  const model: AgentModel = { async complete() { throw Object.assign(new Error('gateway network down'), { code: 'PROVIDER_UNAVAILABLE' }); } };
  await assert.rejects(() => runBuildPipeline({
    userId,
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    conversationId: conversation.id,
    agentModel: model,
    capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input),
    recordExecution: async (checkpoint) => {
      if (checkpoint.status === 'running') {
        await record(checkpoint);
        return;
      }
      if (checkpoint.temporaryWorktree) {
        worktree = checkpoint.temporaryWorktree;
        await access(worktree);
      }
      throw new Error('store down');
    },
  }), (error: unknown) => error instanceof BuildBlocked && /PROVIDER_UNAVAILABLE/.test((error as Error).message));
  assert.ok(worktree);
  await assert.rejects(() => access(worktree));
  await service.failRequest(userId, conversation.id, 'Agent task task-database failed: PROVIDER_UNAVAILABLE: gateway network down');
  const loaded = await service.workspace(userId, conversation.id);
  assert.equal(loaded.conversation.status, 'blocked');
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.executions[0]?.status, 'blocked');
  assert.equal(loaded.executions[0]?.diagnostics?.diagnosticsIncomplete, true);
  assert.equal(loaded.executions[0]?.diagnostics?.failure?.code, 'PROVIDER_UNAVAILABLE');
  assert.equal(loaded.executions[0]?.diagnostics?.failure?.taskId, 'task-database');
  assert.equal(loaded.executions[0]?.diagnostics?.agentTraces.length, 0);
  assert.equal(readUserCodebase(userId, loaded.executions[0]?.id || '').length, 0);
});

test('a failure before the specialist starts persists the execution without an agent trace', async () => {
  const userId = 'user-fail-early';
  const request = 'Build me a website for hosting services, UI only.';
  const asked = interview(userId, request);
  const service = serviceFor();
  const conversation = await writingConversation(service, userId, request, asked.id, asked.understanding);
  const record = bindExecutionRecorder(service);
  const seen: Array<string | null> = [];
  await assert.rejects(() => runBuildPipeline({
    userId,
    interviewId: asked.id,
    answers: answers(asked.questions, 'provide'),
    guidelines,
    conversationId: conversation.id,
    recordExecution: async (checkpoint) => {
      seen.push(checkpoint.temporaryWorktree);
      assert.equal(checkpoint.traces.length, 0);
      await record(checkpoint);
    },
  }), (error: unknown) => error instanceof BuildBlocked && /Clarification required/.test(error.message));
  assert.deepEqual(seen, [null, null]);
  const loaded = await service.workspace(userId, conversation.id);
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.executions[0]?.status, 'blocked');
  assert.equal(loaded.executions[0]?.diagnostics?.failure?.code, 'BUILD_BLOCKED');
  assert.equal(loaded.executions[0]?.diagnostics?.agentTraces.length, 0);
  assert.equal(loaded.executions[0]?.diagnostics?.verificationRuns.length, 0);
  assert.equal(loaded.conversation.status, 'blocked');
  assert.ok(activeSpec(loaded));
});

test('an invalid skill persists a trace that shows the agent never started, after the worktree is removed', async () => {
  const userId = 'user-fail-skill';
  const request = 'Build a website for hosting services.';
  const asked = interview(userId, request);
  const service = serviceFor();
  const conversation = await writingConversation(service, userId, request, asked.id, asked.understanding);
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-skill-fail-'));
  const executionId = randomUUID();
  const spec = { id: randomUUID(), version: 2, interviewId: asked.id, originalRequest: request };
  try {
    const model: AgentModel = { async complete() { throw new Error('agent should not start'); } };
    const result = await executeBuildTask({
      task: task({ id: 'task-database', specialist: 'database-architect', objective: 'Define the schema', required_skills: ['not-a-real-skill'], write_paths: ['database'], expected_artifacts: ['database/schema.sql'] }),
      model,
      conversationId: conversation.id,
      buildSpecId: spec.id,
      buildSpecVersion: spec.version,
      executionId,
      scope,
      revision: 'a'.repeat(40),
      worktreeRoot: root,
    });
    assert.equal(result.code, 'UNKNOWN_SKILL');
    assert.equal(result.trace.modelCalls, 0);
    const trace: TaskAgentTrace = {
      ...result.trace,
      filesRead: ['.env', 'database/schema.sql', '../secrets'],
      completionRejectionReasons: ['password=supersecret'],
      repeatedActionFingerprints: ['token: abcdef'],
      toolObservations: [
        { turn: 1, tool: 'read', target: 'database/schema.sql', result: 'ok' },
        { turn: 2, tool: 'read', target: '.env', result: 'READ_DENIED' },
        { turn: 3, tool: 'edit', target: 'database/schema.sql', result: 'INVALID_PATCH' },
      ],
    };
    const checkpoint: ExecutionCheckpoint = terminalCheckpoint({
      userId,
      conversationId: conversation.id,
      clarificationId: asked.id,
      executionId,
      spec,
      summary: 'Schema task',
      decisions: [],
      events: ['BuildSpecCreated'],
    }, new AgentTaskFailure(`Agent task task-database failed: ${result.code}: ${result.text}`, result.code || 'AGENT_FAILED', [trace]), [trace], root);
    await access(root);
    await bindExecutionRecorder(service)(checkpoint);
    await rm(root, { recursive: true, force: true });
    await assert.rejects(() => access(root));
    const loaded = await service.workspace(userId, conversation.id);
    const execution = loaded.executions[0];
    assert.equal(execution?.status, 'blocked');
    assert.equal(execution?.diagnostics?.failure?.code, 'UNKNOWN_SKILL');
    assert.equal(execution?.diagnostics?.failure?.taskId, 'task-database');
    assert.equal(execution?.specVersion, 2);
    assert.equal(execution?.diagnostics?.agentTraces[0]?.modelCalls, 0);
    assert.equal(execution?.diagnostics?.agentTraces[0]?.iterationsUsed, 0);
    assert.deepEqual(execution?.diagnostics?.agentTraces[0]?.filesRead, ['database/schema.sql']);
    assert.equal(execution?.diagnostics?.agentTraces[0]?.completionRejectionReasons[0], '[redacted]');
    assert.deepEqual(execution?.diagnostics?.agentTraces[0]?.toolObservations?.map(item => [item.tool, item.target, item.result]), [
      ['read', 'database/schema.sql', 'ok'],
      ['read', null, 'READ_DENIED'],
      ['edit', 'database/schema.sql', 'INVALID_PATCH'],
    ]);
    assert.equal(JSON.stringify(execution?.diagnostics).includes('supersecret'), false);
    assert.equal(JSON.stringify(execution?.diagnostics).includes('.env'), false);
    assert.equal(execution?.diagnostics?.verificationRuns.length, 0);
    const again = await service.workspace(userId, conversation.id);
    assert.equal(again.executions[0]?.id, executionId);
    assert.equal(again.executions[0]?.diagnostics?.failure?.code, 'UNKNOWN_SKILL');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a successful build keeps one execution id and its artifacts', async () => {
  const userId = 'user-persist-ok';
  const request = 'Build a website for hosting services.';
  const asked = interview(userId, request);
  const service = serviceFor();
  const conversation = await writingConversation(service, userId, request, asked.id, asked.understanding);
  const record = bindExecutionRecorder(service);
  const delivered = await runBuildPipeline({
    userId,
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    conversationId: conversation.id,
    capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input),
    recordExecution: record,
  });
  const spec = specHistory(userId, asked.id).at(-1);
  assert.ok(spec);
  await service.completeRun({
    userId,
    conversationId: conversation.id,
    clarificationId: asked.id,
    spec: spec as unknown as Record<string, unknown>,
    executionId: delivered.diagnostics.executionId,
    previewId: delivered.preview.id,
    previewUrl: delivered.preview.url,
    note: delivered.note,
    summary: delivered.diagnostics.plannerSummary,
    quality: delivered.quality,
    events: delivered.diagnostics.events,
    decisions: delivered.decisions,
    codebaseId: delivered.diagnostics.codebaseId,
    filePaths: delivered.files.map((file) => file.path),
  });
  await service.completeRun({
    userId,
    conversationId: conversation.id,
    clarificationId: asked.id,
    spec: spec as unknown as Record<string, unknown>,
    executionId: delivered.diagnostics.executionId,
    previewId: delivered.preview.id,
    previewUrl: delivered.preview.url,
    note: delivered.note,
    summary: delivered.diagnostics.plannerSummary,
    quality: delivered.quality,
    events: delivered.diagnostics.events,
    decisions: delivered.decisions,
    codebaseId: delivered.diagnostics.codebaseId,
    filePaths: delivered.files.map((file) => file.path),
  });
  const loaded = await service.workspace(userId, conversation.id);
  assert.equal(loaded.conversation.status, 'done');
  assert.equal(loaded.executions.length, 1);
  assert.equal(loaded.executions[0]?.id, delivered.diagnostics.executionId);
  assert.equal(loaded.executions[0]?.status, 'ready');
  assert.equal(loaded.executions[0]?.diagnostics, null);
  assert.equal(loaded.executions[0]?.specId, delivered.diagnostics.buildSpecId);
  assert.equal(loaded.executions[0]?.specVersion, delivered.diagnostics.version);
  assert.ok(delivered.files.length > 0);
  const stored = readUserCodebase(userId, delivered.diagnostics.executionId);
  assert.ok(stored.some((file) => file.path === 'apps/web/index.html'));
  await rm(codebaseRoot(userId, delivered.diagnostics.executionId), { recursive: true, force: true });
});
