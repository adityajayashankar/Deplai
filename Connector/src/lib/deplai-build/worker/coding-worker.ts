import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentModel } from '../agent-model';
import { redactOutput } from '../workspace-tools/command';
import { CapabilityLedger, type WorkerCapabilityScope } from './capability';
import { encodeLine, lineDecoder, WORKER_PROTOCOL_VERSION, type ModelRequest, type WorkerJob, type WorkerOutbound, type WorkerResult } from './protocol';

/**
 * Control-plane side of the sandboxed coding worker. One ephemeral container per task:
 * non-root, all capabilities dropped, no-new-privileges, PID/CPU/RAM limits, read-only
 * root filesystem, no network (model calls are relayed over stdio under an
 * execution-scoped capability), no Docker socket, no host paths beyond the task
 * workspace, and no Deplai, provider, database or deployment credentials.
 */

export const CODING_WORKER_IMAGE = 'deplai-coding-worker:1.0.0';
export const WORKER_UID = '10001:10001';

export type CodingWorkerConfig = {
  image: string;
  memoryMb: number;
  cpus: number;
  pids: number;
  tmpfsMb: number;
  /** Extra time after the job timeout before the container is killed. */
  graceMs: number;
};

export const DEFAULT_WORKER_CONFIG: CodingWorkerConfig = {
  image: process.env.DEPLAI_CODING_WORKER_IMAGE || CODING_WORKER_IMAGE,
  memoryMb: 4096,
  cpus: 2,
  pids: 1024,
  tmpfsMb: 1024,
  graceMs: 120_000,
};

export type WorkerEvent = Extract<WorkerOutbound, { t: 'event' }> | { t: 'lifecycle'; stage: 'container_started' | 'container_exited' | 'container_killed'; detail: string };

export type RunTaskInput = {
  executionId: string;
  taskId: string;
  /** Absolute host path of the task workspace (bind-mounted at /workspace). */
  workspace: string;
  job: Omit<WorkerJob, 'protocol' | 'gateway' | 'executionId' | 'taskId'>;
  scope: Pick<WorkerCapabilityScope, 'user' | 'org' | 'project'>;
  /** Gateway-backed model used to serve relayed calls. */
  model: AgentModel;
  signal?: AbortSignal;
  onEvent?: (event: WorkerEvent) => void;
};

export type WorkerCrash = { code: string; message: string; exitCode: number | null; stderrTail: string };

export type CodingWorkerOutcome = {
  containerName: string;
  result: WorkerResult | null;
  crash: WorkerCrash | null;
  hello: { node: string; uid: number | null } | null;
  exitCode: number | null;
  modelCalls: number;
  durationMs: number;
};

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const CLI_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH'];

function cliEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of CLI_KEYS) if (process.env[key]) env[key] = process.env[key]!;
  return env as NodeJS.ProcessEnv;
}

