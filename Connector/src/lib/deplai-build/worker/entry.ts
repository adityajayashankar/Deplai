import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runCodingSession } from './coding-session';
import { httpModel, RelayModel } from './model-client';
import { encodeLine, lineDecoder, WORKER_PROTOCOL_VERSION, type WorkerInbound, type WorkerJob, type WorkerOutbound } from './protocol';

/**
 * Coding worker container entry. Reads the job from /job/job.json (read-only mount),
 * edits /workspace, and speaks the NDJSON protocol on stdout/stdin. It never receives
 * provider keys, database credentials, deployment credentials or the Docker socket.
 */

const WORKSPACE = process.env.DEPLAI_WORKSPACE || '/workspace';
const JOB_PATH = process.env.DEPLAI_JOB_PATH || '/job/job.json';
const PREINSTALLED = process.env.DEPLAI_PREINSTALLED_MODULES || '/opt/deplai/starter/node_modules';

const send = (message: WorkerOutbound) => { process.stdout.write(encodeLine(message)); };

/** Prisma must use the engines baked into the image: the worker has no network to download them. */
function prismaEngineEnv(): Record<string, string> {
  const keys = ['PRISMA_QUERY_ENGINE_LIBRARY', 'PRISMA_SCHEMA_ENGINE_BINARY', 'PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING'];
  return Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]!]));
}

async function exists(target: string): Promise<boolean> {
  try { await access(target); return true; } catch { return false; }
}

/** The fixed stack's dependencies are baked into the image; copy them into the per-execution volume once. */
async function prepareDependencies(): Promise<void> {
  const target = path.join(WORKSPACE, 'node_modules');
  if (await exists(path.join(target, '.bin', 'next'))) return;
  if (!(await exists(PREINSTALLED))) throw Object.assign(new Error('Preinstalled starter dependencies are missing from the worker image'), { code: 'WORKER_IMAGE_INVALID' });
  await new Promise<void>((resolve, reject) => {
    const child = spawn('cp', ['-R', '--preserve=mode,timestamps', `${PREINSTALLED}/.`, `${target}/`], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(Object.assign(new Error(`dependency copy exited ${code}`), { code: 'WORKER_DEPENDENCIES' })));
  });
}

async function main(): Promise<void> {
  send({ t: 'hello', protocol: WORKER_PROTOCOL_VERSION, node: process.version, uid: typeof process.getuid === 'function' ? process.getuid() : null });
  const job = JSON.parse(await readFile(JOB_PATH, 'utf8')) as WorkerJob;
  if (job.protocol !== WORKER_PROTOCOL_VERSION) throw Object.assign(new Error(`Unsupported job protocol ${job.protocol}`), { code: 'WORKER_PROTOCOL' });
  const cancel = new AbortController();
  const relay = new RelayModel(send);
  process.stdin.on('data', lineDecoder(value => {
    const message = value as WorkerInbound;
    if (message?.t === 'cancel') cancel.abort();
    else relay.handle(message);
  }, () => undefined));
  process.stdin.on('end', () => {
    relay.failAll('CONTROL_PLANE_GONE', 'The control plane closed the worker channel.');
    cancel.abort();
  });
  send({ t: 'event', kind: 'phase', phase: 'preparing' });
  await prepareDependencies();
  const model = job.gateway ? httpModel(job.gateway.url, job.gateway.capability) : relay;
  const result = await runCodingSession({
    job,
    root: WORKSPACE,
    model,
    emit: send,
    signal: cancel.signal,
    command: {
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME || '/tmp',
        NEXT_TELEMETRY_DISABLED: '1',
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
        CHECKPOINT_DISABLE: '1',
        DATABASE_URL: 'postgresql://deplai:deplai@127.0.0.1:5432/deplai?schema=public',
        AUTH_SECRET: 'worker-build-placeholder-not-a-runtime-secret',
        AUTH_TRUST_HOST: 'true',
        npm_config_update_notifier: 'false',
        ...prismaEngineEnv(),
      },
    },
  });
  send({ t: 'result', result });
}

const exitAfterFlush = (code: number) => { process.stdout.write('', () => process.exit(code)); };

main().then(
  () => exitAfterFlush(0),
  error => {
    send({ t: 'fatal', code: (error as { code?: string }).code || 'WORKER_FATAL', message: error instanceof Error ? error.message.slice(0, 1_000) : 'Worker failed' });
    exitAfterFlush(1);
  },
);
