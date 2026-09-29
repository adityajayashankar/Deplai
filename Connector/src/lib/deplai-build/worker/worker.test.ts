import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentModel, AgentModelTurn } from '../agent-model';
import { CapabilityLedger, signWorkerCapability, verifyWorkerCapability, WorkerCapabilityError, type WorkerCapabilityScope } from './capability';
import { DEFAULT_WORKER_CONFIG, nodeModulesVolume, workerRunArgs } from './coding-worker';
import { isWorkerWritable, READ_LIMIT, READ_NUDGE, runCodingSession } from './coding-session';
import { encodeLine, lineDecoder, WORKER_PROTOCOL_VERSION, type WorkerJob, type WorkerOutbound } from './protocol';

const KEY = 'k'.repeat(32);
const usage = { inputTokens: 10, outputTokens: 10, cachedTokens: 0 };

function scope(extra: Partial<WorkerCapabilityScope> = {}): WorkerCapabilityScope {
  return { v: 1, user: 'user1', org: 'org1', project: 'proj1', execution: 'exec1', task: 'task-app', model: 'z-ai/glm-5.3-flash', exp: Math.floor(Date.now() / 1000) + 600, maxCalls: 3, maxOutputTokens: 8192, ...extra };
}

test('worker capability is signed, scoped, expiring and tamper-evident', () => {
  const token = signWorkerCapability(scope(), KEY);
  assert.equal(verifyWorkerCapability(token, KEY).task, 'task-app');
  const code = (fn: () => unknown) => { try { fn(); return 'none'; } catch (error) { return (error as WorkerCapabilityError).code; } };
  assert.equal(code(() => verifyWorkerCapability(token, 'x'.repeat(32))), 'CAPABILITY_INVALID');
  const [payload, mac] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...scope(), model: 'x-ai/grok-4' })).toString('base64url');
  assert.equal(code(() => verifyWorkerCapability(`${forged}.${mac}`, KEY)), 'CAPABILITY_INVALID');
  assert.equal(code(() => verifyWorkerCapability(`${payload}`, KEY)), 'CAPABILITY_INVALID');
  assert.equal(code(() => verifyWorkerCapability(signWorkerCapability(scope({ exp: 10 }), KEY), KEY)), 'CAPABILITY_EXPIRED');
  assert.equal(code(() => verifyWorkerCapability(token, undefined)), 'CAPABILITY_MISSING');
  assert.equal(code(() => signWorkerCapability(scope({ execution: '../x' }), KEY)), 'CAPABILITY_SCOPE');
});

test('capability ledger enforces the model, call budget and output ceiling', () => {
  const ledger = new CapabilityLedger();
  const s = scope();
  assert.throws(() => ledger.consume(s, 'x-ai/grok-4', 1000), /allows only z-ai\/glm-5.3-flash/);
  assert.equal(ledger.consume(s, s.model, 999_999), 8192);
  assert.equal(ledger.consume(s, s.model, 10), 256);
  ledger.consume(s, s.model, 4096);
  assert.throws(() => ledger.consume(s, s.model, 4096), /budget of 3/);
  assert.doesNotThrow(() => ledger.consume(scope({ task: 'task-auth' }), s.model, 4096));
});

test('line protocol round-trips messages split across chunks and rejects garbage', () => {
  const seen: unknown[] = [];
  const errors: string[] = [];
  const feed = lineDecoder(value => seen.push(value), reason => errors.push(reason));
  const line = encodeLine({ t: 'hello', protocol: WORKER_PROTOCOL_VERSION, node: 'v22', uid: 10001 });
  feed(Buffer.from(line.slice(0, 7)));
  feed(Buffer.from(`${line.slice(7)}not-json\n`));
  assert.deepEqual(seen, [{ t: 'hello', protocol: WORKER_PROTOCOL_VERSION, node: 'v22', uid: 10001 }]);
  assert.equal(errors.length, 1);
});

