import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { skillPromptReport } from './agent-context';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { NON_PROGRESS_POLICY, NON_PROGRESS_WARNING, createLegacyAgentRuntime } from './agent-runtime';
import { executeTool } from './agent-tools';
import { designArchitecture } from './architect';
import type { BuildScope } from './contracts';
import { draftProduct } from './product-analyst';
import { buildTaskGraph } from './task-graph';
import { executeBuildTask, taskRuntimeLimits } from './task-executor';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'd'.repeat(40);
const usage = { inputTokens: 20, outputTokens: 12, cachedTokens: 0 };
const request = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard.';
const schemaSql = 'CREATE TABLE projects (\n  id bigint PRIMARY KEY\n);\nCREATE TABLE tasks (\n  id bigint PRIMARY KEY,\n  project_id bigint NOT NULL\n);\n';
const schemaTest = "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('schema defines tables', () => {\n  assert.match(fs.readFileSync('database/schema.sql', 'utf8'), /create table/i);\n});\n";

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary: string): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'database-architect', taskId: 'task-database', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['database'], writePaths: ['database'], allowedTools: ['read', 'write'],
    forbiddenTools: [], skills: [], maxIterations: 16, timeoutMs: 20_000, tokenBudget: 200_000, toolBudget: 60, ...extra,
  };
}

