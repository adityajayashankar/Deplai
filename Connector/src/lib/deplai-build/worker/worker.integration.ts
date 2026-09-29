import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentModel, AgentModelTurn } from '../agent-model';
import { CodingWorkerManager, dockerText, nodeModulesVolume, type WorkerEvent } from './coding-worker';

/**
 * Live coding worker proof against the built image (skips when it is missing):
 * the sandbox is inspected from inside the container, the job runs through the stdio relay,
 * and cancellation and execution teardown leave no container or volume behind.
 */

const usage = { inputTokens: 10, outputTokens: 10, cachedTokens: 0 };
const call = (name: string, args: Record<string, unknown>): AgentModelTurn => ({ text: '', finishReason: 'tool_calls', usage, toolCalls: [{ id: `${name}-${randomUUID().slice(0, 6)}`, name, arguments: args }] });

const CHECK = "const fs = require('node:fs');\nconst v = fs.existsSync('out.txt') ? fs.readFileSync('out.txt', 'utf8').trim() : '';\nif (v !== 'ok') { console.error('out.txt must contain ok'); process.exit(1); }\n";

const PROBE = `const fs = require('node:fs'); const dns = require('node:dns'); const net = require('node:net'); const os = require('node:os');
const fails = [];
if (process.getuid() !== 10001) fails.push('uid ' + process.getuid());
if (fs.existsSync('/var/run/docker.sock') || fs.existsSync('/run/docker.sock')) fails.push('docker socket present');
try { fs.writeFileSync('/etc/deplai-probe', 'x'); fails.push('root filesystem writable'); } catch {}
const status = fs.readFileSync('/proc/self/status', 'utf8');
const caps = (status.match(/CapEff:\\s*(\\w+)/) || [])[1] || '';
if (!/^0+$/.test(caps)) fails.push('effective capabilities ' + caps);
if (!/NoNewPrivs:\\s*1/.test(status)) fails.push('no_new_privs is off');
const initEnv = fs.readFileSync('/proc/1/environ', 'utf8').split('\\0').map(line => line.split('=')[0]).filter(Boolean);
const secret = initEnv.filter(key => /OPENROUTER|API_KEY|PASSWORD|AWS_|MYSQL|GITHUB|TOKEN|SSH|S3_|GATEWAY_SECRET|CAPABILITY/i.test(key));
if (secret.length) fails.push('secret-like env ' + secret.join(','));
if (!fs.existsSync('node_modules/.bin/next')) fails.push('starter dependencies were not prepared');
const interfaces = Object.keys(os.networkInterfaces()).filter(name => name !== 'lo');
if (interfaces.length) fails.push('network interfaces ' + interfaces.join(','));
let finished = false;
const done = () => { if (finished) return; finished = true; if (fails.length) { console.error(fails.join('; ')); process.exit(1); } console.log('sandbox ok uid=10001 caps=0 nnp=1 net=none'); process.exit(0); };
dns.lookup('registry.npmjs.org', error => {
  if (!error) fails.push('dns resolves');
  const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 3000 });
  socket.on('connect', () => { fails.push('egress connected'); socket.destroy(); done(); });
  socket.on('error', done);
  socket.on('timeout', () => { socket.destroy(); done(); });
});
`;

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-worker-it-'));
  await writeFile(path.join(root, 'check.js'), CHECK);
  await writeFile(path.join(root, 'probe.js'), PROBE);
  return root;
}

function job() {
  return {
    taskKind: 'application', model: 'z-ai/glm-5.3-flash',
    system: 'You are the Deplai coding worker.', user: 'Write out.txt containing ok.',
    writePaths: ['out.txt'], protectedPaths: ['check.js', 'probe.js'], commandAllowlist: [],
    checks: [{ id: 'check', argv: ['node', 'check.js'], timeoutMs: 60_000 }, { id: 'sandbox', argv: ['node', 'probe.js'], timeoutMs: 60_000 }],
    limits: { maxTurns: 8, toolBudget: 10, timeoutMs: 600_000, maxRepairRounds: 1, maxOutputTokens: 4096 },
  };
}