export function dockerText(args: string[], timeoutMs = 60_000): Promise<{ ok: boolean; code: number | null; text: string }> {
  return new Promise(resolve => {
    const child = spawn('docker', args, { shell: false, windowsHide: true, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', chunk => { text = (text + String(chunk)).slice(-32_000); });
    child.stderr.on('data', chunk => { text = (text + String(chunk)).slice(-32_000); });
    child.on('error', error => { clearTimeout(timer); resolve({ ok: false, code: null, text: error.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, code, text }); });
  });
}

export function nodeModulesVolume(executionId: string): string {
  if (!ID.test(executionId)) throw new Error('Invalid execution id');
  return `deplai-cw-nm-${executionId.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48)}`;
}

/** Exact `docker run` argv. Exposed for the worker security proof. */
export function workerRunArgs(input: { name: string; executionId: string; taskId: string; workspace: string; jobDir: string; volume: string; config: CodingWorkerConfig }): string[] {
  const { config } = input;
  return [
    'run', '-i', '--rm',
    '--name', input.name,
    '--label', 'deplai.coding-worker=true',
    '--label', `deplai.execution=${input.executionId}`,
    '--label', `deplai.task=${input.taskId}`,
    '--user', WORKER_UID,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--pids-limit', String(config.pids),
    '--cpus', String(config.cpus),
    '--memory', `${config.memoryMb}m`,
    '--memory-swap', `${config.memoryMb}m`,
    '--read-only',
    '--tmpfs', `/tmp:rw,exec,nosuid,size=${config.tmpfsMb}m`,
    '--network', 'none',
    '--mount', `type=bind,source=${input.workspace},target=/workspace`,
    '--mount', `type=volume,source=${input.volume},target=/workspace/node_modules`,
    '--mount', `type=bind,source=${input.jobDir},target=/job,readonly`,
    config.image,
  ];
}

/** On POSIX hosts, makes a host directory usable by the container uid 10001. Docker Desktop bind mounts need nothing. */
export async function relaxPermissions(root: string): Promise<void> {
  if (process.platform === 'win32') return;
  const visit = async (dir: string) => {
    await chmod(dir, 0o777);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') await visit(full); } else await chmod(full, 0o666);
    }
  };
  await visit(root);
}

export class CodingWorkerManager {
  private readonly ledger = new CapabilityLedger();

  constructor(private readonly config: CodingWorkerConfig = DEFAULT_WORKER_CONFIG) {}

  async imagePresent(): Promise<boolean> {
    return (await dockerText(['image', 'inspect', '--format', '{{.Id}}', this.config.image], 20_000)).ok;
  }

  async ensureVolume(executionId: string): Promise<string> {
    const volume = nodeModulesVolume(executionId);
    const created = await dockerText(['volume', 'create', '--label', 'deplai.coding-worker=true', '--label', `deplai.execution=${executionId}`, volume], 30_000);
    if (!created.ok && !/already exists/i.test(created.text)) throw Object.assign(new Error(`Could not create the worker dependency volume: ${created.text.slice(0, 300)}`), { code: 'WORKER_VOLUME_FAILED' });
    return volume;
  }

  /** Removes every worker container and volume of an execution. Used after the build and by the destruction proof. */
  async destroyExecution(executionId: string): Promise<void> {
    if (!ID.test(executionId)) return;
    const listed = await dockerText(['ps', '-aq', '--filter', 'label=deplai.coding-worker=true', '--filter', `label=deplai.execution=${executionId}`], 20_000);
    const ids = listed.text.split(/\s+/).filter(Boolean);
    if (ids.length) await dockerText(['rm', '-f', ...ids], 60_000);
    await dockerText(['volume', 'rm', '-f', nodeModulesVolume(executionId)], 60_000);
  }

  async runTask(input: RunTaskInput): Promise<CodingWorkerOutcome> {
    if (!ID.test(input.executionId) || !ID.test(input.taskId)) throw new Error('Invalid worker identity');
    const started = Date.now();
    const info = await stat(input.workspace);
    if (!info.isDirectory() || !path.isAbsolute(input.workspace)) throw new Error('Worker workspace must be an absolute directory');
    if (!(await this.imagePresent())) {
      return { containerName: '', result: null, crash: { code: 'CODING_WORKER_IMAGE_MISSING', message: `The coding worker image ${this.config.image} is not built. Run: npx tsx scripts/build-coding-worker.ts`, exitCode: null, stderrTail: '' }, hello: null, exitCode: null, modelCalls: 0, durationMs: 0 };
    }
    const volume = await this.ensureVolume(input.executionId);
    const jobDir = await mkdtemp(path.join(os.tmpdir(), 'deplai-cw-job-'));
    const job: WorkerJob = { ...input.job, protocol: WORKER_PROTOCOL_VERSION, executionId: input.executionId, taskId: input.taskId };
    await writeFile(path.join(jobDir, 'job.json'), JSON.stringify(job), 'utf8');
    await relaxPermissions(input.workspace);
    if (process.platform !== 'win32') await relaxPermissions(jobDir);
    const scope: WorkerCapabilityScope = {
      v: 1,
      ...input.scope,
      execution: input.executionId,
      task: input.taskId,
      model: job.model,
      exp: Math.floor((Date.now() + job.limits.timeoutMs + this.config.graceMs) / 1000),
      maxCalls: Math.min(500, job.limits.maxTurns + 8),
      maxOutputTokens: job.limits.maxOutputTokens,
    };
    const name = `deplai-cw-${input.executionId.slice(0, 12)}-${input.taskId.slice(0, 24)}-${randomBytes(3).toString('hex')}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
    const args = workerRunArgs({ name, executionId: input.executionId, taskId: input.taskId, workspace: input.workspace, jobDir, volume, config: this.config });
    let result: WorkerResult | null = null;
    let fatal: { code: string; message: string } | null = null;
    let hello: CodingWorkerOutcome['hello'] = null;
    let stderr = '';
    let modelCalls = 0;
    let killed = false;
    const inflight = new Set<AbortController>();
    try {
      const child: ChildProcessWithoutNullStreams = spawn('docker', args, { shell: false, windowsHide: true, env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      input.onEvent?.({ t: 'lifecycle', stage: 'container_started', detail: name });
      const send = (message: Parameters<typeof encodeLine>[0]) => { if (!child.stdin.destroyed) child.stdin.write(encodeLine(message)); };
      const kill = async (reason: string) => {
        if (killed) return;
        killed = true;
        input.onEvent?.({ t: 'lifecycle', stage: 'container_killed', detail: reason });
        await dockerText(['kill', name], 30_000);
      };
      const relay = async (id: number, request: ModelRequest) => {
        const controller = new AbortController();
        inflight.add(controller);
        try {
          const maxTokens = this.ledger.consume(scope, request.model, request.maxTokens);
          if (scope.exp <= Date.now() / 1000) throw Object.assign(new Error('Worker capability has expired'), { code: 'CAPABILITY_EXPIRED' });
          modelCalls += 1;
          const turn = await input.model.complete({
            model: scope.model,
            messages: Array.isArray(request.messages) ? request.messages : [],
            tools: Array.isArray(request.tools) ? request.tools : [],
            maxTokens,
            timeoutMs: Math.min(Math.max(5_000, Number(request.timeoutMs) || 120_000), 600_000),
            signal: input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal,
            maxAttempts: 1,
          });
          send({ t: 'model_response', id, turn });
        } catch (error) {
          send({ t: 'model_error', id, code: (error as { code?: string }).code || 'MODEL_ERROR', message: error instanceof Error ? error.message.slice(0, 500) : 'Model call failed' });
        } finally {
          inflight.delete(controller);
        }
      };
      child.stdout.on('data', lineDecoder(value => {
        const message = value as WorkerOutbound;
        if (!message || typeof message !== 'object') return;
        if (message.t === 'hello') hello = { node: String(message.node).slice(0, 40), uid: typeof message.uid === 'number' ? message.uid : null };
        else if (message.t === 'model_request') void relay(message.id, message.request);
        else if (message.t === 'event') input.onEvent?.(message);
        else if (message.t === 'result') result = message.result;
        else if (message.t === 'fatal') fatal = { code: String(message.code).slice(0, 60), message: String(message.message).slice(0, 1_000) };
      }, reason => { stderr = `${stderr}\n[protocol] ${reason}`.slice(-16_000); }));
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-16_000); });
      const onAbort = () => {
        send({ t: 'cancel', reason: 'cancelled' });
        setTimeout(() => void kill('cancelled'), 15_000).unref();
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });
      const deadline = setTimeout(() => void kill('timeout'), job.limits.timeoutMs + this.config.graceMs);
      const exitCode = await new Promise<number | null>(resolve => {
        child.on('error', error => { stderr = `${stderr}\n${error.message}`.slice(-16_000); resolve(null); });
        child.on('close', code => resolve(code));
      });
      clearTimeout(deadline);
      input.signal?.removeEventListener('abort', onAbort);
      for (const controller of inflight) controller.abort();
      input.onEvent?.({ t: 'lifecycle', stage: 'container_exited', detail: `exit ${exitCode}` });
      const finalResult = result as WorkerResult | null;
      const finalFatal = fatal as { code: string; message: string } | null;
      const crash: WorkerCrash | null = finalResult ? null : {
        code: finalFatal?.code ?? (killed ? (input.signal?.aborted ? 'WORKER_CANCELLED' : 'WORKER_TIMEOUT') : exitCode === 137 ? 'WORKER_KILLED' : 'WORKER_CRASHED'),
        message: finalFatal?.message ?? (exitCode === 137 ? 'The coding worker was killed (memory limit or external kill).' : `The coding worker exited with code ${exitCode} before reporting a result.`),
        exitCode,
        stderrTail: redactOutput(stderr).slice(-4_000),
      };
      return { containerName: name, result: finalResult, crash, hello, exitCode, modelCalls, durationMs: Date.now() - started };
    } finally {
      await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
