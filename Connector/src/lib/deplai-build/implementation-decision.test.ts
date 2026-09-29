import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { createLegacyAgentRuntime } from './agent-runtime';
import type { BuildScope } from './contracts';
import { compileImplementationPlanFromRequest } from './task-compiler';
import { executeBuildTask } from './task-executor';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'b'.repeat(40);
const usage = { inputTokens: 4, outputTokens: 4, cachedTokens: 0 };
const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const ARTIFACTS = ['apps/api/requirements.txt', 'apps/api/main.py', 'apps/api/test_api.py'] as const;
const QUOTE = 'CONTRACT_BLOCKS_TEST_ARTIFACT: the OpenAPI document does not define this test file.';

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary = 'finished'): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'backend-engineer', taskId: 'task-backend', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['apps/api', '.deplai/contracts'], writePaths: ['apps/api'], allowedTools: ['read', 'grep', 'write', 'edit'],
    forbiddenTools: [], skills: [], maxIterations: 12, timeoutMs: 30_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

function completion() {
  return {
    expectedArtifacts: [...ARTIFACTS],
    acceptanceCriteria: ['projects persist'],
    verificationCommands: ['node --test'],
    verificationArgv: [['node', '--test']],
    verificationPlan: ['pytest'],
    contracts: ['.deplai/contracts/api.openapi.json'],
  };
}

function names(input: { tools?: Array<{ name: string }> }) {
  return (input.tools ?? []).map(tool => tool.name);
}

async function seedApi(root: string, files: Record<string, string>) {
  await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
  await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
  await writeFile(path.join(root, '.deplai', 'contracts', 'api.openapi.json'), JSON.stringify({ info: { description: QUOTE }, paths: {} }));
  for (const [relative, content] of Object.entries(files)) {
    await writeFile(path.join(root, ...relative.split('/')), content);
  }
}

