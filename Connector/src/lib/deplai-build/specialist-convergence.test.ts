import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { skillPromptReport } from './agent-context';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { createLegacyAgentRuntime } from './agent-runtime';
import { productionPersistenceFallback } from './persistence-policy';
import type { BuildScope } from './contracts';
import { compileImplementationPlanFromRequest, specialistBriefing } from './task-compiler';
import { executeBuildTask, resolveTaskExecutionPolicy } from './task-executor';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'e'.repeat(40);
const usage = { inputTokens: 8, outputTokens: 8, cachedTokens: 0 };
const FASTAPI_SECTIONS = [
  'repository-discovery',
  'implementation-playbook',
  'routers-and-dependencies',
  'models-and-validation',
  'database-sessions',
  'auth-dependencies',
  'errors-and-lifespan',
  'testing',
  'verification',
  'completion-criteria',
];

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary: string): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'backend-engineer', taskId: 'task-backend', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['apps/api'], writePaths: ['apps/api'], allowedTools: ['read', 'write', 'edit'],
    forbiddenTools: [], skills: [], maxIterations: 8, timeoutMs: 20_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

function planTasks() {
  const plan = compileImplementationPlanFromRequest(REQUEST);
  const backend = plan.tasks.find(task => task.id === 'task-backend');
  const database = plan.tasks.find(task => task.id === 'task-database');
  assert.ok(backend);
  assert.ok(database);
  return { plan, backend, database };
}