async function leftovers(executionId: string) {
  const containers = (await dockerText(['ps', '-aq', '--filter', `label=deplai.execution=${executionId}`])).text.trim();
  const volume = await dockerText(['volume', 'inspect', nodeModulesVolume(executionId)]);
  return { containers, volume: volume.ok };
}

test('the coding worker runs a job in its sandbox, relays model calls and leaves nothing behind', { timeout: 900_000 }, async (t) => {
  const manager = new CodingWorkerManager();
  if (!(await manager.imagePresent())) { t.skip('deplai-coding-worker:1.0.0 is not built'); return; }
  const executionId = randomUUID();
  const root = await workspace();
  const requests: string[] = [];
  const steps = [call('write_files', { files: [{ path: 'out.txt', content: 'ok' }] }), call('complete_task', { summary: 'wrote out.txt' })];
  const model: AgentModel = { async complete(input) { requests.push(input.model); return steps[Math.min(requests.length - 1, steps.length - 1)]; } };
  const events: WorkerEvent[] = [];
  try {
    const outcome = await manager.runTask({ executionId, taskId: 'task-smoke', workspace: root, job: job(), scope: { user: 'user-it', org: 'org-it', project: 'project-it' }, model, onEvent: event => events.push(event) });
    assert.equal(outcome.crash, null, outcome.crash ? `${outcome.crash.code}: ${outcome.crash.message}\n${outcome.crash.stderrTail}` : '');
    assert.equal(outcome.hello?.uid, 10001);
    assert.equal(outcome.result?.status, 'completed', outcome.result?.summary);
    const sandbox = outcome.result?.checks.find(item => item.id === 'sandbox');
    assert.ok(sandbox?.ok, `sandbox probe failed: ${sandbox?.output}`);
    assert.match(sandbox?.output ?? '', /sandbox ok/);
    assert.equal(await readFile(path.join(root, 'out.txt'), 'utf8'), 'ok');
    assert.deepEqual(outcome.result?.changedPaths, ['out.txt']);
    assert.equal(outcome.modelCalls, 2);
    assert.ok(requests.every(model => model === 'z-ai/glm-5.3-flash'));
    assert.deepEqual(events.filter(event => event.t === 'lifecycle').map(event => (event as { stage: string }).stage), ['container_started', 'container_exited']);
    const running = await leftovers(executionId);
    assert.equal(running.containers, '', 'the task container is removed when it exits');
    assert.equal(running.volume, true, 'the dependency volume is kept for later tasks of the execution');
  } finally {
    await manager.destroyExecution(executionId);
    await rm(root, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(executionId), { containers: '', volume: false }, 'destroying the execution removes its containers and volume');
});

test('a cancelled worker stops and reports cancellation instead of a result', { timeout: 900_000 }, async (t) => {
  const manager = new CodingWorkerManager();
  if (!(await manager.imagePresent())) { t.skip('deplai-coding-worker:1.0.0 is not built'); return; }
  const executionId = randomUUID();
  const root = await workspace();
  const controller = new AbortController();
  const model: AgentModel = {
    complete: (input) => new Promise((_, reject) => {
      setTimeout(() => controller.abort(), 200);
      input.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'MODEL_ABORTED' })), { once: true });
    }),
  };
  try {
    const outcome = await manager.runTask({ executionId, taskId: 'task-cancel', workspace: root, job: job(), scope: { user: 'user-it', org: 'org-it', project: 'project-it' }, model, signal: controller.signal });
    const status = outcome.result?.status ?? outcome.crash?.code;
    assert.ok(status === 'cancelled' || status === 'WORKER_CANCELLED', `unexpected outcome ${JSON.stringify(outcome.result ?? outcome.crash)}`);
  } finally {
    await manager.destroyExecution(executionId);
    await rm(root, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(executionId), { containers: '', volume: false });
});
