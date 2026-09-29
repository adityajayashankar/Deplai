import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { createLegacyAgentRuntime } from './agent-runtime';
import type { BuildScope } from './contracts';
import { productionPersistenceFallback } from './persistence-policy';
import { compileImplementationPlanFromRequest } from './task-compiler';
import { executeBuildTask } from './task-executor';
import { runTypedVerification } from './verification-runners';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'f'.repeat(40);
const usage = { inputTokens: 4, outputTokens: 4, cachedTokens: 0 };
const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const nodeTest = "const test = require('node:test');\ntest('ok', () => {});\n";

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary = 'finished'): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'backend-engineer', taskId: 'task-backend', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['apps/api'], writePaths: ['apps/api'], allowedTools: ['read', 'write', 'edit'],
    forbiddenTools: [], skills: [], maxIterations: 8, timeoutMs: 30_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

function names(input: { tools?: Array<{ name: string }> }) {
  return (input.tools ?? []).map(tool => tool.name);
}

test('implementation that stops changing files is verified without verify_task', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-verify-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    let finalized = false;
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const wrote = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/check.test.js'));
      if (!wrote) {
        return turn({ toolCalls: [
          { id: 'main', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } },
          { id: 'test', name: 'write', arguments: { path: 'apps/api/check.test.js', content: nodeTest } },
        ] });
      }
      if (blob.includes('VERIFICATION_PASSED')) {
        finalized = true;
        assert.match(input.messages.find(message => message.role === 'system')?.content ?? '', /phase: finalizing/);
        assert.equal(names(input).includes('grep'), false);
        assert.equal(names(input).includes('list'), false);
        assert.equal(names(input).includes('find'), false);
        assert.equal(names(input).includes('edit'), false);
        assert.equal(names(input).includes('write'), false);
        assert.equal(names(input).includes('complete_task'), true);
        return done('verified by runtime');
      }
      return turn({ toolCalls: [{ id: 'again', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Implement the API.');
    assert.equal(finalized, true);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.manualVerificationCount, 0);
    assert.ok((result.lifecycle?.automaticVerificationCount ?? 0) >= 1);
    assert.ok(result.lifecycle?.phaseTransitions.includes('verifying'));
    assert.ok(result.lifecycle?.phaseTransitions.includes('finalizing'));
    assert.equal(result.lifecycle?.phaseTransitions.at(-1), 'completed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a verification failure enters repair and a settled edit is verified again', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-repair-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'store.py'), [
      'class PostgresDatabase:',
      '    def _one(self, sql, params=None):',
      '        return {"sql": sql, "params": params}',
      '    def create_project(self, name):',
      '        return self._one("INSERT", {"name": name}, fetch="one")',
      '',
    ].join('\n'));
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), [
      'import sys',
      'from pathlib import Path',
      'sys.path.insert(0, str(Path(__file__).resolve().parent))',
      'import store',
      'def test_create_project_uses_adapter():',
      '    row = store.PostgresDatabase().create_project("Apollo")',
      '    assert row["params"]["name"] == "Apollo"',
      '',
    ].join('\n'));
    let repaired = false;
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      if (blob.includes('VERIFICATION_FAILED') && !blob.includes('Updated apps/api/store.py')) {
        assert.match(system, /phase: repairing/);
        assert.match(blob, /TypeError|unexpected keyword|fetch/i);
        assert.equal(names(input).includes('grep'), true);
        assert.equal(names(input).includes('edit'), true);
        return turn({ toolCalls: [{ id: 'fix', name: 'edit', arguments: { path: 'apps/api/store.py', old: 'return self._one("INSERT", {"name": name}, fetch="one")', replacement: 'return self._one("INSERT", {"name": name})' } }] });
      }
      if (blob.includes('VERIFICATION_PASSED')) {
        repaired = true;
        assert.match(system, /phase: finalizing/);
        return done('adapter fixed');
      }
      return turn({ text: 'repair settled' });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      resumeFailure: 'AGENT_NON_PROGRESS',
      completion: {
        expectedArtifacts: ['apps/api/store.py', 'apps/api/test_api.py'],
        acceptanceCriteria: ['create project uses the adapter'],
        verificationCommands: ['python -m pytest apps/api/test_api.py'],
        verificationArgv: [['python', '-m', 'pytest', 'apps/api/test_api.py']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 8 })), 'Continue the existing API.');
    assert.equal(repaired, true, result.text);
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.lifecycle?.automaticVerificationCount ?? 0) >= 2);
    assert.equal(result.lifecycle?.manualVerificationCount, 0);
    assert.ok((result.lifecycle?.verificationFailures ?? 0) >= 1);
    assert.ok((result.lifecycle?.verificationPasses ?? 0) >= 1);
    assert.ok(result.lifecycle?.phaseTransitions.includes('repairing'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('three remaining iterations verify existing artifacts before another model exploration', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-low-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), nodeTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      assert.match(blob, /VERIFICATION_PASSED/);
      assert.equal(names(input).includes('grep'), false);
      return done('low iteration verified');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 3 })), 'Finish the API.');
    assert.equal(calls, 1);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.manualVerificationCount, 0);
    assert.equal(result.lifecycle?.turnFirstVerification, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a retry verifies the preserved implementation before asking the model to rebuild', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-retry-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), nodeTest);
    const plan = compileImplementationPlanFromRequest(REQUEST);
    const backend = plan.tasks.find(task => task.id === 'task-backend');
    assert.ok(backend);
    let explored = false;
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      assert.match(blob, /EXISTING IMPLEMENTATION PRESERVED/);
      assert.match(blob, /VERIFICATION_PASSED/);
      assert.match(system, /phase: finalizing/);
      explored = names(input).includes('grep') || names(input).includes('write');
      return done('continued');
    } };
    const result = await executeBuildTask({
      task: { ...backend, expected_artifacts: ['apps/api/main.py', 'apps/api/check.test.js'], verification_commands: [['node', '--test', 'apps/api/check.test.js']] },
      model,
      conversationId: 'conv-retry',
      buildSpecId: 'spec-retry',
      buildSpecVersion: 1,
      executionId: 'exec-retry',
      scope,
      revision,
      worktreeRoot: root,
      repair: true,
      resumeFailure: 'AGENT_NON_PROGRESS',
    });
    assert.equal(result.status, 'completed', `${result.code ?? ''} ${result.text}`);
    assert.equal(explored, false);
    assert.ok((result.trace.lifecycle?.automaticVerificationCount ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a retry with a missing artifact stays in implementation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-missing-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    const plan = compileImplementationPlanFromRequest(REQUEST);
    const backend = plan.tasks.find(task => task.id === 'task-backend');
    assert.ok(backend);
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      const wrote = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/check.test.js'));
      if (!wrote) {
        assert.match(blob, /EXISTING IMPLEMENTATION PRESERVED/);
        assert.equal(blob.includes('VERIFICATION_PASSED'), false);
        assert.match(system, /phase: implementing/);
        assert.match(blob, /apps\/api\/check\.test\.js/);
        return turn({ toolCalls: [{ id: 'test', name: 'write', arguments: { path: 'apps/api/check.test.js', content: nodeTest } }] });
      }
      if (blob.includes('VERIFICATION_PASSED')) return done('added the missing test');
      return turn({ text: 'waiting' });
    } };
    const result = await executeBuildTask({
      task: { ...backend, expected_artifacts: ['apps/api/main.py', 'apps/api/check.test.js'], verification_commands: [['node', '--test', 'apps/api/check.test.js']] },
      model,
      conversationId: 'conv-missing',
      buildSpecId: 'spec-missing',
      buildSpecVersion: 1,
      executionId: 'exec-missing',
      scope,
      revision,
      worktreeRoot: root,
      repair: true,
      resumeFailure: 'ITERATION_LIMIT',
    });
    assert.equal(result.status, 'completed', `${result.code ?? ''} ${result.text}`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repeated grep at the same generation is compacted and a later edit searches again', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-grep-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), `def get_db():\n    return "db"\n${'padding '.repeat(40)}\n`);
    let stage = 0;
    const model: AgentModel = { async complete(input) {
      const tools = input.messages.filter(message => message.role === 'tool').map(message => message.content);
      if (stage === 0) {
        stage = 1;
        return turn({ toolCalls: [
          { id: 'g1', name: 'grep', arguments: { path: 'apps/api', query: 'get_db' } },
          { id: 'g2', name: 'grep', arguments: { path: 'apps/api', query: 'get_db' } },
          { id: 'g3', name: 'grep', arguments: { path: 'apps/api', query: 'get_db' } },
        ] });
      }
      if (stage === 1) {
        assert.match(tools[0] ?? '', /get_db/);
        assert.match(tools[1] ?? '', /^UNCHANGED_SEARCH_RESULT/);
        assert.match(tools[2] ?? '', /Result hash:/);
        assert.equal((tools[1] ?? '').includes('padding padding'), false);
        stage = 2;
        return turn({ toolCalls: [{ id: 'edit', name: 'edit', arguments: { path: 'apps/api/main.py', old: 'def get_db():', replacement: 'def get_db():  # edited' } }] });
      }
      if (stage === 2) {
        stage = 3;
        return turn({ toolCalls: [{ id: 'g4', name: 'grep', arguments: { path: 'apps/api', query: 'get_db' } }] });
      }
      const latest = tools.at(-1) ?? '';
      assert.equal(latest.startsWith('UNCHANGED_SEARCH_RESULT'), false);
      assert.match(latest, /get_db/);
      assert.match(latest, /edited/);
      return done('searched');
    } };
    const runtime = createLegacyAgentRuntime({ model });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Find get_db.');
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.lifecycle?.duplicateGrepSuppressions ?? 0) >= 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repeated reads of an unchanged file do not reinject the file body', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-read-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), `VALUE = "UNIQUE_BODY_MARKER"\n${'line '.repeat(30)}\n`);
    const model: AgentModel = { async complete(input) {
      const tools = input.messages.filter(message => message.role === 'tool').map(message => message.content);
      if (tools.length < 3) return turn({ toolCalls: [{ id: `r${tools.length}`, name: 'read', arguments: { path: 'apps/api/main.py' } }] });
      assert.match(tools[0] ?? '', /UNIQUE_BODY_MARKER/);
      assert.match(tools[1] ?? '', /ALREADY_INSPECTED_UNCHANGED/);
      assert.equal((tools[1] ?? '').includes('UNIQUE_BODY_MARKER'), false);
      assert.match(tools[1] ?? '', /contentHash:/);
      assert.match(tools[2] ?? '', /ALREADY_INSPECTED_UNCHANGED/);
      return done('read once');
    } };
    const runtime = createLegacyAgentRuntime({ model });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Read the API.');
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.lifecycle?.duplicateReadSuppressions ?? 0) >= 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('compaction keeps phase, hashes, verification, and the task contract', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-compact-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'bulk.py'), `VALUE = "${'BULK_CONTEXT_MARKER '.repeat(80)}"\n`);
    await writeFile(path.join(root, '.deplai', 'contracts', 'api.openapi.json'), JSON.stringify({ paths: { '/health': { get: {} }, '/projects': { post: {} } } }));
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      const history = input.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
      if (step === 1) return turn({ toolCalls: [{ id: 'r', name: 'read', arguments: { path: 'apps/api/bulk.py' } }] });
      if (step === 2) {
        assert.match(system, /phase: implementing/);
        assert.match(system, /apps\/api\/main\.py/);
        assert.match(system, /ACCEPTANCE_KEEP/);
        assert.match(system, /VERIFICATION_PLAN_KEEP/);
        assert.match(system, /complete_task/);
        assert.match(system, /Working set:/);
        assert.match(system, /contentHash:/);
        assert.match(system, /OpenAPI contract:/);
        assert.equal(history.includes('BULK_CONTEXT_MARKER'), false);
        assert.match(history, /contentHash:/);
        assert.match(history, /implementing/);
        return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } }] });
      }
      return done('compacted');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      compactionBytes: 500,
      completion: {
        expectedArtifacts: ['apps/api/main.py'],
        acceptanceCriteria: ['ACCEPTANCE_KEEP'],
        verificationCommands: ['node --test'],
        verificationArgv: [['node', '--test']],
        verificationPlan: ['VERIFICATION_PLAN_KEEP'],
        contracts: ['.deplai/contracts/api.openapi.json'],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 8 }), {
      repositoryMap: {}, currentArchitecture: '', desiredArchitecture: '', userConstraints: [], runtimeManifest: '', apiMap: [], dbSchemaSummary: '', symbolSummaries: [], recentChanges: [], task: '', acceptance: ['ACCEPTANCE_KEEP'], logs: [], fileBodies: {}, verificationCommands: ['node --test'],
    }), 'OBJECTIVE_KEEP inspect the API.');
    assert.ok(step >= 2);
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.lifecycle?.compactionCount ?? 0) >= 1);
    assert.ok((result.lifecycle?.workingSetSize ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('compaction while API artifacts are missing keeps the contract read suppressed and asks for a write', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-compact-write-'));
  try {
    await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
    await writeFile(path.join(root, '.deplai', 'contracts', 'api.openapi.json'), `{"marker":"${'CONTRACT_BODY_MARKER '.repeat(700)}"}\n`);
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      const history = input.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
      const tools = input.messages.filter(message => message.role === 'tool').map(message => message.content);
      if (step === 1) return turn({ toolCalls: [{ id: 'r1', name: 'read', arguments: { path: '.deplai/contracts/api.openapi.json' } }] });
      if (step === 2) {
        assert.match(history, /Missing artifacts: apps\/api\/requirements\.txt, apps\/api\/main\.py, apps\/api\/test_api\.py/);
        assert.match(history, /Write them on this turn/);
        assert.equal(history.includes('CONTRACT_BODY_MARKER'), false);
        return turn({ toolCalls: [{ id: 'r2', name: 'read', arguments: { path: '.deplai/contracts/api.openapi.json' } }] });
      }
      if (step === 3) {
        assert.match(tools.join('\n'), /ALREADY_INSPECTED_UNCHANGED/);
        assert.equal(tools.some(item => item.includes('CONTRACT_BODY_MARKER')), false);
        return turn({ toolCalls: [
          { id: 'req', name: 'write', arguments: { path: 'apps/api/requirements.txt', content: 'fastapi>=0.110\n' } },
          { id: 'main', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } },
          { id: 'test', name: 'write', arguments: { path: 'apps/api/test_api.py', content: 'def test_projects():\n    assert True\n' } },
        ] });
      }
      assert.match(history, /VERIFICATION_PASSED/);
      return done('wrote the API after compaction');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      compactionBytes: 10_000,
      completion: {
        expectedArtifacts: ['apps/api/requirements.txt', 'apps/api/main.py', 'apps/api/test_api.py'],
        acceptanceCriteria: ['ACCEPTANCE_KEEP'],
        verificationCommands: ['node --test'],
        verificationArgv: [['node', '--test']],
        verificationPlan: ['pytest'],
        contracts: ['.deplai/contracts/api.openapi.json'],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, {
      maxIterations: 8,
      readPaths: ['apps/api', '.deplai/contracts'],
      writePaths: ['apps/api'],
    })), 'Write the API from the briefing.');
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.lifecycle?.compactionCount ?? 0) >= 1);
    assert.ok((result.lifecycle?.duplicateReadSuppressions ?? 0) >= 1);
    assert.equal(result.code, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('compaction keeps the body of an expected artifact the task already read so it can edit without rereading', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-compact-retain-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), `VALUE = "${'EDIT_TARGET_MARKER '.repeat(300)}"\n`);
    await writeFile(path.join(root, '.deplai', 'contracts', 'auth.json'), `{"marker":"${'CONTRACT_DROPPED_MARKER '.repeat(300)}"}\n`);
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      const history = input.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
      if (step === 1) return turn({ toolCalls: [
        { id: 'r1', name: 'read', arguments: { path: 'apps/api/main.py' } },
        { id: 'r2', name: 'read', arguments: { path: '.deplai/contracts/auth.json' } },
      ] });
      if (step === 2) {
        assert.match(history, /kept across context compaction/);
        assert.match(history, /--- apps\/api\/main\.py ---/);
        assert.match(history, /EDIT_TARGET_MARKER/);
        assert.equal(history.includes('CONTRACT_DROPPED_MARKER'), false);
        return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } }] });
      }
      return done('edited after compaction');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      compactionBytes: 4_000,
      completion: {
        expectedArtifacts: ['apps/api/main.py'],
        acceptanceCriteria: ['ACCEPTANCE_KEEP'],
        verificationCommands: ['node --test'],
        verificationArgv: [['node', '--test']],
        verificationPlan: ['pytest'],
        contracts: ['.deplai/contracts/auth.json'],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, {
      maxIterations: 8,
      readPaths: ['apps/api', '.deplai/contracts'],
      writePaths: ['apps/api'],
    })), 'Add session auth to the API.');
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.lifecycle?.compactionCount ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a task that keeps editing files that already exist is verified after two edit turns, not left to rewrite blind', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-edit-verify-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("backend")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), nodeTest);
    let step = 0;
    let verifiedBeforeThirdTurn = false;
    const model: AgentModel = { async complete(input) {
      step += 1;
      if (step <= 2) return turn({ toolCalls: [{ id: `w${step}`, name: 'write', arguments: { path: 'apps/api/main.py', content: `print("auth ${step}")\n` } }] });
      if (step === 3) verifiedBeforeThirdTurn = input.messages.some(message => message.content.includes('VERIFICATION_PASSED'));
      return done('auth added');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: {
        expectedArtifacts: ['apps/api/main.py'],
        acceptanceCriteria: ['sessions enforced'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { taskId: 'task-auth', role: 'auth-rbac-engineer' })), 'Add session auth to the existing API.');
    assert.equal(result.status, 'completed', result.text);
    assert.equal(verifiedBeforeThirdTurn, true);
    assert.ok((result.lifecycle?.automaticVerificationCount ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('FastAPI and Next.js tasks require real dependency and entry artifacts', () => {
  const plan = compileImplementationPlanFromRequest(REQUEST);
  const backend = plan.tasks.find(task => task.id === 'task-backend');
  const frontend = plan.tasks.find(task => task.id === 'task-frontend');
  assert.ok(backend && frontend);
  assert.deepEqual(backend.expected_artifacts, ['apps/api/requirements.txt', 'apps/api/main.py']);
  const auth = plan.tasks.find(task => task.id === 'task-auth');
  assert.equal(backend.verification_commands.some(command => command[0] === 'postgres-api'), false, 'session auth is wired by the auth task, which owns the authenticated write check');
  assert.ok(auth?.verification_commands.some(command => command[0] === 'postgres-api'));
  assert.deepEqual(frontend.expected_artifacts, ['apps/web/app/page.tsx', 'apps/web/app/layout.tsx', 'apps/web/package.json']);
  assert.equal(frontend.expected_artifacts.includes('apps/web/index.html'), false);
});

test('a production memory fallback fails PostgreSQL verification while a test double does not', { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-phase-memory-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, 'database'), { recursive: true });
    const fallback = [
      'import os',
      'class MemoryDatabase:',
      '    pass',
      'class PostgresDatabase:',
      '    def __init__(self, dsn):',
      '        self.dsn = dsn',
      'def get_db():',
      '    dsn = os.environ.get("DATABASE_URL")',
      '    if dsn:',
      '        return PostgresDatabase(dsn)',
      '    else:',
      '        return MemoryDatabase()',
      '',
    ].join('\n');
    const production = [
      'import os',
      'class PostgresDatabase:',
      '    def __init__(self, dsn):',
      '        self.dsn = dsn',
      'def get_db():',
      '    dsn = os.environ.get("DATABASE_URL")',
      '    if not dsn:',
      '        raise RuntimeError("DATABASE_URL is required")',
      '    return PostgresDatabase(dsn)',
      '',
    ].join('\n');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'db = MemoryDatabase()\n');
    await writeFile(path.join(root, 'database', 'schema.sql'), 'CREATE TABLE projects (id int primary key);\n');
    assert.match(productionPersistenceFallback('apps/api/main.py', fallback) ?? '', /in-memory database/);
    assert.equal(productionPersistenceFallback('apps/api/test_api.py', 'db = MemoryDatabase()\n'), null);
    assert.equal(productionPersistenceFallback('apps/api/main.py', production), null);
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), fallback);
    const rejected = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    assert.equal(rejected?.ok, false);
    assert.match(rejected?.summary ?? '', /in-memory database/);
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), production);
    const checked = await runTypedVerification(root, ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal);
    assert.notEqual(checked?.ok, true);
    if (checked?.disposition === 'unavailable') assert.match(checked.summary, /Docker is not available|Python is not available/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
