import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getProviderDefinition } from '../ai-platform/providers/definitions';
import { OpenAICompatibleAdapter } from '../ai-platform/providers/openai-compatible';
import { AiPlatformError } from '../ai-platform/errors';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { createLegacyAgentRuntime, LENGTH_CONTINUATION_MESSAGE } from './agent-runtime';
import type { BuildScope } from './contracts';
import { executeBuildTask } from './task-executor';
import type { BuildTask } from './task-graph';
import { buildVerificationRecords, verificationBlockReason } from './verification-state';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'c'.repeat(40);
const usage = { inputTokens: 10, outputTokens: 10, cachedTokens: 0 };
const FAILING_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('required', () => { assert.equal(1, 2); });\n";
const PASSING_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('required', () => { assert.equal(1, 1); });\n";

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'database-architect', taskId: 'task-schema', model: 'glm/glm-5.3', scope, worktreeRoot: root, revision,
    readPaths: ['database'], writePaths: ['database'], allowedTools: ['read', 'write', 'edit'],
    forbiddenTools: [], skills: [], maxIterations: 6, timeoutMs: 20_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function done(summary: string): AgentModelTurn {
  return turn({ toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function requirements(argv: string[][], policy?: 'forbid' | 'allow' | 'browser-only') {
  return {
    expectedArtifacts: ['database/schema.sql'],
    acceptanceCriteria: ['schema exists'],
    verificationCommands: argv.map(command => command.join(' ')),
    verificationArgv: argv,
    verificationSkipPolicy: policy,
  };
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-verify-'));
  await mkdir(path.join(root, 'database'), { recursive: true });
  await writeFile(path.join(root, 'database', 'schema.sql'), 'create table projects (id bigint primary key);\n');
  return root;
}

test('pending verification is not a pass', () => {
  const pending = buildVerificationRecords({ verificationArgv: [['node', '--test']] });
  assert.equal(pending[0]?.state, 'pending');
  assert.equal(pending[0]?.rerunCount, 0);
  assert.equal(verificationBlockReason(pending, 'g0'), 'pending');
  pending[0].state = 'passed';
  pending[0].revision = 'g0';
  assert.equal(verificationBlockReason(pending, 'g1'), 'stale');
  assert.equal(verificationBlockReason(buildVerificationRecords({ verificationCommands: [] }), 'g0'), null);
  const skipped = buildVerificationRecords({ verificationArgv: [['npx', 'playwright', 'test']], verificationSkipPolicy: 'forbid' });
  skipped[0].state = 'skipped';
  skipped[0].revision = 'g0';
  assert.equal(verificationBlockReason(skipped, 'g0'), 'skipped');
  skipped[0].skipAllowed = true;
  skipped[0].skipReason = 'Browser runner is unavailable for this task.';
  assert.equal(verificationBlockReason(skipped, 'g0'), null);
});

test('complete_task does not succeed while required verification has never run', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), FAILING_TEST);
    let observed = '';
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      const failure = input.messages.find(message => message.role === 'tool' && message.content.includes('VERIFICATION_FAILED'));
      if (failure) {
        observed = failure.content;
        return turn({ text: 'repair later', finishReason: 'stop' });
      }
      return done('artifact exists');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: requirements([['node', '--test']]) });
    const id = await runtime.createSession(manifest(root, { maxIterations: 3 }));
    const result = await runtime.executeTask(id, 'Finish the schema.');
    const body = JSON.parse(observed) as { ok: boolean; code: string; verification: { command: string[]; exitCode: number; summary: string } };
    assert.notEqual(result.status, 'completed');
    assert.equal(body.ok, false);
    assert.equal(body.code, 'VERIFICATION_FAILED');
    assert.deepEqual(body.verification.command, ['node', '--test']);
    assert.equal(body.verification.exitCode, 1);
    assert.ok(body.verification.summary.length > 0);
    assert.ok(body.verification.summary.length <= 1_200);
    assert.equal(result.verification?.[0]?.state, 'failed');
    assert.equal(result.verification?.[0]?.rerunCount, 1);
    assert.ok(result.completionRejectionReasons?.includes('failed_verification'));
    assert.ok(calls >= 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('complete_task auto-runs verification and completes only after it passes', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    let calls = 0;
    const model: AgentModel = { async complete() { calls += 1; return done('schema checked'); } };
    const runtime = createLegacyAgentRuntime({ model, completion: requirements([['node', '--test']]) });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Finish the schema.');
    assert.equal(result.status, 'completed', result.text);
    assert.equal(calls, 1);
    assert.equal(result.verification?.[0]?.state, 'passed');
    assert.equal(result.verification?.[0]?.exitCode, 0);
    assert.equal(result.verification?.[0]?.rerunCount, 1);
    assert.match(result.verification?.[0]?.summary ?? '', /exit 0/);
    assert.equal(result.completionRejectionReasons?.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a failed verification can be repaired and then rerun to completion', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), FAILING_TEST);
    let phase: 'claim' | 'repair' = 'claim';
    const model: AgentModel = { async complete(input) {
      const blob = input.messages.map(message => message.content).join('\n');
      if (phase === 'claim' && blob.includes('VERIFICATION_FAILED')) {
        phase = 'repair';
        return turn({ toolCalls: [{ id: 'edit', name: 'edit', arguments: { path: 'database/check.test.js', old: 'assert.equal(1, 2)', replacement: 'assert.equal(1, 1)' } }] });
      }
      if (phase === 'repair' && blob.includes('Updated database/check.test.js')) return done('tests repaired');
      return done('claimed');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: requirements([['node', '--test']]) });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Finish the schema.');
    assert.equal(result.status, 'completed', result.code);
    assert.equal(result.verification?.[0]?.state, 'passed');
    assert.equal(result.verification?.[0]?.exitCode, 0);
    assert.equal(result.verification?.[0]?.rerunCount, 2);
    assert.ok(result.completionRejectionReasons?.includes('failed_verification'));
    assert.ok((result.staleInvalidations ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a passed verification becomes stale after a later file change and must rerun', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    let calls = 0;
    const model: AgentModel = { async complete() {
      calls += 1;
      if (calls === 1) return turn({ toolCalls: [{ id: 'w1', name: 'write', arguments: { path: 'database/note.txt', content: 'revision A\n' } }] });
      if (calls === 2) return done('checked at A');
      if (calls === 3) return turn({ toolCalls: [{ id: 'w2', name: 'write', arguments: { path: 'database/note.txt', content: 'revision B\n' } }] });
      return done('checked at B');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: requirements([['node', '--test']]) });
    const id = await runtime.createSession(manifest(root));
    const first = await runtime.executeTask(id, 'Check the schema.');
    const second = await runtime.followUp(id, 'Change the note and check again.');
    assert.equal(first.status, 'completed');
    assert.equal(first.verification?.[0]?.state, 'passed');
    assert.equal(first.verification?.[0]?.rerunCount, 1);
    assert.equal(second.status, 'completed', second.code);
    assert.equal(second.verification?.[0]?.state, 'passed');
    assert.equal(second.verification?.[0]?.rerunCount, 2);
    assert.notEqual(second.verification?.[0]?.revision, first.verification?.[0]?.revision);
    assert.ok((second.staleInvalidations ?? 0) >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a task with no verification commands is not blocked by verification state', async () => {
  const root = await workspace();
  try {
    let calls = 0;
    const model: AgentModel = { async complete() { calls += 1; return done('schema only'); } };
    const runtime = createLegacyAgentRuntime({
      model,
      completion: { expectedArtifacts: ['database/schema.sql'], acceptanceCriteria: ['schema exists'], verificationCommands: [] },
    });
    const id = await runtime.createSession(manifest(root));
    const result = await runtime.executeTask(id, 'Finish the schema.');
    assert.equal(result.status, 'completed');
    assert.equal(calls, 1);
    assert.deepEqual(result.verification, []);
    assert.deepEqual(result.completionRejectionReasons, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an allowed skip is explicit and a disallowed skip cannot complete', async () => {
  const allowedRoot = await workspace();
  const deniedRoot = await workspace();
  try {
    const allowedModel: AgentModel = { async complete() { return done('browser deferred'); } };
    const allowedRuntime = createLegacyAgentRuntime({ model: allowedModel, completion: requirements([['npx', 'playwright', 'test']]) });
    const allowed = await allowedRuntime.executeTask(await allowedRuntime.createSession(manifest(allowedRoot)), 'Check the browser flow.');
    assert.equal(allowed.status, 'completed');
    assert.equal(allowed.verification?.[0]?.state, 'skipped');
    assert.match(allowed.verification?.[0]?.skipReason ?? '', /Browser verification cannot run/);
    assert.equal(allowed.verification?.[0]?.exitCode, undefined);

    const deniedModel: AgentModel = { async complete() { return done('npm claimed'); } };
    const deniedRuntime = createLegacyAgentRuntime({ model: deniedModel, completion: requirements([['npm', 'test']], 'forbid') });
    const denied = await deniedRuntime.executeTask(await deniedRuntime.createSession(manifest(deniedRoot, { taskId: 'task-denied' })), 'Run npm test.');
    assert.equal(denied.status, 'failed');
    assert.equal(denied.code, 'VERIFICATION_UNAVAILABLE');
    assert.notEqual(denied.verification?.[0]?.state, 'passed');
    assert.notEqual(denied.verification?.[0]?.state, 'skipped');
    assert.ok(denied.completionRejectionReasons?.includes('verification_unavailable'));

    const browserDenied = createLegacyAgentRuntime({
      model: { async complete() { return done('playwright claimed'); } },
      completion: requirements([['npx', 'playwright', 'test']], 'forbid'),
    });
    const browser = await browserDenied.executeTask(await browserDenied.createSession(manifest(deniedRoot, { taskId: 'task-browser-denied' })), 'Run playwright.');
    assert.equal(browser.status, 'failed');
    assert.equal(browser.code, 'VERIFICATION_UNAVAILABLE');
    assert.notEqual(browser.verification?.[0]?.state, 'skipped');
  } finally {
    await rm(allowedRoot, { recursive: true, force: true });
    await rm(deniedRoot, { recursive: true, force: true });
  }
});

test('an unavailable core command blocks the task instead of being treated as passed', async () => {
  const root = await workspace();
  try {
    const task: BuildTask = {
      id: 'task-database',
      title: 'Finalize the data schema',
      objective: 'Define the schema.',
      specialist: 'database-architect',
      dependencies: [],
      input_artifacts: [],
      read_paths: ['database'],
      write_paths: ['database'],
      required_skills: ['postgres'],
      required_tools: ['read', 'edit'],
      expected_artifacts: ['database/schema.sql'],
      acceptance_criteria: ['schema exists'],
      verification_commands: [['npm', 'test']],
      rollback_boundary: 'database',
      parallel: false,
      checkpoint_required: true,
      runtime_changes: [],
    };
    const result = await executeBuildTask({
      task,
      model: { async complete() { return done('claimed'); } },
      conversationId: 'conv-verify',
      buildSpecId: 'spec-verify',
      buildSpecVersion: 1,
      executionId: 'exec-verify',
      scope,
      revision,
      worktreeRoot: root,
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.code, 'VERIFICATION_UNAVAILABLE');
    assert.equal(result.trace.verification, 'FAIL');
    assert.equal(result.trace.verificationRuns[0]?.state, 'failed');
    assert.equal(result.trace.verificationRuns[0]?.command.join(' '), 'npm test');
    assert.ok(result.trace.completionRejectionReasons.includes('verification_unavailable'));
    assert.match(result.trace.verificationRuns.map(record => `${record.id} ${record.state} ${record.rerunCount}`).join('\n'), /verification-1 failed 1/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an empty length provider response reaches the runtime and continues', async () => {
  const previousFetch = globalThis.fetch;
  const definition = getProviderDefinition('openrouter');
  assert.ok(definition);
  const adapter = new OpenAICompatibleAdapter(definition);
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '' }, finish_reason: 'length' }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const root = await workspace();
  try {
    const adapted = await adapter.chat({ secret: 'test-secret', model: 'test-model', messages: [{ role: 'user', content: 'Continue.' }] });
    assert.equal(adapted.text, '');
    assert.equal(adapted.finishReason, 'length');
    let calls = 0;
    const model: AgentModel = { async complete(input) {
      calls += 1;
      if (calls === 1) return { text: adapted.text, toolCalls: [], finishReason: adapted.finishReason, usage };
      assert.match(input.messages.map(message => message.content).join('\n'), /LENGTH_TRUNCATED/);
      assert.match(input.messages.map(message => message.content).join('\n'), new RegExp(LENGTH_CONTINUATION_MESSAGE.split('\n')[0]));
      return done('continued');
    } };
    const runtime = createLegacyAgentRuntime({ model, completion: { expectedArtifacts: ['database/schema.sql'], acceptanceCriteria: [], verificationCommands: [] } });
    const result = await runtime.executeTask(await runtime.createSession(manifest(root, { taskId: 'task-length' })), 'Continue the schema.');
    assert.equal(result.status, 'completed');
    assert.equal(result.budget?.lengthTruncations, 1);
    assert.equal(result.budget?.finishReasonsSeen[0], 'length');
    assert.notEqual(result.code, 'PROVIDER_UNAVAILABLE');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = previousFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test('a provider response with no choices stays unavailable', async () => {
  const previousFetch = globalThis.fetch;
  const definition = getProviderDefinition('openrouter');
  assert.ok(definition);
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    await assert.rejects(
      new OpenAICompatibleAdapter(definition).chat({ secret: 'test-secret', model: 'test-model', messages: [{ role: 'user', content: 'Continue.' }] }),
      (error: unknown) => error instanceof AiPlatformError && error.code === 'PROVIDER_UNAVAILABLE' && error.detail?.emptyResponse === true,
    );
  } finally { globalThis.fetch = previousFetch; }
});
