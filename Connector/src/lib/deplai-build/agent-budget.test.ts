import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BuildScope } from './contracts';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { COMPLETION_NUDGE_MESSAGE, createLegacyAgentRuntime, LENGTH_CONTINUATION_MESSAGE } from './agent-runtime';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'b'.repeat(40);
const usage = { inputTokens: 10, outputTokens: 10, cachedTokens: 0 };

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'database-architect', taskId: 'task-schema', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['database'], writePaths: ['database'], allowedTools: ['read', 'write', 'grep'],
    forbiddenTools: [], skills: [], maxIterations: 8, timeoutMs: 20_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary: string): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

test('a length-truncated turn continues and cannot complete the task', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-length-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      if (step === 1) return turn({ text: 'create table projects', finishReason: 'length', toolCalls: [] });
      assert.match(input.messages.map(message => message.content).join('\n'), /LENGTH_TRUNCATED/);
      assert.match(input.messages.map(message => message.content).join('\n'), new RegExp(LENGTH_CONTINUATION_MESSAGE.split('\n')[1]));
      return done('schema continued');
    } };
    const runtime = createLegacyAgentRuntime({ model, outputTokenBudget: 16_384 });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Write the schema.');
    assert.equal(result.status, 'completed');
    assert.equal(result.budget?.lengthTruncations, 1);
    assert.deepEqual(result.budget?.finishReasonsSeen, ['length', 'tool_calls']);
    assert.equal(step, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a normal stop without complete_task asks the agent to continue', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-stop-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      if (step === 1) return turn({ text: 'done', finishReason: 'stop', toolCalls: [] });
      assert.match(input.messages.map(message => message.content).join('\n'), new RegExp(COMPLETION_NUDGE_MESSAGE.split('\n')[0]));
      return done('schema accepted');
    } };
    const runtime = createLegacyAgentRuntime({ model });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Write the schema.');
    assert.equal(result.status, 'completed');
    assert.equal(step, 2);
    assert.deepEqual(result.budget?.finishReasonsSeen, ['stop', 'tool_calls']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('complete_task succeeds only when the required artifact exists', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-complete-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      if (step === 1) return done('claimed');
      const rejected = input.messages.some(message => message.content.includes('COMPLETION_REJECTED') && message.content.includes('database/schema.sql'));
      assert.equal(rejected, true);
      if (step === 2) return turn({ finishReason: 'tool_calls', toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'database/schema.sql', content: 'create table projects (id bigint primary key);\n' } }] });
      return done('schema created');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: { expectedArtifacts: ['database/schema.sql'], acceptanceCriteria: ['schema exists'], verificationCommands: [] },
    });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Write the schema.');
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.budget?.completionRejections, 1);
    assert.equal(result.budget?.completionToolCalls, 2);
    assert.match(await readFile(path.join(root, 'database', 'schema.sql'), 'utf8'), /projects/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('length truncation can recover through a tool call and explicit completion', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-recover-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    let step = 0;
    const model: AgentModel = { async complete() {
      step += 1;
      if (step === 1) return turn({ text: 'partial', finishReason: 'length' });
      if (step === 2) return turn({ finishReason: 'tool_calls', toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'database/schema.sql', content: 'create table projects (id bigint primary key);\n' } }] });
      if (step === 3) return turn({ finishReason: 'tool_calls', toolCalls: [{ id: 'r', name: 'read', arguments: { path: 'database/schema.sql' } }] });
      return done('verified schema');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      outputTokenBudget: 16_384,
      completion: { expectedArtifacts: ['database/schema.sql'], acceptanceCriteria: [], verificationCommands: ['node --test'] },
    });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Write the schema.');
    assert.equal(result.status, 'completed', result.code);
    assert.equal(result.budget?.lengthTruncations, 1);
    assert.deepEqual(result.budget?.finishReasonsSeen, ['length', 'tool_calls', 'tool_calls', 'tool_calls']);
    assert.match(await readFile(path.join(root, 'database', 'schema.sql'), 'utf8'), /projects/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a missing file is a tool result and a provider failure stays a model failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-tool-error-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    const model: AgentModel = { async complete(input) {
      if (!input.messages.some(message => message.role === 'tool')) return turn({ finishReason: 'tool_calls', toolCalls: [{ id: 'r', name: 'read', arguments: { path: 'database/schema.sql' } }] });
      const observation = input.messages.find(message => message.role === 'tool')?.content ?? '';
      assert.match(observation, /"code":"PATH_NOT_FOUND"/);
      assert.doesNotMatch(observation, /MODEL_ERROR/);
      return done('observed missing schema');
    } };
    const runtime = createLegacyAgentRuntime({ model });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Read the schema.');
    assert.equal(result.status, 'completed');
    assert.notEqual(result.code, 'MODEL_ERROR');

    const failing: AgentModel = { async complete() { throw Object.assign(new Error('gateway network down'), { code: 'PROVIDER_UNAVAILABLE' }); } };
    const failedRuntime = createLegacyAgentRuntime({ model: failing });
    const failedId = await failedRuntime.createSession(manifest(root, { taskId: 'task-provider' }));
    const failed = await failedRuntime.executeTask(failedId, 'Read the schema.');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.code, 'PROVIDER_UNAVAILABLE');
    assert.equal(failed.budget?.toolCallsUsed, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('iteration, token, and timeout budgets fail instead of completing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-bounds-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    const looping: AgentModel = { async complete() { return turn({ text: 'still working', finishReason: 'stop', toolCalls: [] }); } };
    const iterationRuntime = createLegacyAgentRuntime({ model: looping });
    const iterationId = await iterationRuntime.createSession(manifest(root, { maxIterations: 2, taskId: 'task-iterations' }));
    const iteration = await iterationRuntime.executeTask(iterationId, 'Keep going.');
    assert.equal(iteration.status, 'failed');
    assert.equal(iteration.code, 'ITERATION_LIMIT');
    assert.equal(iteration.budget?.iterationsUsed, 2);

    const expensive: AgentModel = { async complete() { return turn({ text: 'tokens', usage: { inputTokens: 150_000, outputTokens: 60_000, cachedTokens: 0 } }); } };
    const tokenRuntime = createLegacyAgentRuntime({ model: expensive });
    const tokenId = await tokenRuntime.createSession(manifest(root, { tokenBudget: 200_000, taskId: 'task-tokens' }));
    const tokens = await tokenRuntime.executeTask(tokenId, 'Spend the budget.');
    assert.equal(tokens.status, 'failed');
    assert.equal(tokens.code, 'TOKEN_BUDGET_EXCEEDED');

    const slow: AgentModel = { async complete() { await new Promise(resolve => setTimeout(resolve, 1_200)); return turn({ text: 'late' }); } };
    const timeoutRuntime = createLegacyAgentRuntime({ model: slow });
    const timeoutId = await timeoutRuntime.createSession(manifest(root, { timeoutMs: 1_000, taskId: 'task-timeout' }));
    const timed = await timeoutRuntime.executeTask(timeoutId, 'Wait.');
    assert.equal(timed.status, 'failed');
    assert.equal(timed.code, 'TIMEOUT');

    const healthy: AgentModel = { async complete() { await new Promise(resolve => setTimeout(resolve, 20)); return done('within timeout'); } };
    const healthyRuntime = createLegacyAgentRuntime({ model: healthy });
    const healthyId = await healthyRuntime.createSession(manifest(root, { timeoutMs: 2_000, taskId: 'task-healthy' }));
    const healthyResult = await healthyRuntime.executeTask(healthyId, 'Finish promptly.');
    assert.equal(healthyResult.status, 'completed');
    assert.ok((healthyResult.budget?.durationMs ?? 0) < 2_000);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('several model turns can spend more than 4000 output tokens and keep working', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-output-'));
  try {
    await mkdir(path.join(root, 'database'), { recursive: true });
    let step = 0;
    const requested: number[] = [];
    const model: AgentModel = { async complete(input) {
      requested.push(input.maxTokens ?? 0);
      step += 1;
      const spent = { inputTokens: 100, outputTokens: 2_000, cachedTokens: 0 };
      if (step < 4) return turn({ finishReason: 'tool_calls', usage: spent, toolCalls: [{ id: `w${step}`, name: 'write', arguments: { path: 'database/schema.sql', content: `create table step${step} (id bigint primary key);\n` } }] });
      return turn({ ...done('spent the output'), usage: spent });
    } };
    const runtime = createLegacyAgentRuntime({ model, outputTokenBudget: 16_384 });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Keep writing.');
    assert.equal(result.status, 'completed');
    assert.ok(requested.every(value => value === 16_384));
    assert.ok((result.usage?.outputTokens ?? 0) > 4000);
    assert.equal(result.budget?.effectiveOutputTokens, 16_384);
    assert.equal(result.budget?.requestedOutputTokens, 16_384);
    assert.equal(result.budget?.capSource, 'task');
  } finally { await rm(root, { recursive: true, force: true }); }
});
