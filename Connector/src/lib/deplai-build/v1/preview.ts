import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { dockerListArgs, dockerRunArgs, redactText, runDocker, type DockerRunSpec, type DockerText } from '../preview-docker';
import { freeLoopbackPort } from '../preview-http';
import { PREVIEW_ROUTER_SOURCE } from '../preview-router';
import { NEXTJS_V1_RUNTIME_IMAGE, previewOriginFor } from '../preview-runtime-types';
import { checkPackageJson, STACK_MANIFEST } from '../stack/manifest';
import { relaxPermissions } from '../worker/coding-worker';

/**
 * Preview runtime for the fixed nextjs-v1 stack, built from a materialized durable revision:
 * PostgreSQL on a private network, Prisma schema + seed, typecheck, `next build`,
 * `next start`, and one loopback-published router in front of the single application.
 * Setup and app containers run the locally built runtime image (pinned Node + OpenSSL +
 * starter dependencies), so no package is fetched at preview time.
 */

export const V1_PREVIEW_PHASES = ['prepare', 'database', 'db-init', 'seed', 'typecheck', 'build', 'start', 'router', 'health'] as const;
export type V1PreviewPhase = typeof V1_PREVIEW_PHASES[number];

export type V1PreviewFailureCode =
  | 'PREVIEW_INFRASTRUCTURE'
  | 'PREVIEW_MANIFEST_VIOLATION'
  | 'PREVIEW_DB_INIT_FAILED'
  | 'PREVIEW_SEED_FAILED'
  | 'PREVIEW_TYPECHECK_FAILED'
  | 'PREVIEW_BUILD_FAILED'
  | 'PREVIEW_START_FAILED'
  | 'PREVIEW_UNHEALTHY'
  | 'PREVIEW_CANCELLED';

export type V1PhaseResult = { phase: V1PreviewPhase; ok: boolean; exitCode: number | null; durationMs: number; logTail: string };

export type V1PreviewFailure = {
  code: V1PreviewFailureCode;
  phase: V1PreviewPhase;
  message: string;
  logTail: string;
  /** True when generated source caused it, so a repair task can act on it. */
  generatedCode: boolean;
};

export type PreviewAccount = { role: 'ADMIN' | 'USER'; email: string; password: string };

export type V1Preview = {
  previewId: string;
  executionId: string;
  conversationId: string;
  userId: string;
  revisionId: string;
  status: 'starting' | 'healthy' | 'failed' | 'stopped';
  origin: string | null;
  phases: V1PhaseResult[];
  failure: V1PreviewFailure | null;
  /** Preview-only accounts, random per preview and seeded through the preview environment. Never stored in source. */
  accounts: PreviewAccount[];
  image: { runtime: string; runtimeId: string | null; database: string };
  startedAt: string;
  readyAt: string | null;
};

export type StartV1PreviewInput = {
  userId: string;
  executionId: string;
  conversationId: string;
  revisionId: string;
  /** Materialized revision (host path). Read-only to the preview. */
  source: string;
  signal?: AbortSignal;
  onPhase?: (phase: V1PreviewPhase, state: 'started' | 'passed' | 'failed') => void;
};

type Names = { network: string; edge: string; db: string; app: string; router: string; volume: string; transient: string[] };
type Internal = { preview: V1Preview; names: Names; redact: string[]; env: Record<string, string>; routerDir: string | null };

const TOKEN = /^[A-Za-z0-9_-]{1,80}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const DATABASE_IMAGE = 'postgres:16-alpine' as const;
const RESOURCES = {
  db: { memoryMb: 512, cpus: 1, pids: 128 },
  setup: { memoryMb: 3072, cpus: 2, pids: 1024 },
  app: { memoryMb: 1024, cpus: 1, pids: 256 },
  router: { memoryMb: 128, cpus: 0.5, pids: 64 },
};
export const V1_PREVIEW_TIMEOUTS = { copyMs: 240_000, dbMs: 60_000, dbInitMs: 120_000, seedMs: 120_000, typecheckMs: 300_000, buildMs: 600_000, startMs: 60_000, healthMs: 90_000 };