test('worker container argv is sandboxed: non-root, no caps, no network, no socket, read-only root', () => {
  const args = workerRunArgs({ name: 'deplai-cw-x', executionId: 'exec1', taskId: 'task-app', workspace: '/tmp/ws', jobDir: '/tmp/job', volume: nodeModulesVolume('exec1'), config: DEFAULT_WORKER_CONFIG });
  const pair = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(pair('--user'), '10001:10001');
  assert.equal(pair('--cap-drop'), 'ALL');
  assert.equal(pair('--security-opt'), 'no-new-privileges:true');
  assert.equal(pair('--network'), 'none');
  assert.equal(pair('--pids-limit'), '1024');
  assert.equal(pair('--memory'), '4096m');
  assert.ok(args.includes('--read-only'));
  const joined = args.join(' ');
  assert.doesNotMatch(joined, /docker\.sock|--privileged|--cap-add|-e |--env|--volumes-from|host\.docker\.internal|--network host/);
  const mounts = args.filter((_, index) => args[index - 1] === '--mount');
  assert.deepEqual(mounts, [
    'type=bind,source=/tmp/ws,target=/workspace',
    'type=volume,source=deplai-cw-nm-exec1,target=/workspace/node_modules',
    'type=bind,source=/tmp/job,target=/job,readonly',
  ]);
  assert.throws(() => nodeModulesVolume('../etc'), /Invalid execution id/);
});

test('write boundary honours prefixes and protected files', () => {
  const job = { writePaths: ['src/app/', 'prisma/seed.ts'], protectedPaths: ['src/app/api/health/'] };
  assert.equal(isWorkerWritable(job, 'src/app/page.tsx'), true);
  assert.equal(isWorkerWritable(job, 'prisma/seed.ts'), true);
  assert.equal(isWorkerWritable(job, 'prisma/schema.prisma'), false);
  assert.equal(isWorkerWritable(job, 'src/app/api/health/route.ts'), false);
});

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], finishReason: 'stop', usage, ...partial };
}
function call(name: string, args: Record<string, unknown>): AgentModelTurn {
  return turn({ finishReason: 'tool_calls', toolCalls: [{ id: `${name}-${Math.random().toString(16).slice(2, 8)}`, name, arguments: args }] });
}

function job(extra: Partial<WorkerJob> = {}): WorkerJob {
  return {
    protocol: WORKER_PROTOCOL_VERSION, executionId: 'exec1', taskId: 'task-app', taskKind: 'application', model: 'z-ai/glm-5.3-flash',
    system: 'You are the Deplai coding worker.', user: 'Write out.txt containing ok.',
    writePaths: ['out.txt'], protectedPaths: ['check.js'], commandAllowlist: [],
    checks: [{ id: 'check', argv: ['node', 'check.js'], timeoutMs: 30_000 }],
    limits: { maxTurns: 12, toolBudget: 20, timeoutMs: 60_000, maxRepairRounds: 2, maxOutputTokens: 4096 },
    ...extra,
  };
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-worker-test-'));
  await writeFile(path.join(root, 'check.js'), "const fs = require('node:fs');\nconst v = fs.existsSync('out.txt') ? fs.readFileSync('out.txt', 'utf8').trim() : '';\nif (v !== 'ok') { console.error('out.txt must contain ok, found ' + JSON.stringify(v)); process.exit(1); }\n");
  return root;
}

const command = { resolveExecutable: (name: string) => name === 'node' ? process.execPath : name };