test('a large backend or database task keeps 16 iterations and 60 tools on retry', async () => {
  const { backend, database } = planTasks();
  for (const task of [backend, database]) {
    const first = resolveTaskExecutionPolicy(task, false);
    const retry = resolveTaskExecutionPolicy(task, true);
    assert.equal(first.complexity, 'large');
    assert.equal(first.policySource, 'task-complexity');
    assert.equal(first.maxIterations, 16);
    assert.equal(first.toolBudget, 60);
    assert.equal(first.timeoutMs, 600_000);
    assert.equal(first.tokenBudget, 200_000);
    assert.deepEqual(retry, first);
  }
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-budget-retry-'));
  try {
    const model: AgentModel = { async complete(input) {
      const rejected = input.messages.find(message => message.role === 'tool' && /COMPLETION_REJECTED|VERIFICATION_FAILED|VERIFICATION_UNAVAILABLE/.test(message.content));
      if (rejected) throw new Error(rejected.content.slice(0, 800));
      if (input.messages.some(message => message.role === 'tool' && message.content.startsWith('Updated'))) return done('api written');
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } }] });
    } };
    const result = await executeBuildTask({
      task: { ...backend, expected_artifacts: ['apps/api/main.py'], verification_commands: [['node', '--test']] },
      model,
      conversationId: 'conv-budget',
      buildSpecId: 'spec-budget',
      buildSpecVersion: 1,
      executionId: 'exec-budget',
      scope,
      revision,
      worktreeRoot: root,
      repair: true,
      briefing: specialistBriefing(backend, compileImplementationPlanFromRequest(REQUEST)),
    });
    assert.equal(result.status, 'completed', `${result.code ?? ''} ${result.text}`);
    assert.equal(result.trace.classifiedComplexity, 'large');
    assert.equal(result.trace.policySource, 'task-complexity');
    assert.equal(result.trace.resolvedMaxIterations, 16);
    assert.equal(result.trace.resolvedToolBudget, 60);
    assert.equal(result.trace.resolvedTimeoutMs, 600_000);
    assert.equal(result.trace.maxIterations, 16);
    assert.equal(result.trace.toolBudget, 60);
    assert.equal(result.trace.timeoutMs, 600_000);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the FastAPI backend task receives implementation sections from each required skill', async () => {
  const { plan, backend } = planTasks();
  const briefing = specialistBriefing(backend, plan);
  const report = await skillPromptReport(['fastapi', 'api-design', 'postgres'], {
    objective: [backend.objective, ...backend.expected_artifacts, ...backend.acceptance_criteria, ...backend.verification_commands.map(command => command.join(' ')), ...(backend.verification_plan ?? []), ...(backend.required_contracts ?? []), briefing].join('\n'),
    specialist: backend.specialist,
    architecture: 'backend: FastAPI\ndatabase: PostgreSQL',
    acceptance: backend.acceptance_criteria,
  });
  const fastapi = report.injections.find(item => item.id === 'fastapi');
  const api = report.injections.find(item => item.id === 'api-design');
  const postgres = report.injections.find(item => item.id === 'postgres');
  assert.equal(fastapi?.version, 2);
  assert.equal(api?.version, 2);
  assert.equal(postgres?.version, 2);
  for (const slug of FASTAPI_SECTIONS) assert.equal(fastapi?.included.includes(slug), true, slug);
  assert.equal(fastapi?.omitted.includes('background-work'), true);
  assert.match(report.text, /## Routers and dependencies/);
  assert.match(report.text, /## Models and validation/);
  assert.match(report.text, /## Database sessions/);
  assert.match(report.text, /## Auth dependencies/);
  assert.match(report.text, /## Errors and lifespan/);
  assert.match(report.text, /## Testing/);
  assert.match(report.text, /## Verification/);
  assert.match(report.text, /## Completion criteria/);
  assert.equal(api?.included.some(slug => ['resources-and-methods', 'validation-and-errors', 'auth-and-tenancy'].includes(slug)), true);
  assert.equal(postgres?.included.some(slug => ['schema-design', 'transactions', 'constraints'].includes(slug)), true);
  const largest = Math.max(...report.injections.map(item => item.chars));
  assert.ok(largest < 12_000, `one skill used ${largest} characters`);
  assert.ok(report.text.length <= 20_000);
  assert.match(briefing, /PostgreSQL is required production persistence/);
  assert.match(briefing, /Tests read TEST_DATABASE_URL only/);
  assert.match(briefing, /Do not read DATABASE_URL_TEST/);
  assert.match(report.text, /production adapter with `TEST_DATABASE_URL`/);
});

test('compaction keeps the task contract and the current task state', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-compact-contract-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'bulk.py'), `VALUE = "${'BULK_CONTEXT_MARKER '.repeat(80)}"\n`);
    let step = 0;
    const model: AgentModel = { async complete(input) {
      step += 1;
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      if (step === 1) return turn({ toolCalls: [{ id: 'r', name: 'read', arguments: { path: 'apps/api/bulk.py' } }] });
      if (step === 2) {
      assert.match(system, /OBJECTIVE_KEEP/);
      assert.match(system, /apps\/api\/main\.py/);
      assert.match(system, /\.deplai\/contracts\/api\.openapi\.json/);
      assert.match(system, /ACCEPTANCE_KEEP/);
      assert.match(system, /VERIFICATION_PLAN_KEEP/);
      assert.match(system, /verify_task/);
      assert.match(system, /complete_task/);
      assert.match(system, /Task state:/);
      assert.match(system, /remaining iterations:/);
      const compact = input.messages.filter(message => message.role === 'user').map(message => message.content).join('\n');
      assert.match(compact, /OBJECTIVE_KEEP/);
      assert.match(compact, /VERIFICATION_PLAN_KEEP/);
      assert.match(compact, /complete_task/);
      assert.equal(compact.includes('BULK_CONTEXT_MARKER'), false);
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } }] });
      }
      return done('kept');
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
        contracts: ['.deplai/contracts/api.openapi.json', '.deplai/contracts/database.json', '.deplai/contracts/auth.json'],
      },
    });
    const id = await runtime.createSession(manifest(root, { maxIterations: 4 }), {
      repositoryMap: {}, currentArchitecture: '', desiredArchitecture: '', userConstraints: [], runtimeManifest: '', apiMap: [], dbSchemaSummary: '', symbolSummaries: [], recentChanges: [], task: '', acceptance: ['ACCEPTANCE_KEEP'], logs: [], fileBodies: {}, verificationCommands: ['node --test'],
    });
    const result = await runtime.executeTask(id, 'OBJECTIVE_KEEP write the API and verify it.');
    assert.equal(result.status, 'completed', result.text);
    assert.ok((result.compactions?.length ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('repeated inspection after the artifacts exist is verified by the runtime', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-converge-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    let sawPassed = false;
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const names = (input.tools ?? []).map(tool => tool.name);
      const wroteMain = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/main.py'));
      const wroteTest = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/check.test.js'));
      if (!wroteMain || !wroteTest) {
        const calls = [];
        if (!wroteMain) calls.push({ id: 'main', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } });
        if (!wroteTest) calls.push({ id: 'test', name: 'write', arguments: { path: 'apps/api/check.test.js', content: "const test = require('node:test');\ntest('ok', () => {});\n" } });
        return turn({ toolCalls: calls });
      }
      if (blob.includes('VERIFICATION_PASSED')) {
        sawPassed = true;
        assert.equal(names.includes('grep'), false);
        assert.equal(names.includes('complete_task'), true);
        return done('verified');
      }
      return turn({ toolCalls: [{ id: 'again', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists', 'test exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const id = await runtime.createSession(manifest(root, { maxIterations: 8 }));
    const result = await runtime.executeTask(id, 'Implement the API and verify it.');
    assert.equal(sawPassed, true);
    assert.equal(result.lifecycle?.manualVerificationCount, 0);
    assert.ok((result.lifecycle?.automaticVerificationCount ?? 0) >= 1);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.verification?.some(record => record.state === 'passed'), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('verify_task reports a pytest adapter defect and complete_task waits for a passing rerun', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-pytest-repair-'));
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
    let sawFailure = false;
    let verifyPassed = false;
    const seen: string[] = [];
    const model: AgentModel = { async complete(input) {
      for (const message of input.messages) if (message.role === 'tool') seen.push(message.content.slice(0, 2_000));
      const blob = input.messages.map(message => message.content).join('\n');
      if (!sawFailure && blob.includes('VERIFICATION_FAILED')) {
        sawFailure = true;
        return turn({ toolCalls: [{ id: 'fix', name: 'edit', arguments: { path: 'apps/api/store.py', old: 'return self._one("INSERT", {"name": name}, fetch="one")', replacement: 'return self._one("INSERT", {"name": name})' } }] });
      }
      if (blob.includes('VERIFICATION_PASSED')) {
        verifyPassed = true;
        return done('adapter signature fixed');
      }
      return turn({ toolCalls: [{ id: 'v', name: 'verify_task', arguments: {} }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: {
        expectedArtifacts: ['apps/api/store.py', 'apps/api/test_api.py'],
        acceptanceCriteria: ['create project uses the adapter'],
        verificationCommands: ['python -m pytest apps/api/test_api.py'],
        verificationArgv: [['python', '-m', 'pytest', 'apps/api/test_api.py']],
      },
    });
    const id = await runtime.createSession(manifest(root, { maxIterations: 6 }));
    const result = await runtime.executeTask(id, 'Verify the database adapter and repair it.');
    const detail = `${result.status} ${result.code ?? ''} ${result.text}\n${seen.join('\n---\n')}`;
    assert.equal(sawFailure, true, detail);
    assert.match(detail, /fetch|TypeError|unexpected keyword/i);
    assert.equal(verifyPassed, true, detail);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.verification?.every(record => record.state === 'passed'), true);
    assert.ok((result.verification?.[0]?.rerunCount ?? 0) >= 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a production memory fallback is distinct from a test double', () => {
  const production = [
    'def get_db():',
    '    dsn = os.environ.get("DATABASE_URL")',
    '    if dsn:',
    '        return PostgresDatabase(dsn)',
    '    else:',
    '        return MemoryDatabase()',
  ].join('\n');
  const tests = 'db = MemoryDatabase()\napp.dependency_overrides[get_db] = lambda: db\n';
  assert.match(productionPersistenceFallback('apps/api/main.py', production) ?? '', /in-memory database/);
  assert.equal(productionPersistenceFallback('apps/api/test_api.py', tests), null);
  assert.equal(productionPersistenceFallback('apps/api/store.py', 'class PostgresDatabase:\n    def create_project(self, name):\n        return self._one("INSERT", {"name": name})\n'), null);
});