const previews = new Map<string, Internal>();
const byExecution = new Map<string, string>();

export function getV1Preview(previewId: string): V1Preview | null {
  return previews.get(previewId)?.preview ?? null;
}

export function getV1PreviewByExecution(executionId: string): V1Preview | null {
  const id = byExecution.get(executionId);
  return id ? getV1Preview(id) : null;
}

export async function runtimeImagePresent(): Promise<string | null> {
  const inspected = await runDocker(['image', 'inspect', '--format', '{{.Id}}', NEXTJS_V1_RUNTIME_IMAGE], { timeoutMs: 20_000 });
  return inspected.ok ? inspected.text.trim() : null;
}

class PreviewStop extends Error {
  constructor(readonly failure: V1PreviewFailure) {
    super(failure.message);
  }
}

function tail(text: string, redact: string[], limit = 6_000): string {
  return redactText(text, redact).slice(-limit);
}

function labels(internal: Internal, service: string): Record<string, string> {
  const { preview } = internal;
  return {
    'deplai.preview': preview.previewId,
    'deplai.v1-preview': 'true',
    'deplai.execution': preview.executionId,
    'deplai.revision': preview.revisionId,
    'deplai.service': service,
    'deplai.started': String(Date.parse(preview.startedAt)),
  };
}

function hardened(internal: Internal, service: string, name: string, image: DockerRunSpec['image'], resources: { memoryMb: number; cpus: number; pids: number }): DockerRunSpec {
  return {
    name,
    image,
    network: internal.names.network,
    memoryMb: resources.memoryMb,
    cpus: resources.cpus,
    pids: resources.pids,
    env: {},
    command: [],
    labels: labels(internal, service),
    mounts: [],
    user: '10001:10001',
    readOnly: true,
    capDropAll: true,
    noNewPrivileges: true,
    tmpfs: ['/tmp:rw,exec,nosuid,size=512m'],
  };
}

async function phase(internal: Internal, name: V1PreviewPhase, input: StartV1PreviewInput, work: () => Promise<DockerText | void>, failure: { code: V1PreviewFailureCode; message: string; generatedCode: boolean }): Promise<void> {
  if (input.signal?.aborted) throw new PreviewStop({ code: 'PREVIEW_CANCELLED', phase: name, message: 'Preview start was cancelled.', logTail: '', generatedCode: false });
  const started = Date.now();
  input.onPhase?.(name, 'started');
  let result: DockerText | void;
  try {
    result = await work();
  } catch (error) {
    if (error instanceof PreviewStop) throw error;
    result = { ok: false, exitCode: null, text: error instanceof Error ? error.message : String(error), cancelled: false };
  }
  const ok = !result || result.ok;
  const logTail = result ? tail(result.text, internal.redact) : '';
  internal.preview.phases.push({ phase: name, ok, exitCode: result ? result.exitCode : 0, durationMs: Date.now() - started, logTail });
  input.onPhase?.(name, ok ? 'passed' : 'failed');
  if (result && (result.cancelled || input.signal?.aborted)) throw new PreviewStop({ code: 'PREVIEW_CANCELLED', phase: name, message: 'Preview start was cancelled.', logTail, generatedCode: false });
  if (!ok) throw new PreviewStop({ code: failure.code, phase: name, message: failure.message, logTail, generatedCode: failure.generatedCode });
}

async function run(internal: Internal, spec: DockerRunSpec, timeoutMs: number, signal?: AbortSignal): Promise<DockerText> {
  if (spec.remove) internal.names.transient.push(spec.name);
  return runDocker(dockerRunArgs(spec), { timeoutMs, signal, secrets: internal.redact });
}

function setupSpec(internal: Internal, step: string, command: string[]): DockerRunSpec {
  return {
    ...hardened(internal, `setup-${step}`, `${internal.names.app}-${step}`, NEXTJS_V1_RUNTIME_IMAGE, RESOURCES.setup),
    remove: true,
    workdir: '/app',
    env: { ...internal.env, NODE_ENV: step === 'build' ? 'production' : 'development' },
    mounts: [{ type: 'volume', source: internal.names.volume, target: '/app' }],
    command,
  };
}

