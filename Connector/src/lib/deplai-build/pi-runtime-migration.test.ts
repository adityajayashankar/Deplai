import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentEvent, AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { createProductionAgentRuntime, resolveSpecialistRuntimeKind, type CompletionRequirements, type SpecialistRuntimeDeps } from './agent-runtime';
import type { RuntimeActivityEvent } from './execution-progress';
import type { BuildScope } from './contracts';
import { createPiSpecialistRuntime, loadPiModules, piResourceLoader, piToolAllowlist, PI_COMPLETE_TOOL, PI_REPORT_TOOL, PI_VERIFY_TOOL } from './pi-specialist-runtime';
import { executeBuildTask } from './task-executor';
import type { BuildTask } from './task-graph';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'd'.repeat(40);
const usage = { inputTokens: 10, outputTokens: 10, cachedTokens: 0 };
const FAILING_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('required', () => { assert.equal(1, 2, 'schema check failed'); });\n";
const PASSING_TEST = "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('required', () => { assert.equal(1, 1); });\n";

type Call = Parameters<AgentModel['complete']>[0];

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}

function call(name: string, args: Record<string, unknown>, id = `${name}-${Math.random().toString(16).slice(2, 8)}`): AgentModelTurn {
  return turn({ finishReason: 'tool_calls', toolCalls: [{ id, name, arguments: args }] });
}

/** A scripted gateway model. Each step sees the full request Pi sent through the adapter. */
function scripted(steps: Array<(input: Call) => AgentModelTurn | Promise<AgentModelTurn>>): AgentModel & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async complete(input) {
      calls.push(input);
      const step = steps[Math.min(calls.length - 1, steps.length - 1)];
      return step(input);
    },
  };
}

function manifest(root: string, extra: Partial<AgentManifest> = {}): AgentManifest {
  return {
    role: 'database-architect', taskId: 'task-schema', model: 'z-ai/glm-5.3-flash', scope, worktreeRoot: root, revision,
    readPaths: ['database'], writePaths: ['database'], allowedTools: ['read', 'write', 'edit'],
    forbiddenTools: [], skills: [], maxIterations: 8, timeoutMs: 60_000, tokenBudget: 200_000, toolBudget: 40, ...extra,
  };
}

function requirements(extra: Partial<CompletionRequirements> = {}): CompletionRequirements {
  return {
    expectedArtifacts: ['database/schema.sql'],
    acceptanceCriteria: ['schema exists'],
    verificationCommands: ['node --test'],
    verificationArgv: [['node', '--test']],
    ...extra,
  };
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-pi-'));
  await mkdir(path.join(root, 'database'), { recursive: true });
  return root;
}

async function run(root: string, model: AgentModel, options: { manifest?: Partial<AgentManifest>; deps?: Partial<SpecialistRuntimeDeps>; instruction?: string } = {}) {
  const events: AgentEvent[] = [];
  const activity: RuntimeActivityEvent[] = [];
  const runtime = createPiSpecialistRuntime({ model, completion: requirements(), onActivity: event => activity.push(event), ...options.deps });
  const id = await runtime.createSession(manifest(root, options.manifest));
  runtime.subscribe(id, event => events.push(event));
  const result = await runtime.executeTask(id, options.instruction ?? 'Create database/schema.sql with a projects table.');
  await runtime.destroy(id);
  return { result, events, activity, runtime };
}

const writeSchema = () => call('write', { path: 'database/schema.sql', content: 'create table projects (id bigint primary key);\n' });
const writeTest = (content: string) => call('write', { path: 'database/check.test.js', content });

test('runtime selection defaults to legacy, accepts pi, and rejects anything else', () => {
  assert.equal(resolveSpecialistRuntimeKind({}), 'legacy');
  assert.equal(resolveSpecialistRuntimeKind({ DEPLAI_AGENT_RUNTIME: ' Legacy ' }), 'legacy');
  assert.equal(resolveSpecialistRuntimeKind({ DEPLAI_AGENT_RUNTIME: 'pi' }), 'pi');
  assert.throws(() => resolveSpecialistRuntimeKind({ DEPLAI_AGENT_RUNTIME: 'pi-server' }), (error: Error & { code?: string }) => error.code === 'AGENT_RUNTIME_INVALID');
  const canary = { DEPLAI_AGENT_RUNTIME: 'pi', DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS: 'backend-engineer' };
  assert.equal(resolveSpecialistRuntimeKind(canary, 'backend-engineer'), 'pi');
  assert.equal(resolveSpecialistRuntimeKind(canary, 'frontend-engineer'), 'legacy');
  assert.equal(resolveSpecialistRuntimeKind({ DEPLAI_AGENT_RUNTIME: 'legacy', DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS: 'backend-engineer' }, 'backend-engineer'), 'legacy');
  assert.throws(() => resolveSpecialistRuntimeKind({ ...canary, DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS: 'backend;rm' }, 'backend-engineer'), (error: Error & { code?: string }) => error.code === 'AGENT_RUNTIME_INVALID');
  const model = scripted([() => turn()]);
  assert.equal(createProductionAgentRuntime({ model, runtimeKind: 'pi' }).runtimeKind, 'pi');
  assert.equal(createProductionAgentRuntime({ model, runtimeKind: 'legacy' }).runtimeKind, 'legacy');
  assert.throws(() => createProductionAgentRuntime({ model: null, runtimeKind: 'pi' }));
});