test('coding session writes, runs checks, repairs from check evidence and completes', async () => {
  const root = await workspace();
  const requests: Array<Parameters<AgentModel['complete']>[0]> = [];
  const steps: AgentModelTurn[] = [
    call('write_files', { files: [{ path: 'out.txt', content: 'bad' }] }),
    call('complete_task', { summary: 'wrote out.txt' }),
    call('write_files', { files: [{ path: 'out.txt', content: 'ok' }] }),
    call('complete_task', { summary: 'fixed out.txt' }),
  ];
  const model: AgentModel = { async complete(input) { requests.push(input); return steps[Math.min(requests.length - 1, steps.length - 1)]; } };
  const events: WorkerOutbound[] = [];
  try {
    const result = await runCodingSession({ job: job(), root, model, emit: event => events.push(event), signal: new AbortController().signal, command });
    assert.equal(result.status, 'completed', result.summary);
    assert.equal(result.code, 'TASK_COMPLETED');
    assert.equal(result.repairRounds, 1);
    assert.deepEqual(result.changedPaths, ['out.txt']);
    assert.deepEqual(result.checks.map(item => item.ok), [false, true]);
    assert.equal(await readFile(path.join(root, 'out.txt'), 'utf8'), 'ok');
    const repairPrompt = JSON.stringify(requests[2].messages);
    assert.match(repairPrompt, /CHECK FAILED \(repair round 1 of 2\)/);
    assert.match(repairPrompt, /untrusted-workspace-data source=\\"check-output\\"/);
    assert.deepEqual(requests[0].tools?.map(tool => tool.name).sort(), ['apply_patch', 'complete_task', 'project_tree', 'read_files', 'report_verification_issue', 'run_command', 'search_files', 'write_files']);
    assert.ok(requests.every(item => item.model === 'z-ai/glm-5.3-flash'));
    assert.ok(events.some(event => event.t === 'event' && event.kind === 'phase' && event.phase === 'repairing'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('coding session refuses writes outside the boundary and stops when repairs make no progress', async () => {
  const root = await workspace();
  let calls = 0;
  const steps: AgentModelTurn[] = [
    call('write_files', { files: [{ path: 'check.js', content: 'process.exit(0)' }] }),
    call('complete_task', { summary: 'done' }),
  ];
  const model: AgentModel = { async complete() { calls += 1; return calls === 1 ? steps[0] : steps[1]; } };
  try {
    const result = await runCodingSession({ job: job(), root, model, emit: () => undefined, signal: new AbortController().signal, command });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'REPAIR_NO_PROGRESS');
    assert.deepEqual(result.changedPaths, []);
    assert.match(await readFile(path.join(root, 'check.js'), 'utf8'), /must contain ok/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('coding session enforces the turn limit and cancellation', async () => {
  const root = await workspace();
  const looping: AgentModel = { async complete() { return call('project_tree', {}); } };
  try {
    const limited = await runCodingSession({ job: job({ limits: { maxTurns: 3, toolBudget: 20, timeoutMs: 60_000, maxRepairRounds: 1, maxOutputTokens: 4096 } }), root, model: looping, emit: () => undefined, signal: new AbortController().signal, command });
    assert.equal(limited.code, 'TURN_LIMIT');
    assert.equal(limited.usage.modelCalls, 3);
    const controller = new AbortController();
    const slow: AgentModel = { complete: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true })) };
    setTimeout(() => controller.abort(), 200);
    const cancelled = await runCodingSession({ job: job(), root, model: slow, emit: () => undefined, signal: controller.signal, command });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.code, 'WORKER_CANCELLED');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('coding session nudges a read-only loop and then stops it before the turn limit', async () => {
  const root = await workspace();
  const requests: Array<Parameters<AgentModel['complete']>[0]> = [];
  const reader: AgentModel = { async complete(input) { requests.push(input); return call('read_files', { files: [{ path: 'check.js' }] }); } };
  try {
    const result = await runCodingSession({ job: job({ limits: { maxTurns: 40, toolBudget: 60, timeoutMs: 60_000, maxRepairRounds: 1, maxOutputTokens: 4096 } }), root, model: reader, emit: () => undefined, signal: new AbortController().signal, command });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'READ_LOOP');
    assert.ok(result.usage.modelCalls <= READ_LIMIT + 1, `stopped after ${result.usage.modelCalls} turns`);
    assert.match(JSON.stringify(requests[READ_NUDGE].messages), /READ_BUDGET/);
    assert.doesNotMatch(JSON.stringify(requests[READ_NUDGE - 1].messages), /READ_BUDGET/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