test('a missing test file is checked, then a bounded decision writes it and verification runs immediately', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-impl-missing-'));
  try {
    await seedApi(root, {});
    let sawChecklist = false;
    let sawDecision = false;
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      const wroteRuntime = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/requirements.txt'));
      const wroteTest = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/test_api.py'));
      if (!wroteRuntime) {
        return turn({ toolCalls: [
          { id: 'req', name: 'write', arguments: { path: 'apps/api/requirements.txt', content: 'fastapi>=0.110\n' } },
          { id: 'main', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } },
        ] });
      }
      if (!blob.includes('IMPLEMENTATION_DECISION_REQUIRED')) {
        sawChecklist = true;
        assert.match(system, /✓ apps\/api\/main\.py/);
        assert.match(system, /✓ apps\/api\/requirements\.txt/);
        assert.match(system, /✗ apps\/api\/test_api\.py/);
        assert.match(system, /BLOCKED — required artifact missing/);
        assert.match(system, /test_api\.py is an expected artifact and is absent/);
        assert.match(system, /verification plan: pytest/);
        assert.match(system, /Create apps\/api\/test_api\.py/);
        return turn({ toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
      }
      if (!wroteTest) {
        sawDecision = true;
        assert.match(blob, /final implementation decision turn/);
        assert.equal(names(input).includes('report_implementation_issue'), true);
        assert.equal(names(input).includes('find'), false);
        assert.equal(names(input).includes('list'), false);
        return turn({ toolCalls: [{ id: 'test', name: 'write', arguments: { path: 'apps/api/test_api.py', content: 'def test_projects():\n    assert True\n' } }] });
      }
      assert.match(blob, /VERIFICATION_PASSED/);
      assert.match(system, /phase: finalizing/);
      assert.equal(system.includes('phase: implementing'), false);
      return done('tests added');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: completion() });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Implement the API.');
    assert.equal(sawChecklist, true);
    assert.equal(sawDecision, true);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.implementationDecisionCount, 1);
    assert.equal(result.lifecycle?.implementationNoEditTurns, 2);
    assert.equal(result.lifecycle?.artifactSetCompleteAtTurn, 4);
    assert.equal(result.lifecycle?.turnFirstVerification, 4);
    assert.deepEqual(result.lifecycle?.expectedArtifacts, [...ARTIFACTS]);
    assert.equal(result.lifecycle?.missingArtifactsByTurn.some(item => item.missing.includes('apps/api/test_api.py') && !item.missing.includes('apps/api/main.py')), true);
    assert.ok(result.lifecycle?.phaseTransitions.includes('verifying'));
    assert.ok((result.lifecycle?.automaticVerificationCount ?? 0) >= 1);
    assert.equal(result.verification?.every(record => record.state === 'passed'), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('writing the final expected artifact verifies before another implementing turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-impl-final-'));
  try {
    await seedApi(root, {
      'apps/api/requirements.txt': 'fastapi>=0.110\n',
      'apps/api/main.py': 'print("api")\n',
    });
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      if (calls === 1) {
        assert.match(system, /✗ apps\/api\/test_api\.py/);
        assert.match(system, /BLOCKED — required artifact missing/);
        assert.equal(blob.includes('VERIFICATION_PASSED'), false);
        return turn({ toolCalls: [{ id: 'test', name: 'write', arguments: { path: 'apps/api/test_api.py', content: 'def test_projects():\n    assert True\n' } }] });
      }
      assert.equal(calls, 2);
      assert.match(blob, /VERIFICATION_PASSED/);
      assert.match(system, /phase: finalizing/);
      assert.equal(blob.includes('IMPLEMENTATION_DECISION_REQUIRED'), false);
      return done('verified on the artifact transition');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: completion() });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Finish the API tests.');
    assert.equal(calls, 2);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.turnFirstVerification, 1);
    assert.equal(result.lifecycle?.artifactSetCompleteAtTurn, 1);
    assert.equal(result.lifecycle?.implementationDecisionCount, 0);
    assert.ok(result.lifecycle?.phaseTransitions.indexOf('verifying') < (result.lifecycle?.phaseTransitions.indexOf('finalizing') ?? -1));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a retry with every expected artifact verifies before asking the model to rebuild', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-impl-retry-'));
  try {
    await seedApi(root, {
      'apps/api/requirements.txt': 'fastapi>=0.110\n',
      'apps/api/main.py': 'print("api")\n',
      'apps/api/test_api.py': 'def test_projects():\n    assert True\n',
    });
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      assert.match(blob, /EXISTING IMPLEMENTATION PRESERVED/);
      assert.match(blob, /VERIFICATION_PASSED/);
      assert.match(system, /phase: finalizing/);
      assert.equal(blob.includes('BLOCKED — required artifact missing'), false);
      assert.equal(names(input).includes('write'), false);
      return done('kept the existing API');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: completion(), resumeExisting: true, resumeFailure: 'AGENT_NON_PROGRESS' });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Continue the API.');
    assert.equal(calls, 1);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.turnFirstVerification, 0);
    assert.equal(result.lifecycle?.artifactSetCompleteAtTurn, 0);
    assert.equal(result.lifecycle?.automaticVerificationCount, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a vague implementation issue is rejected and a quoted contract blocks without completing', async () => {
  const vagueRoot = await mkdtemp(path.join(tmpdir(), 'deplai-impl-vague-'));
  const blockedRoot = await mkdtemp(path.join(tmpdir(), 'deplai-impl-blocked-'));
  try {
    await seedApi(vagueRoot, { 'apps/api/requirements.txt': 'fastapi>=0.110\n', 'apps/api/main.py': 'print("api")\n' });
    const vagueModel: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      if (!blob.includes('IMPLEMENTATION_DECISION_REQUIRED')) return turn({ toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
      return turn({ toolCalls: [{ id: 'issue', name: 'report_implementation_issue', arguments: {
        artifact: 'apps/api/test_api.py',
        classification: 'other-evidence-backed',
        evidence: 'I cannot create this artifact without more information.',
        blockingContract: '.deplai/contracts/api.openapi.json',
      } }] });
    } };
    const vagueRuntime = createLegacyAgentRuntime({ model: vagueModel, completion: completion() });
    const vague = await vagueRuntime.executeTask(await vagueRuntime.createSession(manifest(vagueRoot)), 'Implement the API.');
    assert.equal(vague.code, 'IMPLEMENTATION_DECISION_REQUIRED');
    assert.match(vague.text, /not a quote/);
    assert.equal(vague.lifecycle?.implementationIssueReports.length, 0);
    await assert.rejects(access(path.join(vagueRoot, 'apps', 'api', 'test_api.py')));

    await seedApi(blockedRoot, { 'apps/api/requirements.txt': 'fastapi>=0.110\n' });
    const plan = compileImplementationPlanFromRequest(REQUEST);
    const backend = plan.tasks.find(task => task.id === 'task-backend');
    assert.ok(backend);
    assert.deepEqual(backend.expected_artifacts, ['apps/api/requirements.txt', 'apps/api/main.py']);
    const blockedModel: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      if (!blob.includes('IMPLEMENTATION_DECISION_REQUIRED')) {
        assert.match(system, /✗ apps\/api\/main\.py/);
        return turn({ toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'apps/api/requirements.txt' } }] });
      }
      assert.equal(names(input).includes('report_implementation_issue'), true);
      return turn({ toolCalls: [{ id: 'issue', name: 'report_implementation_issue', arguments: {
        artifact: 'apps/api/main.py',
        classification: 'contract-insufficient',
        evidence: QUOTE,
        blockingContract: '.deplai/contracts/api.openapi.json',
      } }] });
    } };
    const blocked = await executeBuildTask({
      task: backend,
      model: blockedModel,
      conversationId: 'conv-blocked',
      buildSpecId: 'spec-blocked',
      buildSpecVersion: 1,
      executionId: 'exec-blocked',
      scope,
      revision,
      worktreeRoot: blockedRoot,
    });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.code, 'IMPLEMENTATION_BLOCKED');
    assert.equal(blocked.trace.status, 'blocked');
    assert.equal(blocked.trace.lifecycle?.implementationIssueReports[0]?.classification, 'contract-insufficient');
    assert.equal(blocked.trace.lifecycle?.implementationIssueReports[0]?.artifact, 'apps/api/main.py');
    assert.match(blocked.text, /IMPLEMENTATION_BLOCKED/);
    assert.match(blocked.text, /does not complete the task/);
    await assert.rejects(access(path.join(blockedRoot, 'apps', 'api', 'main.py')));
  } finally {
    await rm(vagueRoot, { recursive: true, force: true });
    await rm(blockedRoot, { recursive: true, force: true });
  }
});

test('repeated implementation reads stop at the decision instead of a long discovery loop', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-impl-loop-'));
  try {
    await seedApi(root, { 'apps/api/requirements.txt': 'fastapi>=0.110\n', 'apps/api/main.py': 'print("api")\n' });
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      if (calls === 1) {
        assert.match(system, /✗ apps\/api\/test_api\.py/);
        assert.match(system, /BLOCKED — required artifact missing/);
      }
      const tool = calls % 2 === 0 ? 'grep' : 'read';
      return turn({ toolCalls: [{ id: `d${calls}`, name: tool, arguments: tool === 'grep' ? { path: 'apps/api', query: 'print' } : { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: completion() });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 12 })), 'Keep looking.');
    assert.equal(result.code, 'IMPLEMENTATION_DECISION_REQUIRED');
    assert.notEqual(result.code, 'AGENT_NON_PROGRESS');
    assert.ok((result.budget?.iterationsUsed ?? 99) <= 4);
    assert.ok(calls < 10);
    assert.equal(result.lifecycle?.automaticVerificationCount, 0);
    assert.equal(result.verification?.every(record => record.state === 'pending'), true);
    assert.equal(result.lifecycle?.implementationDecisionCount, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