async function hasMigrations(source: string): Promise<boolean> {
  const info = await stat(path.join(source, 'prisma', 'migrations')).catch(() => null);
  return Boolean(info?.isDirectory());
}

async function seedConfigured(source: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')) as { prisma?: { seed?: string } };
    return typeof pkg.prisma?.seed === 'string' && pkg.prisma.seed.length > 0;
  } catch {
    return false;
  }
}

async function probe(url: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; status: number | null; body: string }> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const body = (await response.text()).slice(0, 2_000);
    return { ok: response.status >= 200 && response.status < 400, status: response.status, body };
  } catch (error) {
    return { ok: false, status: null, body: error instanceof Error ? error.message : 'request failed' };
  }
}

export async function startV1Preview(input: StartV1PreviewInput): Promise<V1Preview> {
  if (!TOKEN.test(input.executionId) || !TOKEN.test(input.userId) || !DIGEST.test(input.revisionId)) throw new Error('Invalid preview identity.');
  const stampId = randomBytes(4).toString('hex');
  const prefix = `dv1-${input.executionId.slice(0, 8).toLowerCase()}-${stampId}`;
  const dbPassword = randomBytes(24).toString('base64url');
  const authSecret = randomBytes(32).toString('base64url');
  const accounts: PreviewAccount[] = [
    { role: 'ADMIN', email: `admin-${stampId}@preview.deplai.local`, password: randomBytes(12).toString('base64url') },
    { role: 'USER', email: `customer-${stampId}@preview.deplai.local`, password: randomBytes(12).toString('base64url') },
  ];
  const databaseUrl = `postgresql://app:${dbPassword}@db:5432/app?schema=public`;
  const preview: V1Preview = {
    previewId: randomUUID(),
    executionId: input.executionId,
    conversationId: input.conversationId,
    userId: input.userId,
    revisionId: input.revisionId,
    status: 'starting',
    origin: null,
    phases: [],
    failure: null,
    accounts,
    image: { runtime: NEXTJS_V1_RUNTIME_IMAGE, runtimeId: null, database: DATABASE_IMAGE },
    startedAt: new Date().toISOString(),
    readyAt: null,
  };
  const internal: Internal = {
    preview,
    names: { network: prefix, edge: `${prefix}-edge`, db: `${prefix}-db`, app: `${prefix}-app`, router: `${prefix}-router`, volume: `${prefix}-app`, transient: [] },
    redact: [dbPassword, authSecret, databaseUrl, ...accounts.map(item => item.password)],
    env: {
      HOME: '/tmp',
      NEXT_TELEMETRY_DISABLED: '1',
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
      CHECKPOINT_DISABLE: '1',
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: authSecret,
      AUTH_TRUST_HOST: 'true',
      DEPLAI_PREVIEW_ADMIN_EMAIL: accounts[0].email,
      DEPLAI_PREVIEW_ADMIN_PASSWORD: accounts[0].password,
      DEPLAI_PREVIEW_USER_EMAIL: accounts[1].email,
      DEPLAI_PREVIEW_USER_PASSWORD: accounts[1].password,
    },
    routerDir: null,
  };
  const previous = byExecution.get(input.executionId);
  if (previous) await stopV1Preview(previous);
  previews.set(preview.previewId, internal);
  byExecution.set(input.executionId, preview.previewId);
  const { names } = internal;
  try {
    await phase(internal, 'prepare', input, async () => {
      const violations = checkPackageJson(await readFile(path.join(input.source, 'package.json'), 'utf8'));
      if (violations.length) throw new PreviewStop({ code: 'PREVIEW_MANIFEST_VIOLATION', phase: 'prepare', message: `package.json drifted from the nextjs-v1 stack manifest: ${violations.map(item => `${item.package} (${item.reason})`).join(', ')}.`, logTail: '', generatedCode: true });
      const imageId = await runtimeImagePresent();
      if (!imageId) return { ok: false, exitCode: null, text: `The runtime image ${NEXTJS_V1_RUNTIME_IMAGE} is not built. Run: npx tsx scripts/build-coding-worker.ts`, cancelled: false };
      preview.image.runtimeId = imageId;
      await relaxPermissions(path.resolve(input.source));
      for (const [kind, name] of [['internal', names.network], ['edge', names.edge]] as const) {
        const args = ['network', 'create', ...(kind === 'internal' ? ['--internal'] : [])];
        for (const [key, value] of Object.entries(labels(internal, kind))) args.push('--label', `${key}=${value}`);
        const created = await runDocker([...args, name], { timeoutMs: 30_000, signal: input.signal });
        if (!created.ok) return created;
      }
      const volumeArgs = ['volume', 'create'];
      for (const [key, value] of Object.entries(labels(internal, 'app'))) volumeArgs.push('--label', `${key}=${value}`);
      const volume = await runDocker([...volumeArgs, names.volume], { timeoutMs: 30_000, signal: input.signal });
      if (!volume.ok) return volume;
      return run(internal, {
        ...hardened(internal, 'copy', `${names.app}-copy`, NEXTJS_V1_RUNTIME_IMAGE, RESOURCES.setup),
        network: 'none',
        remove: true,
        mounts: [{ type: 'bind', source: path.resolve(input.source), target: '/src', readonly: true }, { type: 'volume', source: names.volume, target: '/app' }],
        command: ['sh', '-c', 'set -e; cd /src; for entry in * .[!.]*; do case "$entry" in node_modules|.next|.git|"*"|".[!.]*") ;; *) cp -R "/src/$entry" /app/ ;; esac; done; cp -R /opt/deplai/starter/node_modules /app/node_modules'],
      }, V1_PREVIEW_TIMEOUTS.copyMs, input.signal);
    }, { code: 'PREVIEW_INFRASTRUCTURE', message: 'The preview workspace could not be prepared.', generatedCode: false });

    await phase(internal, 'database', input, async () => {
      const started = await run(internal, {
        ...hardened(internal, 'db', names.db, DATABASE_IMAGE, RESOURCES.db),
        alias: 'db',
        detached: true,
        user: undefined,
        readOnly: false,
        capAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'],
        tmpfs: ['/var/lib/postgresql/data:rw,size=512m', '/var/run/postgresql:rw,size=16m', '/tmp:rw,size=64m'],
        env: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: dbPassword, POSTGRES_DB: 'app' },
        command: ['-c', 'shared_buffers=64MB', '-c', 'max_connections=40', '-c', 'fsync=off'],
      }, 60_000, input.signal);
      if (!started.ok) return started;
      const deadline = Date.now() + V1_PREVIEW_TIMEOUTS.dbMs;
      let last: DockerText = started;
      while (Date.now() < deadline) {
        last = await runDocker(['exec', names.db, 'psql', '-U', 'app', '-d', 'app', '-tAc', 'SELECT 1'], { timeoutMs: 8_000, signal: input.signal, secrets: internal.redact });
        if (last.ok && /\b1\b/.test(last.text)) return last;
        if (last.cancelled) return last;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      return { ...last, ok: false };
    }, { code: 'PREVIEW_INFRASTRUCTURE', message: 'PostgreSQL did not become ready.', generatedCode: false });

    const migrations = await hasMigrations(input.source);
    await phase(internal, 'db-init', input, () => run(internal, setupSpec(internal, 'dbinit', ['sh', '-c',
      `set -e; npx prisma generate; ${migrations ? 'npx prisma migrate deploy' : 'npx prisma db push --skip-generate --accept-data-loss'}`]), V1_PREVIEW_TIMEOUTS.dbInitMs, input.signal),
    { code: 'PREVIEW_DB_INIT_FAILED', message: migrations ? 'prisma migrate deploy failed against the preview database.' : 'prisma db push failed against the preview database.', generatedCode: true });

    if (await seedConfigured(input.source)) {
      await phase(internal, 'seed', input, () => run(internal, setupSpec(internal, 'seed', ['npx', 'prisma', 'db', 'seed']), V1_PREVIEW_TIMEOUTS.seedMs, input.signal),
        { code: 'PREVIEW_SEED_FAILED', message: 'The preview seed (prisma db seed) failed.', generatedCode: true });
    }
    await phase(internal, 'typecheck', input, () => run(internal, setupSpec(internal, 'tsc', ['npx', 'tsc', '--noEmit']), V1_PREVIEW_TIMEOUTS.typecheckMs, input.signal),
      { code: 'PREVIEW_TYPECHECK_FAILED', message: 'TypeScript typecheck failed.', generatedCode: true });
    await phase(internal, 'build', input, () => run(internal, setupSpec(internal, 'build', ['npm', 'run', 'build']), V1_PREVIEW_TIMEOUTS.buildMs, input.signal),
      { code: 'PREVIEW_BUILD_FAILED', message: 'next build failed.', generatedCode: true });

    await phase(internal, 'start', input, () => run(internal, {
      ...hardened(internal, 'app', names.app, NEXTJS_V1_RUNTIME_IMAGE, RESOURCES.app),
      alias: 'app',
      detached: true,
      workdir: '/app',
      env: { ...internal.env, NODE_ENV: 'production', PORT: String(STACK_MANIFEST.preview.port), HOSTNAME: '0.0.0.0' },
      mounts: [{ type: 'volume', source: names.volume, target: '/app' }],
      command: ['npm', 'run', 'start', '--', '-p', String(STACK_MANIFEST.preview.port), '-H', '0.0.0.0'],
    }, V1_PREVIEW_TIMEOUTS.startMs, input.signal), { code: 'PREVIEW_START_FAILED', message: 'next start did not launch.', generatedCode: true });

    await phase(internal, 'router', input, async () => {
      const { mkdtemp, writeFile } = await import('node:fs/promises');
      const os = await import('node:os');
      internal.routerDir = await mkdtemp(path.join(os.tmpdir(), 'deplai-v1-router-'));
      await writeFile(path.join(internal.routerDir, 'router.mjs'), PREVIEW_ROUTER_SOURCE, 'utf8');
      const port = await freeLoopbackPort();
      const started = await run(internal, {
        ...hardened(internal, 'router', names.router, NEXTJS_V1_RUNTIME_IMAGE, RESOURCES.router),
        network: names.edge,
        detached: true,
        tmpfs: ['/tmp:rw,nosuid,size=16m'],
        publish: { hostIp: '127.0.0.1', hostPort: port, containerPort: 3000 },
        env: {
          HOME: '/tmp',
          DEPLAI_WEB_URL: `http://app:${STACK_MANIFEST.preview.port}`,
          DEPLAI_API_URL: `http://app:${STACK_MANIFEST.preview.port}`,
          DEPLAI_PREVIEW_ID: preview.previewId,
          DEPLAI_EXECUTION_ID: preview.executionId,
          DEPLAI_REVISION_ID: preview.revisionId,
        },
        mounts: [{ type: 'bind', source: internal.routerDir, target: '/opt/deplai-router', readonly: true }],
        command: ['node', '/opt/deplai-router/router.mjs'],
      }, 60_000, input.signal);
      if (!started.ok) return started;
      const connected = await runDocker(['network', 'connect', names.network, names.router], { timeoutMs: 20_000, signal: input.signal });
      if (!connected.ok) return connected;
      preview.origin = previewOriginFor({ mode: 'local-loopback', previewId: preview.previewId, port });
    }, { code: 'PREVIEW_INFRASTRUCTURE', message: 'The preview router could not start.', generatedCode: false });

    await phase(internal, 'health', input, async () => {
      const deadline = Date.now() + V1_PREVIEW_TIMEOUTS.healthMs;
      let summary = 'health check did not run';
      while (Date.now() < deadline) {
        if (input.signal?.aborted) return { ok: false, exitCode: null, text: 'cancelled', cancelled: true };
        const health = await probe(`${preview.origin}${STACK_MANIFEST.preview.healthPath}`, 8_000, input.signal);
        const home = health.ok ? await probe(`${preview.origin}/`, 15_000, input.signal) : null;
        summary = `GET ${STACK_MANIFEST.preview.healthPath} -> ${health.status ?? 'no response'} ${health.body.slice(0, 200)}${home ? `; GET / -> ${home.status ?? 'no response'}` : ''}`;
        if (health.ok && /"db"\s*:\s*"ok"/.test(health.body) && home?.ok) return { ok: true, exitCode: 0, text: summary, cancelled: false };
        const exited = await runDocker(['inspect', '--format', '{{.State.Running}}', names.app], { timeoutMs: 10_000, secrets: internal.redact });
        if (exited.ok && exited.text.trim() === 'false') {
          const logs = await runDocker(['logs', '--tail', '80', names.app], { timeoutMs: 15_000, secrets: internal.redact });
          return { ok: false, exitCode: 1, text: `The application process exited.\n${logs.text}`, cancelled: false };
        }
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
      const logs = await runDocker(['logs', '--tail', '80', names.app], { timeoutMs: 15_000, secrets: internal.redact });
      return { ok: false, exitCode: 1, text: `${summary}\n${logs.text}`, cancelled: false };
    }, { code: 'PREVIEW_UNHEALTHY', message: 'The application did not pass its health check (/api/health with database, and the home page).', generatedCode: true });

    preview.status = 'healthy';
    preview.readyAt = new Date().toISOString();
    return preview;
  } catch (error) {
    preview.failure = error instanceof PreviewStop
      ? error.failure
      : { code: 'PREVIEW_INFRASTRUCTURE', phase: preview.phases.at(-1)?.phase ?? 'prepare', message: error instanceof Error ? redactText(error.message, internal.redact).slice(0, 500) : 'Preview failed.', logTail: '', generatedCode: false };
    preview.status = 'failed';
    await teardown(internal);
    return preview;
  }
}

async function teardown(internal: Internal): Promise<void> {
  const { names } = internal;
  const containers = [names.router, names.app, names.db, ...names.transient];
  await runDocker(['rm', '-f', ...containers], { timeoutMs: 60_000, secrets: internal.redact });
  await runDocker(['network', 'rm', names.edge, names.network], { timeoutMs: 30_000 });
  await runDocker(['volume', 'rm', '-f', names.volume], { timeoutMs: 60_000 });
  if (internal.routerDir) {
    const { rm } = await import('node:fs/promises');
    await rm(internal.routerDir, { recursive: true, force: true }).catch(() => undefined);
    internal.routerDir = null;
  }
}

/** Destroys every container, network and volume of one preview. */
export async function stopV1Preview(previewId: string): Promise<void> {
  const internal = previews.get(previewId);
  if (!internal) return;
  await teardown(internal);
  internal.preview.status = internal.preview.status === 'failed' ? 'failed' : 'stopped';
  internal.preview.origin = null;
  if (byExecution.get(internal.preview.executionId) === previewId) byExecution.delete(internal.preview.executionId);
}

export async function stopV1PreviewsForExecution(executionId: string): Promise<void> {
  const id = byExecution.get(executionId);
  if (id) await stopV1Preview(id);
  if (!TOKEN.test(executionId)) return;
  for (const kind of ['container', 'network', 'volume'] as const) {
    const listed = await runDocker(dockerListArgs(kind, ['label=deplai.v1-preview=true', `label=deplai.execution=${executionId}`]), { timeoutMs: 20_000 });
    const ids = listed.ok ? listed.text.split(/\s+/).filter(Boolean) : [];
    if (!ids.length) continue;
    await runDocker(kind === 'container' ? ['rm', '-f', ...ids] : [kind, 'rm', ...(kind === 'volume' ? ['-f'] : []), ...ids], { timeoutMs: 60_000 });
  }
}

export async function stopV1PreviewsForConversation(conversationId: string): Promise<void> {
  const executions = new Set([...previews.values()].filter(item => item.preview.conversationId === conversationId).map(item => item.preview.executionId));
  for (const executionId of executions) await stopV1PreviewsForExecution(executionId);
}

export async function stopAllV1Previews(): Promise<void> {
  for (const id of [...previews.keys()]) await stopV1Preview(id).catch(() => undefined);
}
