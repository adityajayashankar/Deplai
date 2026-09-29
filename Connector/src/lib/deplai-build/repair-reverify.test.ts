import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { createLegacyAgentRuntime } from './agent-runtime';
import type { BuildScope } from './contracts';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'a'.repeat(40);
const usage = { inputTokens: 4, outputTokens: 4, cachedTokens: 0 };

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary = 'finished'): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'backend-engineer', taskId: 'task-backend', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['apps/api'], writePaths: ['apps/api'], allowedTools: ['read', 'write', 'edit', 'grep'],
    forbiddenTools: [], skills: [], maxIterations: 6, timeoutMs: 30_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

const failingTest = [
  "const test = require('node:test');",
  "test('api', () => { throw new Error('MISSING_DEPENDENCY_MARKER'); });",
  '',
].join('\n');

const passingTest = [
  "const test = require('node:test');",
  "test('api', () => {});",
  '',
].join('\n');

test('a material repair turn is verified before the next model turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-now-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      if (calls === 1) {
        assert.match(blob, /VERIFICATION_FAILED/);
        assert.match(blob, /MISSING_DEPENDENCY_MARKER/);
        return turn({ toolCalls: [{ id: 'fix', name: 'write', arguments: { path: 'apps/api/check.test.js', content: passingTest } }] });
      }
      assert.equal(calls, 2);
      assert.match(blob, /VERIFICATION_PASSED/);
      return done('reverified immediately');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Repair the API.');
    assert.equal(result.status, 'completed', result.text);
    assert.equal(calls, 2);
    assert.ok((result.lifecycle?.automaticVerificationCount ?? 0) >= 2);
    assert.equal(result.lifecycle?.manualVerificationCount, 0);
    assert.ok((result.lifecycle?.verificationRunCount ?? 0) >= 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('several edits in one repair turn cause one verification', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-batch-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    const counter = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.appendFileSync(path.join(__dirname, 'runs.txt'), '1');",
      "const test = require('node:test');",
      "test('api', () => {",
      "  const source = fs.readFileSync(path.join(__dirname, 'main.py'), 'utf8');",
      "  if (!source.includes('FIXED')) throw new Error('still broken');",
      "});",
      '',
    ].join('\n');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), counter);
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      const edited = input.messages.some(message => message.role === 'tool' && message.content.includes('Updated apps/api/main.py'));
      if (!edited) {
        assert.match(blob, /VERIFICATION_FAILED/);
        return turn({ toolCalls: [
          { id: 'req', name: 'write', arguments: { path: 'apps/api/requirements.txt', content: 'fastapi\nhttpx\n' } },
          { id: 'main', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("FIXED")\n' } },
          { id: 'test', name: 'write', arguments: { path: 'apps/api/check.test.js', content: counter } },
        ] });
      }
      assert.match(blob, /VERIFICATION_PASSED/);
      return done('one batch verified');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/requirements.txt', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root)), 'Repair the API.');
    assert.equal(result.status, 'completed', result.text);
    assert.equal(await readFile(path.join(root, 'apps', 'api', 'runs.txt'), 'utf8'), '11');
    assert.equal(result.lifecycle?.automaticVerificationCount, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a repair turn that only reads does not rerun the same verification', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-read-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const failures = input.messages.filter(message => message.role === 'user' && message.content.includes('CURRENT VERIFICATION FAILURES'));
      assert.equal(failures.length, 1);
      if (calls === 1) return turn({ toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
      assert.match(input.messages.map(message => message.content).join('\n'), /REPAIR_BATCH_UNCHANGED/);
      return turn({ toolCalls: [{ id: 'grep', name: 'grep', arguments: { path: 'apps/api', query: 'print' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 2 })), 'Inspect the failure.');
    assert.equal(result.code, 'ITERATION_LIMIT');
    assert.equal(result.lifecycle?.automaticVerificationCount, 1);
    assert.equal(calls, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a second no-edit repair turn requires a decision and a third no-edit stops', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-decision-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      if (calls === 2) assert.match(blob, /REPAIR_BATCH_UNCHANGED/);
      if (calls === 3) assert.match(blob, /REPAIR_DECISION_REQUIRED/);
      return turn({ toolCalls: [{ id: `read-${calls}`, name: 'read', arguments: { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 8 })), 'Inspect the failure.');
    assert.equal(result.code, 'REPAIR_DECISION_REQUIRED');
    assert.equal(calls, 3);
    assert.equal(await readFile(path.join(root, 'apps', 'api', 'main.py'), 'utf8'), 'print("api")\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('invalid verification evidence stops repair without editing generated files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-invalid-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      if (!blob.includes('REPAIR_DECISION_REQUIRED')) return turn({ toolCalls: [{ id: `read-${calls}`, name: 'read', arguments: { path: 'apps/api/main.py' } }] });
      return turn({ toolCalls: [{ id: 'invalid', name: 'complete_task', arguments: { summary: 'The verifier request does not match the published schema.', verificationEvidence: ['VERIFICATION_EVIDENCE_INVALID'] } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 8 })), 'Inspect the failure.');
    assert.equal(result.code, 'VERIFICATION_EVIDENCE_INVALID');
    assert.equal(calls, 3);
    assert.equal(await readFile(path.join(root, 'apps', 'api', 'main.py'), 'utf8'), 'print("api")\n');
    assert.match(await readFile(path.join(root, 'apps', 'api', 'check.test.js'), 'utf8'), /MISSING_DEPENDENCY_MARKER/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the repair decision gets one bounded final turn with targeted read, edit, and the verifier report tool', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-final-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const tools = (input.tools ?? []).map(tool => tool.name).sort();
      if (calls <= 2) return turn({ toolCalls: [{ id: `read-${calls}`, name: 'grep', arguments: { path: 'apps/api', query: `marker-${calls}` } }] });
      if (calls === 3) {
        assert.deepEqual(tools, ['edit', 'grep', 'read', 'report_verification_issue', 'write']);
        const decision = input.messages.filter(message => message.role === 'user' && message.content.startsWith('REPAIR_DECISION_REQUIRED')).at(-1)?.content ?? '';
        assert.match(decision, /final repair decision turn/);
        assert.match(decision, /--- apps\/api\/check\.test\.js \(contentHash: [0-9a-f]{12}\)/);
        assert.match(decision, /MISSING_DEPENDENCY_MARKER/);
        return turn({ toolCalls: [
          { id: 'look', name: 'read', arguments: { path: 'apps/api/main.py' } },
          { id: 'shell', name: 'shell', arguments: { argv: ['node', '--test'] } },
          { id: 'fix', name: 'write', arguments: { path: 'apps/api/check.test.js', content: passingTest } },
        ] });
      }
      assert.match(input.messages.map(message => message.content).join('\n'), /VERIFICATION_PASSED/);
      assert.equal(tools.includes('report_verification_issue'), false);
      return done('fixed in the decision turn');
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 16, allowedTools: ['read', 'write', 'edit', 'grep', 'shell'] })), 'Repair the API.');
    assert.equal(result.status, 'completed', result.text);
    assert.equal(calls, 4);
    assert.ok(result.progressObservations?.some(item => item.tool === 'shell' && item.result === 'READ_DENIED'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('report_verification_issue stops repair only when it quotes the current verifier output', async () => {
  for (const [evidence, code] of [['MISSING_DEPENDENCY_MARKER', 'VERIFICATION_EVIDENCE_INVALID'], ['the verifier invented this text', 'REPAIR_DECISION_REQUIRED']] as const) {
    const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-report-'));
    try {
      await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
      await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
      await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
      let calls = 0;
      const model: AgentModel = { async complete() {
        calls += 1;
        if (calls <= 2) return turn({ toolCalls: [{ id: `read-${calls}`, name: 'read', arguments: { path: 'apps/api/main.py' } }] });
        return turn({ toolCalls: [{ id: 'report', name: 'report_verification_issue', arguments: { runner: 'node-test', evidence, reason: 'The check asserts behavior outside this task.' } }] });
      } };
      const runtime = createLegacyAgentRuntime({
        model,
        resumeExisting: true,
        completion: {
          expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
          acceptanceCriteria: ['api exists'],
          verificationCommands: ['node --test apps/api/check.test.js'],
          verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
        },
      });
      const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 16 })), 'Repair the API.');
      assert.equal(result.code, code, result.text);
      assert.equal(calls, 3);
      assert.match(await readFile(path.join(root, 'apps', 'api', 'check.test.js'), 'utf8'), /MISSING_DEPENDENCY_MARKER/);
      if (code === 'VERIFICATION_EVIDENCE_INVALID') assert.match(result.text, /Evidence: "MISSING_DEPENDENCY_MARKER"/);
      else assert.match(result.text, /not a quote of the current node-test output/);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('a read-only repair loop stops after the decision turn instead of running to the iteration limit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-loop-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete() {
      calls += 1;
      return turn({ toolCalls: [
        { id: `grep-${calls}`, name: 'grep', arguments: { path: 'apps/api', query: `symbol_${calls}` } },
        { id: `read-${calls}`, name: 'read', arguments: { path: calls % 2 ? 'apps/api/main.py' : 'apps/api/check.test.js' } },
      ] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 16, toolBudget: 60 })), 'Repair the API.');
    assert.equal(result.code, 'REPAIR_DECISION_REQUIRED');
    assert.equal(calls, 3);
    assert.ok((result.budget?.iterationsUsed ?? 99) <= 3);
    assert.match(result.text, /final repair decision turn made no edit/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('after compaction a re-read returns file content and the current failure is restated', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-compact-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), `print("api")\n# ${'padding '.repeat(200)}\n`);
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const blob = input.messages.map(message => message.content).join('\n');
      assert.match(blob, /CURRENT VERIFICATION FAILURES[\s\S]*MISSING_DEPENDENCY_MARKER/);
      return turn({ toolCalls: [{ id: `read-${calls}`, name: 'read', arguments: { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      compactionBytes: 1_500,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 2 })), 'Repair the API.');
    assert.equal(calls, 2);
    assert.ok((result.lifecycle?.compactionCount ?? 0) >= 1);
    assert.equal(result.lifecycle?.duplicateReadSuppressions, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a noisy failing runner does not hide the missing-symbol evidence of another runner', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-evidence-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'symbol.test.js'), "const test = require('node:test');\ntest('fixture', () => { throw new Error(\"AttributeError: module 'main' has no attribute 'get_conn_url'\"); });\n");
    await writeFile(path.join(root, 'apps', 'api', 'noise.test.js'), `const test = require('node:test');\ntest('noise', () => { console.log('${'request_body filler '.repeat(300)}'); throw new Error('NOISY_RUNNER_FAILED'); });\n`);
    let seen = '';
    const model: AgentModel = { async complete(input) {
      seen = input.messages.filter(message => message.content.includes('CURRENT VERIFICATION FAILURES')).at(-1)?.content ?? '';
      return turn({ toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/symbol.test.js', 'apps/api/noise.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/symbol.test.js', 'node --test apps/api/noise.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/symbol.test.js'], ['node', '--test', 'apps/api/noise.test.js']],
      },
    });
    await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 1 })), 'Repair the API.');
    assert.match(seen, /module 'main' has no attribute 'get_conn_url'/);
    assert.match(seen, /node --test apps\/api\/noise\.test\.js:/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a new verification failure replaces the active failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-replace-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), failingTest);
    const authFailure = "const test = require('node:test');\ntest('auth', () => { throw new Error('AUTH_ASSERTION_MARKER'); });\n";
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const system = input.messages.find(message => message.role === 'system')?.content ?? '';
      const current = input.messages.filter(message => message.content.includes('CURRENT VERIFICATION FAILURES'));
      if (calls === 1) {
        assert.match(current.at(-1)?.content ?? '', /MISSING_DEPENDENCY_MARKER/);
        return turn({ toolCalls: [{ id: 'fix', name: 'write', arguments: { path: 'apps/api/check.test.js', content: authFailure } }] });
      }
      const latest = current.at(-1)?.content ?? '';
      assert.match(latest, /AUTH_ASSERTION_MARKER/);
      assert.equal(latest.includes('MISSING_DEPENDENCY_MARKER'), false);
      assert.match(latest, /verificationRunId: verify-2/);
      assert.match(system, /CURRENT VERIFICATION FAILURES:[\s\S]*AUTH_ASSERTION_MARKER/);
      assert.equal(/CURRENT VERIFICATION FAILURES:[^\n]*MISSING_DEPENDENCY_MARKER/.test(system), false);
      return turn({ toolCalls: [{ id: 'read', name: 'read', arguments: { path: 'apps/api/main.py' } }] });
    } };
    const runtime = createLegacyAgentRuntime({
      model,
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { maxIterations: 2 })), 'Repair the failure.');
    assert.equal(calls, 2);
    const epochs = result.lifecycle?.repairEpochs ?? [];
    assert.ok(epochs.length >= 2);
    assert.equal(epochs[0]?.closed, true);
    assert.equal(epochs[0]?.sourceVerificationId, 'verify-1');
    assert.ok((epochs[0]?.modelTurns ?? 0) >= 1);
    assert.ok(epochs[0]?.filesChanged.includes('apps/api/check.test.js'));
    assert.equal(epochs[1]?.sourceVerificationId, 'verify-2');
    assert.equal(result.status, 'failed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancelling verification does not finalize the specialist', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-cancel-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'print("api")\n');
    await writeFile(path.join(root, 'apps', 'api', 'check.test.js'), "const test = require('node:test');\ntest('slow', async () => { await new Promise(resolve => setTimeout(resolve, 20000)); });\n");
    const runtime = createLegacyAgentRuntime({
      model: { async complete() { return done('should not run'); } },
      resumeExisting: true,
      completion: {
        expectedArtifacts: ['apps/api/main.py', 'apps/api/check.test.js'],
        acceptanceCriteria: ['api exists'],
        verificationCommands: ['node --test apps/api/check.test.js'],
        verificationArgv: [['node', '--test', 'apps/api/check.test.js']],
      },
    });
    const id = await runtime.createSession(manifest(root, { timeoutMs: 30_000 }));
    const pending = runtime.executeTask(id, 'Verify the API.');
    await new Promise(resolve => setTimeout(resolve, 150));
    await runtime.cancel(id);
    const result = await pending;
    assert.equal(result.status, 'cancelled');
    assert.equal(result.lifecycle?.phaseTransitions.includes('finalizing'), false);
    assert.notEqual(result.lifecycle?.phaseTransitions.at(-1), 'completed');
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(root, { recursive: true, force: true });
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
  }
});