function databaseTask() {
  const designed = designArchitecture({ product: draftProduct(request), policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres'] });
  const task = buildTaskGraph(draftProduct(request), designed.architecture).tasks.find(item => item.id === 'task-database');
  assert.ok(task);
  return task;
}

test('the database task verifies the schema file and stays inside the existing iteration bound', () => {
  const task = databaseTask();
  assert.deepEqual(task.write_paths, ['database']);
  assert.deepEqual(task.expected_artifacts, ['database/schema.sql']);
  assert.deepEqual(task.verification_commands, [['node', '--test', 'database/schema.test.js']]);
  assert.equal(task.required_skills.includes('postgres'), true);
  const limits = taskRuntimeLimits(task);
  assert.equal(limits.maxIterations, 16);
  assert.equal(limits.tokenBudget, 200_000);
  assert.equal(limits.toolBudget, 60);
  assert.equal(limits.timeoutMs, 600_000);
});

test('postgres guidance creates a greenfield schema after one missing lookup', async () => {
  const report = await skillPromptReport(['postgres'], { objective: 'Define the relational or document schema the product records need.', specialist: 'database-architect' });
  assert.equal(report.injections[0]?.version, 2);
  assert.match(report.text, /Greenfield schema/);
  assert.match(report.text, /Do not search again/);
  assert.match(report.text, /database\/schema\.sql/);
  assert.match(report.text, /database\/schema\.test\.js/);
  assert.match(report.text, /complete_task/);
});

test('grep searches a single file path, and a mismatched edit shows where the current text differs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-tool-feedback-'));
  try {
    const signal = new AbortController().signal;
    const status = () => ({ revision, services: [] });
    const tools = manifest(root, { allowedTools: ['read', 'write', 'edit', 'grep'] });
    await executeTool(tools, root, new Map(), 'write', { path: 'database/schema.sql', content: schemaSql }, signal, status);
    const found = await executeTool(tools, root, new Map(), 'grep', { path: 'database/schema.sql', query: 'project_id' }, signal, status);
    assert.equal(found.text, 'database/schema.sql:6:   project_id bigint NOT NULL');
    await assert.rejects(
      () => executeTool(tools, root, new Map(), 'edit', { path: 'database/schema.sql', old: 'CREATE TABLE tasks (\n  id bigint PRIMARY KEY\n  project_id bigint NOT NULL', replacement: 'x' }, signal, status),
      (error: Error & { code?: string }) => error.code === 'INVALID_PATCH' && /matches 0 times/.test(error.message) && /Current text from line 4/.test(error.message) && /5:   id bigint PRIMARY KEY,/.test(error.message),
    );
    await assert.rejects(
      () => executeTool(tools, root, new Map(), 'edit', { path: 'database/schema.sql', old: 'id bigint PRIMARY KEY', replacement: 'x' }, signal, status),
      /matches 2 times/,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a write creates a missing schema directory inside the write boundary', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-schema-write-'));
  try {
    const signal = new AbortController().signal;
    const status = () => ({ revision, services: [] });
    const created = await executeTool(manifest(root), root, new Map(), 'write', { path: 'database/schema.sql', content: schemaSql }, signal, status);
    assert.equal(created.text, 'Updated database/schema.sql');
    assert.match(await readFile(path.join(root, 'database', 'schema.sql'), 'utf8'), /CREATE TABLE projects/);
    const nested = await executeTool(manifest(root), root, new Map(), 'write', { path: 'database/migrations/001.sql', content: 'CREATE TABLE tasks (id bigint primary key);\n' }, signal, status);
    assert.equal(nested.text, 'Updated database/migrations/001.sql');
    await assert.rejects(
      () => executeTool(manifest(root), root, new Map(), 'write', { path: 'other/file.sql', content: 'nope\n' }, signal, status),
      /write scope/,
    );
    await assert.rejects(() => stat(path.join(root, 'other')), /ENOENT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repeated identical schema reads stop before the iteration limit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-schema-loop-'));
  try {
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      if (step === 4) assert.match(input.messages.map(message => message.content).join('\n'), /NON_PROGRESS_DETECTED/);
      return turn({ toolCalls: [{ id: String(step), name: 'read', arguments: { path: 'database/schema.sql' } }] });
    } };
    const runtime = createLegacyAgentRuntime({ model });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Write database/schema.sql.');
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'AGENT_NON_PROGRESS');
    assert.equal(result.budget?.iterationsUsed, NON_PROGRESS_POLICY.stopAt);
    assert.equal(result.budget?.maxIterations, 16);
    assert.ok((result.repeatedActionFingerprints ?? []).some(item => item.startsWith('read|')));
    assert.match(NON_PROGRESS_WARNING, /NON_PROGRESS_DETECTED/);
    assert.notEqual(result.code, 'ITERATION_LIMIT');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a greenfield database task writes the schema, verifies it, and completes inside 16 turns', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-schema-task-'));
  const task = databaseTask();
  try {
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      if (step > 4) throw new Error(`database task kept going after turn ${step}: ${blob.slice(-800)}`);
      if (step === 1) {
        assert.match(blob, /call complete_task/i);
        assert.match(blob, /greenfield/i);
        assert.match(blob, /Greenfield schema/);
        return turn({ toolCalls: [{ id: '1', name: 'read', arguments: { path: 'database/schema.sql' } }] });
      }
      if (step === 2) {
        assert.match(blob, /PATH_NOT_FOUND/);
        return turn({ toolCalls: [{ id: '2', name: 'write', arguments: { path: 'database/schema.sql', content: schemaSql } }] });
      }
      if (step === 3) return turn({ toolCalls: [{ id: '3', name: 'write', arguments: { path: 'database/schema.test.js', content: schemaTest } }] });
      return done('schema written');
    } };
    const result = await executeBuildTask({
      task,
      model,
      conversationId: 'conv-database',
      buildSpecId: 'spec-database',
      buildSpecVersion: 1,
      executionId: 'exec-database',
      scope,
      revision,
      worktreeRoot: root,
    });
    assert.equal(result.status, 'completed', `${result.code || ''} ${result.text}`);
    assert.equal(result.trace.iterationsUsed, 4);
    assert.equal(result.trace.maxIterations, 16);
    assert.equal(result.trace.taskTokenBudget, 200_000);
    assert.equal(result.trace.toolBudget, 60);
    assert.equal(result.trace.timeoutMs, 600_000);
    assert.equal(result.trace.verification, 'PASS');
    assert.equal(result.trace.verificationRuns[0]?.state, 'passed');
    assert.equal(result.trace.verificationRuns[0]?.command.join(' '), 'node --test database/schema.test.js');
    assert.equal(result.trace.completionToolCalls, 1);
    assert.equal(result.trace.completionRejections, 0);
    assert.match(await readFile(path.join(root, 'database', 'schema.sql'), 'utf8'), /CREATE TABLE projects/);
    assert.notEqual(result.code, 'ITERATION_LIMIT');
    assert.notEqual(result.code, 'AGENT_NON_PROGRESS');
  } finally { await rm(root, { recursive: true, force: true }); }
});