test('the Pi session exposes only the Deplai tool allowlist and no built-in shell', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([writeSchema, () => turn({ text: 'done' })]);
    const { result } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    const offered = (model.calls[0].tools ?? []).map(tool => tool.name).sort();
    assert.deepEqual(offered, piToolAllowlist({ allowedTools: ['read', 'write', 'edit'] }).sort());
    assert.deepEqual(offered, ['complete_task', 'edit', 'read', 'report_verification_issue', 'verify_task', 'write']);
    assert.equal(offered.includes('bash'), false);
    assert.equal(model.calls[0].maxAttempts, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the resource loader carries only the required skills and no discovered resources', async () => {
  const pi = await loadPiModules();
  const loader = await piResourceLoader(pi, ['fastapi', 'postgres'], 'ENVELOPE');
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.name), ['fastapi', 'postgres']);
  assert.equal(loader.getSkills().skills.every(skill => skill.disableModelInvocation), true);
  assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
  assert.deepEqual(loader.getPrompts().prompts, []);
  assert.equal(loader.getExtensions().extensions.length, 0);
  assert.equal(loader.getSystemPrompt(), 'ENVELOPE');
  assert.deepEqual(loader.getAppendSystemPrompt(), []);
});

test('the system prompt is the immutable Deplai envelope with only the task skills', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([writeSchema, () => turn({ text: 'done' }), () => turn({ text: 'again' })]);
    const { result } = await run(root, model, { manifest: { skills: ['postgres'] } });
    assert.equal(result.status, 'completed', result.text);
    const system = model.calls[0].messages[0];
    assert.equal(system.role, 'system');
    assert.match(system.content, /You are a Deplai Build specialist/);
    assert.match(system.content, /TASK PROTOCOL/);
    assert.match(system.content, /postgres/i);
    assert.doesNotMatch(system.content, /## Dialogs and menus/);
    for (const later of model.calls.slice(1)) assert.equal(later.messages[0].content, system.content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('complete_task never marks a task verified: a failing check keeps it open', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), FAILING_TEST);
    const model = scripted([writeSchema, () => call(PI_COMPLETE_TOOL, { summary: 'all done', verificationEvidence: ['trust me'] })]);
    const { result } = await run(root, model, { manifest: { writePaths: ['database/schema.sql'] } });
    assert.notEqual(result.status, 'completed');
    assert.equal(result.verification?.some(record => record.state === 'failed'), true);
    assert.equal((result.budget?.completionToolCalls ?? 0) >= 1, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verification failure evidence is repaired in the same Pi session', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), FAILING_TEST);
    const model = scripted([
      writeSchema,
      () => turn({ text: 'Schema written.' }),
      () => writeTest(PASSING_TEST),
      () => turn({ text: 'Repaired.' }),
    ]);
    const { result } = await run(root, model, { manifest: { writePaths: ['database'] } });
    assert.equal(result.status, 'completed', result.text);
    const repairCall = model.calls[2];
    const transcript = repairCall.messages.map(message => message.content).join('\n');
    assert.match(transcript, /Create database\/schema\.sql/);
    assert.match(transcript, /CURRENT VERIFICATION FAILURES/);
    assert.match(transcript, /Runner: /);
    assert.equal(result.lifecycle?.repairEpochs.length, 1);
    assert.deepEqual(result.lifecycle?.repairEpochs[0].filesChanged, ['database/check.test.js']);
    assert.equal(result.verification?.every(record => record.state === 'passed'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Deplai verifies after the model stops even when it never calls a verification tool', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([writeSchema, () => turn({ text: 'I wrote the schema.' })]);
    const { result, activity } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.automaticVerificationCount, 1);
    assert.equal(result.lifecycle?.manualVerificationCount, 0);
    assert.deepEqual(result.usage?.filesChanged, ['database/schema.sql']);
    assert.equal(activity.some(event => event.kind === 'verification' && event.verification === 'passed'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verify_task runs the Deplai verifier and does not finish the task', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([writeSchema, () => call(PI_VERIFY_TOOL, {}), () => turn({ text: 'verified' })]);
    const { result } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.lifecycle?.manualVerificationCount, 1);
    const toolResult = model.calls[2].messages.find(message => message.role === 'tool' && /VERIFICATION PASSED/.test(message.content));
    assert.ok(toolResult, 'verify_task returned the verifier output to the model');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the iteration budget counts model calls and stops the run', async () => {
  const root = await workspace();
  try {
    const model = scripted([() => call('read', { path: 'database' })]);
    const { result } = await run(root, model, { manifest: { maxIterations: 3 } });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'ITERATION_LIMIT');
    assert.equal(model.calls.length, 3);
    assert.equal(result.budget?.iterationsUsed, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the tool budget stops the run', async () => {
  const root = await workspace();
  try {
    const model = scripted([() => call('read', { path: 'database' })]);
    const { result } = await run(root, model, { manifest: { toolBudget: 2, maxIterations: 10 } });
    assert.equal(result.code, 'TOOL_CALL_LIMIT_EXCEEDED');
    assert.equal(result.budget?.toolCallsUsed, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the token budget stops the run', async () => {
  const root = await workspace();
  try {
    const model = scripted([() => ({ ...call('read', { path: 'database' }), usage: { inputTokens: 900, outputTokens: 200, cachedTokens: 0 } })]);
    const { result } = await run(root, model, { manifest: { tokenBudget: 2_000, maxIterations: 10 } });
    assert.equal(result.code, 'TOKEN_BUDGET_EXCEEDED');
    assert.ok((result.budget?.totalTokens ?? 0) > 2_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancellation aborts the Pi session and reports cancelled', async () => {
  const root = await workspace();
  try {
    const controller = new AbortController();
    const model = scripted([async () => { controller.abort(); return call('read', { path: 'database' }); }]);
    const { result } = await run(root, model, { deps: { signal: controller.signal } });
    assert.equal(result.status, 'cancelled');
    assert.equal(result.code, 'AGENT_CANCELLED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a write outside the boundary is denied by Deplai policy and never lands', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([
      () => call('write', { path: 'apps/api/main.py', content: 'print(1)\n' }),
      writeSchema,
      () => turn({ text: 'done' }),
    ]);
    const { result, events } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    await assert.rejects(stat(path.join(root, 'apps', 'api', 'main.py')));
    assert.equal(events.some(event => event.type === 'TOOL_COMPLETED' && event.status === 'DENIED_BY_POLICY'), true);
    const denial = model.calls[1].messages.find(message => message.role === 'tool');
    assert.match(denial?.content ?? '', /DENIED_BY_POLICY/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the event bridge forwards visible text, tools, and files, and never thinking', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([
      () => ({ ...writeSchema(), text: 'Writing the schema.' }),
      () => turn({ text: 'Finished.' }),
    ]);
    const { result, events, activity } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    assert.deepEqual(events.filter(event => event.type === 'MESSAGE_DELTA').map(event => (event as { text: string }).text), ['Writing the schema.', 'Finished.']);
    assert.equal(events.some(event => event.type === 'FILE_CHANGED' && event.path === 'database/schema.sql'), true);
    assert.equal(events.at(-1)?.type, 'AGENT_COMPLETED');
    assert.deepEqual([...new Set(activity.map(event => event.kind))].sort(), ['file', 'model', 'model_done', 'phase', 'tool', 'verification']);
    const transcript = JSON.stringify(model.calls.map(item => item.messages));
    assert.doesNotMatch(transcript, /thinking/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Pi owns transport retries of a single gateway attempt', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    let failed = false;
    const model = scripted([
      () => { if (!failed) { failed = true; throw Object.assign(new Error('Provider returned error: 503 service unavailable'), { code: 'PROVIDER_UNAVAILABLE' }); } return writeSchema(); },
      writeSchema,
      () => turn({ text: 'done' }),
    ]);
    const { result, activity } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(model.calls.every(item => item.maxAttempts === 1), true);
    assert.equal(activity.some(event => event.kind === 'retry'), true);
    assert.equal(result.usage?.modelCalls, model.calls.length - 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Pi retries a turn the provider ended with an error finish reason', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([
      () => turn({ finishReason: 'error', text: "I'll rewrite the schema" }),
      writeSchema,
      () => turn({ text: 'done' }),
    ]);
    const { result, activity } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    assert.equal(activity.some(event => event.kind === 'retry'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a verifier report needs an exact quote and stops repair without edits', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), FAILING_TEST);
    const model = scripted([
      writeSchema,
      () => turn({ text: 'Schema written.' }),
      () => call(PI_REPORT_TOOL, { runner: 'node --test', evidence: 'something the verifier never said', reason: 'wrong' }),
      () => call(PI_REPORT_TOOL, { runner: 'node --test', evidence: 'schema check failed', reason: 'The check asserts 1 equals 2 regardless of the schema.' }),
    ]);
    const { result } = await run(root, model, { manifest: { writePaths: ['database/schema.sql'] } });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'VERIFICATION_EVIDENCE_INVALID');
    assert.match(result.text, /Generated files were not changed/);
    const rejection = model.calls[3].messages.filter(message => message.role === 'tool').at(-1);
    assert.match(rejection?.content ?? '', /REPORT_REJECTED/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing artifact is named and the task fails after bounded nudges', async () => {
  const root = await workspace();
  try {
    const model = scripted([() => turn({ text: 'Nothing to do.' })]);
    const { result } = await run(root, model);
    assert.equal(result.code, 'MISSING_ARTIFACT');
    assert.match(model.calls[1].messages.map(message => message.content).join('\n'), /database\/schema\.sql is an expected artifact and is absent/);
    assert.equal(model.calls.length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('no credentials reach the workspace and the agent directory is removed', async () => {
  const root = await workspace();
  const before = new Set((await readdir(tmpdir())).filter(name => name.startsWith('deplai-pi-agent-')));
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const model = scripted([writeSchema, () => turn({ text: 'done' })]);
    const { result } = await run(root, model);
    assert.equal(result.status, 'completed', result.text);
    assert.deepEqual((await readdir(root)).sort(), ['database']);
    assert.deepEqual((await readdir(path.join(root, 'database'))).sort(), ['check.test.js', 'schema.sql']);
    const schema = await readFile(path.join(root, 'database', 'schema.sql'), 'utf8');
    assert.doesNotMatch(schema, /api[_-]?key|authorization|bearer/i);
    const after = (await readdir(tmpdir())).filter(name => name.startsWith('deplai-pi-agent-') && !before.has(name));
    assert.deepEqual(after, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('executeBuildTask records the Pi runtime in its trace when selected', async () => {
  const root = await workspace();
  const previous = process.env.DEPLAI_AGENT_RUNTIME;
  process.env.DEPLAI_AGENT_RUNTIME = 'pi';
  try {
    await writeFile(path.join(root, 'database', 'check.test.js'), PASSING_TEST);
    const task: BuildTask = {
      id: 'task-database', title: 'Schema', objective: 'Create database/schema.sql with a projects table.', specialist: 'database-architect',
      dependencies: [], input_artifacts: [], read_paths: ['database'], write_paths: ['database'], required_skills: ['postgres'],
      required_tools: ['read', 'write', 'edit'], expected_artifacts: ['database/schema.sql'], acceptance_criteria: ['schema exists'],
      verification_commands: [['node', '--test']], rollback_boundary: 'database', parallel: false, checkpoint_required: true, runtime_changes: [],
    };
    const model = scripted([writeSchema, () => turn({ text: 'done' })]);
    const result = await executeBuildTask({
      task, model, conversationId: 'conv-1', buildSpecId: 'spec-1', buildSpecVersion: 1, executionId: 'exec-1',
      scope, revision, worktreeRoot: root, architectureSummary: '', constraints: [],
    });
    assert.equal(result.status, 'completed', result.text);
    assert.equal(result.trace.runtime, 'pi');
    assert.equal(result.trace.verification, 'PASS');
    process.env.DEPLAI_AGENT_RUNTIME = 'invalid';
    const blocked = await executeBuildTask({
      task, model, conversationId: 'conv-1', buildSpecId: 'spec-1', buildSpecVersion: 1, executionId: 'exec-1',
      scope, revision, worktreeRoot: root, architectureSummary: '', constraints: [],
    });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.code, 'AGENT_RUNTIME_INVALID');
  } finally {
    if (previous === undefined) delete process.env.DEPLAI_AGENT_RUNTIME;
    else process.env.DEPLAI_AGENT_RUNTIME = previous;
    await rm(root, { recursive: true, force: true });
  }
});
