/**
 * Deplai-owned preview runtime.
 * Install containers use the Docker bridge network so npm and pip can download.
 * PostgreSQL, FastAPI, and Next.js then use a private internal network with no published ports.
 * Docker drops published ports on internal networks, so the Deplai-owned router
 * joins a separate non-internal edge network and publishes 127.0.0.1 only.
 * After it starts, the router is attached to the internal network to reach the app.
 * The router can therefore reach the host network. Generated services cannot.
 * Generated code does not choose the image, command, mount, or environment.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runtimeStageNotice, type ActivityNotice, type RuntimeStageLabel } from './execution-progress';
import { dockerAvailable, dockerListArgs, dockerRunArgs, redactText, runDocker, type DockerMount, type DockerRunSpec, type DockerText } from './preview-docker';
import { freeLoopbackPort, probeHttpHealth } from './preview-http';
import { claimPreviewOrigin, getRuntime, getRuntimeByExecution, listRuntimes, registerRuntime, retargetRuntime } from './preview-registry';
import { PREVIEW_ROUTER_SOURCE } from './preview-router';
import { CONTROL_PLANE_SECRET_KEYS, generatedDatabaseUrl, type PreviewIdentity } from './preview-sandbox';
import {
  PREVIEW_TIMEOUTS,
  RUNTIME_RESOURCES,
  previewFailure,
  previewOriginFor,
  serviceHealth,
  type PreviewFailure,
  type RuntimeLogName,
  type RuntimeRecord,
  type RuntimeStatus,
} from './preview-runtime-types';

type SecretBag = { redact: string[]; control: string[]; databaseUrl: string; sessionSecret: string };
const secrets = new WeakMap<RuntimeRecord, SecretBag>();
const checkpoints = new WeakMap<RuntimeRecord, (notice: ActivityNotice) => void>();

export type PreviewRequester = { userId: string; projectId?: string };
export type StartPreviewInput = {
  identity: PreviewIdentity;
  ownerUserId: string;
  workspace: string;
  ownerLabel?: string;
  previewId?: string;
  signal?: AbortSignal;
  controlEnv?: Record<string, string | undefined>;
  onCheckpoint?: (notice: ActivityNotice) => void;
  cache?: { pip?: string; npm?: string };
};

export type PublicPreviewStatus = {
  previewId: string;
  runtimeId: string;
  projectId: string;
  conversationId: string;
  executionId: string;
  specVersion: number;
  revisionId: string;
  status: RuntimeStatus;
  origin: string | null;
  startedAt: string;
  health: RuntimeRecord['health'];
  migrationPassed: boolean;
  browserPassed: boolean;
  desktopScreenshot: boolean;
  mobileScreenshot: boolean;
  failure: PreviewFailure | null;
  stages: RuntimeRecord['stages'];
};

export type IsolationReport = {
  ok: boolean;
  reasons: string[];
  socketAbsent: boolean;
  databasePrivate: boolean;
  apiPrivate: boolean;
  routerLoopback: boolean;
  bindsContained: boolean;
  deniedEnv: string[];
};

class RuntimeStop extends Error {
  constructor(public failure: PreviewFailure | null, public cancelled = false) {
    super(failure?.message || 'Preview runtime was cancelled.');
    this.name = 'RuntimeStop';
  }
}

let shutdownHooked = false;

export function installPreviewShutdownHook(): void {
  if (shutdownHooked) return;
  shutdownHooked = true;
  process.once('SIGTERM', () => { void stopAllActive(); });
}

export class PreviewRuntimeManager {
  async prepare(input: StartPreviewInput): Promise<RuntimeRecord> {
    installPreviewShutdownHook();
    const record = createRecord(input);
    registerRuntime(record);
    rememberSecrets(record, input.controlEnv ?? process.env);
    await mkdir(path.join(input.workspace, '.deplai-runtime'), { recursive: true });
    await writeFile(path.join(input.workspace, '.deplai-runtime', 'router.mjs'), PREVIEW_ROUTER_SOURCE, 'utf8');
    return record;
  }

  async start(input: StartPreviewInput): Promise<RuntimeRecord> {
    const existing = getRuntimeByExecution(input.identity.executionId);
    const record = existing ?? await this.prepare(input);
    if (input.onCheckpoint) checkpoints.set(record, input.onCheckpoint);
    if (existing) record.deadlineMs = Date.now() + PREVIEW_TIMEOUTS.overallMs;
    try {
      await boot(record, input.signal);
      record.status = 'healthy';
      return record;
    } catch (error) {
      if (error instanceof RuntimeStop) {
        record.cancelled = error.cancelled || Boolean(input.signal?.aborted);
        record.failure = error.failure;
        record.status = record.cancelled ? 'stopped' : 'failed';
      } else if (!record.failure) {
        record.failure = previewFailure('INFRASTRUCTURE_UNAVAILABLE', 'runtime', error instanceof Error ? error.message : 'Preview runtime failed');
        record.status = 'failed';
      }
      return record;
    } finally {
      if (record.status !== 'healthy') await this.cleanup(record.runtimeId);
    }
  }

  async waitUntilHealthy(runtimeId: string, signal?: AbortSignal): Promise<RuntimeRecord> {
    const record = required(runtimeId);
    const deadline = Date.now() + PREVIEW_TIMEOUTS.frontendStartupMs;
    while (Date.now() < deadline) {
      if (signal?.aborted || record.cancelled) throw new RuntimeStop(null, true);
      if (record.status === 'healthy') return record;
      if (record.status === 'failed' || record.status === 'stopped') return record;
      await pause(400);
    }
    return record;
  }

  status(executionId: string, requester: PreviewRequester): PublicPreviewStatus | null {
    const record = getRuntimeByExecution(executionId);
    if (!record || !allowed(record, requester)) return null;
    return publicStatus(record);
  }

  logs(executionId: string, requester: PreviewRequester): Record<RuntimeLogName, string> | null {
    const record = getRuntimeByExecution(executionId);
    if (!record || !allowed(record, requester)) return null;
    const bag = secrets.get(record);
    return {
      postgres: redactText(record.logs.postgres, bag?.redact ?? []),
      api: redactText(record.logs.api, bag?.redact ?? []),
      web: redactText(record.logs.web, bag?.redact ?? []),
      router: redactText(record.logs.router, bag?.redact ?? []),
    };
  }

  async restartService(runtimeId: string, service: 'web' | 'api' | 'postgres', signal?: AbortSignal): Promise<RuntimeRecord> {
    const record = required(runtimeId);
    if (record.cancelled || record.cleaned || record.status === 'stopped') throw new RuntimeStop(null, true);
    const before = { ...record.containerIds };
    if (service === 'web') {
      await removeContainer(record.names.web, bagOf(record));
      await copyTree(record, 'web', signal);
      await buildWeb(record, signal);
      await startWeb(record, signal);
      await waitFrontend(record, signal);
      if (before.postgres && record.containerIds.postgres !== before.postgres) throw new Error('Frontend restart replaced PostgreSQL.');
      if (before.api && record.containerIds.api !== before.api) throw new Error('Frontend restart replaced FastAPI.');
      return record;
    }
    if (service === 'api') {
      await removeContainer(record.names.api, bagOf(record));
      await copyTree(record, 'api', signal);
      await startApi(record, signal);
      await waitApi(record, signal);
      return record;
    }
    await removeContainer(record.names.postgres, bagOf(record));
    await startPostgres(record, signal);
    await waitPostgres(record, signal);
    return record;
  }

  async stop(runtimeId: string): Promise<void> {
    const record = getRuntime(runtimeId);
    if (!record) return;
    record.cancelled = true;
    record.status = 'stopped';
    await this.cleanup(runtimeId);
  }

  async cleanup(runtimeId: string): Promise<void> {
    const record = getRuntime(runtimeId);
    if (!record || record.cleaned) return;
    try {
      await freezeLogs(record);
      const names = [record.names.router, record.names.web, record.names.api, record.names.postgres, ...record.names.transient];
      for (const name of names) await removeContainer(name, bagOf(record));
      await removeIfPresent(['network', 'rm', record.names.edge], bagOf(record));
      await removeIfPresent(['network', 'rm', record.names.network], bagOf(record));
      for (const volume of Object.values(record.names.volumes)) await removeIfPresent(['volume', 'rm', volume], bagOf(record));
      record.cleaned = true;
      record.origin = null;
      if (record.status === 'healthy') record.status = 'stopped';
    } catch (error) {
      record.cleanupFailure = previewFailure('PREVIEW_CLEANUP_FAILED', 'cleanup', error instanceof Error ? error.message : 'Preview cleanup failed');
    }
  }

  attachBrowser(runtimeId: string, revisionId: string, evidence: { ok: boolean; desktop: boolean; mobile: boolean }): boolean {
    const record = getRuntime(runtimeId);
    if (!record || record.identity.revisionId !== revisionId || record.cancelled || record.status !== 'healthy') return false;
    record.browser = evidence;
    return true;
  }

  retarget(executionId: string, revisionId: string): boolean {
    return retargetRuntime(executionId, revisionId);
  }

  async isolationReport(runtimeId: string): Promise<IsolationReport> {
    const record = required(runtimeId);
    const reasons: string[] = [];
    const denied = new Set<string>();
    let socketAbsent = true;
    let bindsContained = true;
    let databasePrivate = true;
    let apiPrivate = true;
    let routerLoopback = false;
    const bag = bagOf(record);
    for (const name of ['postgres', 'api', 'web', 'router'] as const) {
      const inspected = await runDocker(['inspect', record.names[name]], { timeoutMs: 20_000, secrets: bag.redact });
      if (!inspected.ok) {
        reasons.push(`${name} inspection failed`);
        continue;
      }
      const body = JSON.parse(inspected.text) as InspectShape[];
      const item = body[0];
      const env = item?.Config?.Env ?? [];
      for (const entry of env) {
        const key = entry.split('=')[0] ?? '';
        if (key !== 'DATABASE_URL' && (CONTROL_PLANE_SECRET_KEYS as readonly string[]).includes(key)) denied.add(key);
        const value = entry.slice(key.length + 1);
        if (bag.control.some(secret => secret.length >= 8 && value.includes(secret))) reasons.push(`${name} received a control-plane secret`);
      }
      if (name !== 'api' && env.some(entry => entry.startsWith('DATABASE_URL='))) reasons.push(`${name} received the database URL`);
      if (name === 'api' && !env.some(entry => entry.startsWith('DATABASE_URL='))) reasons.push('FastAPI is missing its database URL');
      const ports = published(item);
      if (name === 'postgres' && ports.length) databasePrivate = false;
      if (name === 'api' && ports.length) apiPrivate = false;
      if (name === 'web' && ports.length) reasons.push('Next.js is published on the host');
      if (name === 'router') routerLoopback = ports.length > 0 && ports.every(port => port.startsWith('127.0.0.1:'));
      for (const mount of item?.Mounts ?? []) {
        const source = mount.Source ?? '';
        if (/docker\.sock/i.test(source) || /docker\.sock/i.test(mount.Destination ?? '')) socketAbsent = false;
        if (mount.Type === 'bind' && !bindContained(source, record.workspace)) bindsContained = false;
        if (mount.Type === 'volume' && mount.Name && !mount.Name.startsWith(record.names.network)) reasons.push(`${name} uses an unexpected volume`);
      }
      const binds = item?.HostConfig?.Binds ?? [];
      if (binds.some(bind => /docker\.sock/i.test(bind))) socketAbsent = false;
      if (item?.HostConfig?.Privileged) reasons.push(`${name} is privileged`);
      if (!item?.HostConfig?.Memory) reasons.push(`${name} has no memory limit`);
    }
    const socketProbe = await runDocker(['exec', record.names.api, 'python', '-c', 'import os; print(os.path.exists("/var/run/docker.sock"))'], { timeoutMs: 20_000, secrets: bag.redact });
    if (socketProbe.ok && /true/i.test(socketProbe.text)) socketAbsent = false;
    if (!databasePrivate) reasons.push('PostgreSQL is published on the host');
    if (!apiPrivate) reasons.push('FastAPI is published on the host');
    if (!routerLoopback) reasons.push('Preview router is not bound to loopback');
    if (!socketAbsent) reasons.push('Docker socket is present');
    if (!bindsContained) reasons.push('A host bind escapes the runtime workspace');
    if (denied.size) reasons.push('A control-plane environment key is present');
    return { ok: reasons.length === 0, reasons, socketAbsent, databasePrivate, apiPrivate, routerLoopback, bindsContained, deniedEnv: [...denied] };
  }
}

export async function stopRuntimesForConversation(conversationId: string): Promise<{ ok: boolean }> {
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(conversationId)) return { ok: false };
  let ok = true;
  for (const record of listRuntimes()) {
    if (record.identity.conversationId !== conversationId || record.cleaned) continue;
    const manager = new PreviewRuntimeManager();
    await manager.cleanup(record.runtimeId);
    if (record.cleanupFailure) ok = false;
  }
  if (!(await dockerAvailable())) return { ok };
  const removed = await removeLabeled(['label=deplai.preview=true', `label=deplai.conversation=${conversationId}`]);
  return { ok: ok && removed };
}

export async function cleanupOrphans(options: { owner: string; olderThanMs: number; activeExecutionIds?: string[] }): Promise<void> {
  if (!/^[a-z0-9-]{1,40}$/.test(options.owner)) throw new Error('Invalid preview owner label.');
  const active = new Set(options.activeExecutionIds ?? listRuntimes().filter(item => !item.cleaned).map(item => item.identity.executionId));
  const filters = ['label=deplai.preview=true', `label=deplai.owner=${options.owner}`];
  const listed = await runDocker(dockerListArgs('container', filters).concat(['--format', '{{.ID}}\t{{.Label "deplai.execution"}}\t{{.Label "deplai.started"}}']), { timeoutMs: 20_000 });
  if (!listed.ok && !/no such/i.test(listed.text)) return;
  const now = Date.now();
  for (const line of listed.text.split(/\r?\n/)) {
    const [id, executionId, started] = line.split('\t');
    if (!id) continue;
    if (executionId && active.has(executionId)) continue;
    const age = now - Number(started || 0);
    if (options.olderThanMs > 0 && age < options.olderThanMs) continue;
    await runDocker(['rm', '-f', id], { timeoutMs: 20_000 });
  }
  await removeLabeled(filters);
}

export async function stopAllActive(): Promise<void> {
  const manager = new PreviewRuntimeManager();
  for (const record of listRuntimes()) {
    if (!record.cleaned) await manager.cleanup(record.runtimeId);
  }
}

export function schemaTableNames(sql: string): string[] {
  const names: string[] = [];
  const pattern = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?("?)([a-zA-Z_][a-zA-Z0-9_]*)\1/gi;
  for (const match of sql.matchAll(pattern)) names.push(match[2].toLowerCase());
  return [...new Set(names)];
}

export function dependencyProblems(requirements: string, packageJson: string): string | null {
  for (const line of requirements.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.includes('..') || /file:/i.test(trimmed) || trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || /^-e\b/.test(trimmed) || /^-c\b/.test(trimmed)) {
      return 'requirements.txt contains an unsafe dependency reference.';
    }
  }
  try {
    const parsed = JSON.parse(packageJson) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    for (const version of Object.values({ ...parsed.dependencies, ...parsed.devDependencies })) {
      if (typeof version !== 'string' || /^(file:|link:|portal:|git\+|github:)/i.test(version) || version.includes('..')) return 'package.json contains an unsafe dependency.';
    }
  } catch {
    return null;
  }
  return null;
}

async function boot(record: RuntimeRecord, signal: AbortSignal | undefined): Promise<void> {
  emit(record, 'Preparing preview environment');
  if (!(await dockerAvailable(signal))) throw new RuntimeStop(previewFailure('INFRASTRUCTURE_UNAVAILABLE', 'docker', 'Docker is not available, so the preview runtime was not started.'));
  guard(record, signal);
  const requirements = await readFile(path.join(record.workspace, 'apps', 'api', 'requirements.txt'), 'utf8').catch(() => '');
  const packageJson = await readFile(path.join(record.workspace, 'apps', 'web', 'package.json'), 'utf8').catch(() => '');
  const main = await readFile(path.join(record.workspace, 'apps', 'api', 'main.py'), 'utf8').catch(() => '');
  const problem = dependencyProblems(requirements, packageJson || '{}');
  if (!/FastAPI\s*\(/.test(main)) throw new RuntimeStop(previewFailure('PREVIEW_BACKEND_START_FAILED', 'backend', 'apps/api/main.py does not create a FastAPI application.', 'api'));
  if (problem && /requirements\.txt/.test(problem)) throw new RuntimeStop(previewFailure('PREVIEW_BACKEND_START_FAILED', 'backend', problem, 'api'));
  emit(record, 'Pulling runtime image');
  for (const image of ['postgres:16-alpine', 'python:3.12-slim', 'node:22-alpine'] as const) {
    const present = await runDocker(['image', 'inspect', image], { timeoutMs: 20_000, signal, secrets: bagOf(record).redact });
    if (present.ok) {
      record.logs.router = appendLog(record.logs.router, `image ${image} present`, bagOf(record).redact);
      continue;
    }
    const pulled = await runDocker(['pull', image], { timeoutMs: PREVIEW_TIMEOUTS.imagePullMs, signal, secrets: bagOf(record).redact });
    record.logs.router = appendLog(record.logs.router, pulled.ok ? `image ${image} pulled` : pulled.text, bagOf(record).redact);
    if (pulled.cancelled) throw new RuntimeStop(null, true);
    if (!pulled.ok) throw new RuntimeStop(previewFailure('PREVIEW_IMAGE_PULL_FAILED', 'image', `Could not pull ${image}. ${pulled.text}`, 'runtime'));
  }
  await createNetwork(record, signal);
  await createVolumes(record, signal);
  await ensureCaches(record, signal);
  emit(record, 'Starting PostgreSQL');
  await startPostgres(record, signal);
  await waitPostgres(record, signal);
  emit(record, 'Applying database schema');
  await applySchema(record, signal);
  await copyTree(record, 'api', signal);
  const pip = await runPhase(record, pipSpec(record), { timeoutMs: PREVIEW_TIMEOUTS.dependencyInstallMs, signal, phase: 'backend-install', log: 'api', code: 'PREVIEW_BACKEND_START_FAILED' });
  if (!pip.ok) throw new RuntimeStop(previewFailure('PREVIEW_BACKEND_START_FAILED', 'backend-install', pip.text || 'Python dependencies failed to install', 'api'));
  emit(record, 'Starting FastAPI');
  await startApi(record, signal);
  emit(record, 'Waiting for API health');
  await waitApi(record, signal);
  if (problem && /package\.json/.test(problem)) throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_BUILD_FAILED', 'frontend-build', problem, 'web'));
  emit(record, 'Starting Next.js');
  await copyTree(record, 'web', signal);
  await buildWeb(record, signal);
  await startWeb(record, signal);
  await startRouter(record, signal);
  emit(record, 'Waiting for frontend');
  await waitFrontend(record, signal);
  emit(record, 'Preview ready');
}

async function buildWeb(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const installed = await runDocker(['run', '--rm', '--network', 'none', '--memory', '128m', '--pids-limit', '32', '--user', '1000:1000', '--mount', `type=volume,source=${record.names.volumes.web},target=/app,readonly`, 'node:22-alpine', 'sh', '-c', 'test -f /app/node_modules/next/package.json'], { timeoutMs: 60_000, signal, secrets: bagOf(record).redact });
  if (!installed.ok) {
    const install = await runPhase(record, webCommand(record, ['npm', 'install', '--include=dev', '--no-audit', '--no-fund'], true), { timeoutMs: PREVIEW_TIMEOUTS.dependencyInstallMs, signal, phase: 'frontend-install', log: 'web', code: 'PREVIEW_FRONTEND_BUILD_FAILED' });
    if (!install.ok) throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_BUILD_FAILED', 'frontend-install', install.text || 'npm install failed', 'web'));
  }
  const built = await runPhase(record, webCommand(record, ['npx', '--no-install', 'next', 'build'], true), { timeoutMs: PREVIEW_TIMEOUTS.frontendBuildMs, signal, phase: 'frontend-build', log: 'web', code: 'PREVIEW_FRONTEND_BUILD_FAILED' });
  noteRunner(record, 'next-build', built.ok, built.exitCode, built.text || 'Next build finished.');
  if (!built.ok) throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_BUILD_FAILED', 'frontend-build', built.text || 'Next.js build failed', 'web'));
  const typecheck = await runPhase(record, webCommand(record, ['sh', '-c', 'if test -f tsconfig.json; then npx --no-install tsc --noEmit --pretty false; else exit 0; fi'], true), { timeoutMs: PREVIEW_TIMEOUTS.frontendBuildMs, signal, phase: 'frontend-typecheck', log: 'web', code: 'PREVIEW_FRONTEND_BUILD_FAILED' });
  noteRunner(record, 'typescript-typecheck', typecheck.ok, typecheck.exitCode, typecheck.text || 'Typecheck finished.');
  if (!typecheck.ok) throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_BUILD_FAILED', 'frontend-typecheck', typecheck.text || 'Typecheck failed', 'web'));
}

async function startPostgres(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const password = bagOf(record).databaseUrl.match(/preview:([^@]+)@/)?.[1] ?? '';
  const result = await runPhase(record, {
    ...base(record, 'postgres', 'postgres:16-alpine', RUNTIME_RESOURCES.postgres),
    alias: 'postgres',
    detached: true,
    env: { POSTGRES_USER: 'preview', POSTGRES_PASSWORD: decodeURIComponent(password), POSTGRES_DB: 'preview' },
    mounts: [{ type: 'volume', source: record.names.volumes.pg, target: '/var/lib/postgresql/data' }],
    capDropAll: true,
    capAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'],
    command: ['-c', 'shared_buffers=64MB', '-c', 'max_connections=30'],
  }, { timeoutMs: 60_000, signal, phase: 'database', log: 'postgres', code: 'PREVIEW_DATABASE_START_FAILED' });
  if (!result.ok) throw new RuntimeStop(previewFailure('PREVIEW_DATABASE_START_FAILED', 'database', result.text || 'PostgreSQL did not start', 'postgres'));
  record.containerIds.postgres = await containerId(record.names.postgres, bagOf(record));
  record.health.database = { status: 'starting', checkedAt: null };
}

async function waitPostgres(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const ready = await poll(record, signal, PREVIEW_TIMEOUTS.databaseStartupMs, async () => {
    const isReady = await runDocker(['exec', record.names.postgres, 'pg_isready', '-U', 'preview', '-d', 'preview'], { timeoutMs: 8_000, signal, secrets: bagOf(record).redact });
    if (!isReady.ok) return isReady;
    return runDocker(['exec', record.names.postgres, 'psql', '-U', 'preview', '-d', 'preview', '-tAc', 'SELECT 1'], { timeoutMs: 8_000, signal, secrets: bagOf(record).redact });
  });
  if (!ready.ok || !/\b1\b/.test(ready.text)) {
    record.health.database = { status: 'failed', checkedAt: stamp() };
    throw new RuntimeStop(previewFailure('PREVIEW_DATABASE_START_FAILED', 'database', ready.text || 'PostgreSQL did not accept a query', 'postgres'));
  }
  record.health.database = { status: 'healthy', checkedAt: stamp(), url: 'postgres:5432' };
}

async function applySchema(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const files = await schemaFiles(record.workspace);
  if (!files.length) throw new RuntimeStop(previewFailure('PREVIEW_MIGRATION_FAILED', 'migration', 'database/schema.sql is missing', 'postgres'));
  let combined = '';
  for (const file of files) {
    const sql = await readFile(file, 'utf8');
    combined += `\n${sql}`;
    const script = path.join(record.workspace, '.deplai-runtime', 'apply.sql');
    await writeFile(script, sql, 'utf8');
    const copied = await runDocker(['cp', script, `${record.names.postgres}:/tmp/apply.sql`], { timeoutMs: PREVIEW_TIMEOUTS.migrationMs, signal, secrets: bagOf(record).redact });
    if (!copied.ok) throw new RuntimeStop(previewFailure('PREVIEW_MIGRATION_FAILED', 'migration', copied.text || 'Could not copy the schema into PostgreSQL', 'postgres'));
    const applied = await runDocker(['exec', record.names.postgres, 'psql', '-U', 'preview', '-d', 'preview', '-v', 'ON_ERROR_STOP=1', '-f', '/tmp/apply.sql'], { timeoutMs: PREVIEW_TIMEOUTS.migrationMs, signal, secrets: bagOf(record).redact });
    record.logs.postgres = appendLog(record.logs.postgres, applied.text, bagOf(record).redact);
    if (!applied.ok) {
      record.migration = { ok: false, summary: applied.text || 'Migration failed' };
      throw new RuntimeStop(previewFailure('PREVIEW_MIGRATION_FAILED', 'migration', record.migration.summary, 'postgres'));
    }
  }
  const names = schemaTableNames(combined);
  for (const table of names) {
    const check = await runDocker(['exec', record.names.postgres, 'psql', '-U', 'preview', '-d', 'preview', '-tAc', `SELECT to_regclass('public.${table}')`], { timeoutMs: 15_000, signal, secrets: bagOf(record).redact });
    if (!check.ok || !new RegExp(`\\b${table}\\b`, 'i').test(check.text)) {
      record.migration = { ok: false, summary: `Schema verification did not find ${table}.` };
      throw new RuntimeStop(previewFailure('PREVIEW_MIGRATION_FAILED', 'migration', record.migration.summary, 'postgres'));
    }
  }
  record.migration = { ok: true, summary: names.length ? `Applied tables: ${names.join(', ')}` : 'Applied SQL.' };
  noteRunner(record, 'postgres-migration', true, 0, record.migration.summary);
}

async function startApi(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const bag = bagOf(record);
  const result = await runPhase(record, {
    ...base(record, 'api', 'python:3.12-slim', RUNTIME_RESOURCES.api),
    alias: 'api',
    user: '1000:1000',
    readOnly: true,
    detached: true,
    noNewPrivileges: true,
    capDropAll: true,
    workdir: '/app',
    tmpfs: ['/tmp:rw,nosuid,size=256m'],
    env: {
      HOME: '/tmp',
      DATABASE_URL: bag.databaseUrl,
      APP_SESSION_SECRET: bag.sessionSecret,
      PYTHONPATH: '/opt/venv',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
      PREVIEW_ID: record.previewId,
      EXECUTION_ID: record.identity.executionId,
      REVISION_ID: record.identity.revisionId,
    },
    mounts: [
      { type: 'volume', source: record.names.volumes.api, target: '/app', readonly: true },
      { type: 'volume', source: record.names.volumes.venv, target: '/opt/venv' },
    ],
    command: ['python', '-m', 'uvicorn', 'main:app', '--host', '0.0.0.0', '--port', '8000'],
  }, { timeoutMs: 60_000, signal, phase: 'backend', log: 'api', code: 'PREVIEW_BACKEND_START_FAILED' });
  if (!result.ok) throw new RuntimeStop(previewFailure('PREVIEW_BACKEND_START_FAILED', 'backend', result.text || 'FastAPI did not start', 'api'));
  record.containerIds.api = await containerId(record.names.api, bag);
  record.health.backend = { status: 'starting', checkedAt: null, url: 'http://api:8000' };
}

async function waitApi(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const ready = await poll(record, signal, PREVIEW_TIMEOUTS.backendStartupMs, async () => {
    const running = await runDocker(['inspect', '--format', '{{.State.Running}}', record.names.api], { timeoutMs: 8_000, signal, secrets: bagOf(record).redact });
    if (running.text.trim() === 'false') return { ok: false, exitCode: 1, text: 'FastAPI process exited', cancelled: false };
    return runDocker(['exec', record.names.api, 'python', '-c', "import urllib.request; r=urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=5); raise SystemExit(0 if r.status==200 else 1)"], { timeoutMs: 15_000, signal, secrets: bagOf(record).redact });
  });
  if (!ready.ok) {
    const exited = /exited|not running/i.test(ready.text);
    record.health.backend = { status: 'failed', checkedAt: stamp(), url: 'http://api:8000' };
    const tail = exited ? await exitedLogTail(record, 'api', signal) : '';
    throw new RuntimeStop(previewFailure(exited ? 'PREVIEW_BACKEND_START_FAILED' : 'PREVIEW_BACKEND_UNHEALTHY', 'backend', [ready.text || 'FastAPI health failed', tail].filter(Boolean).join('\n'), 'api'));
  }
  record.health.backend = { status: 'healthy', checkedAt: stamp(), url: 'http://api:8000' };
}

async function startWeb(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const result = await runPhase(record, {
    ...webRuntime(record),
    detached: true,
    command: ['npx', '--no-install', 'next', 'start', '-H', '0.0.0.0', '-p', '3000'],
  }, { timeoutMs: 60_000, signal, phase: 'frontend', log: 'web', code: 'PREVIEW_FRONTEND_START_FAILED' });
  if (!result.ok) throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_START_FAILED', 'frontend', result.text || 'Next.js did not start', 'web'));
  record.containerIds.web = await containerId(record.names.web, bagOf(record));
  record.health.frontend = { status: 'starting', checkedAt: null };
}

async function startRouter(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const port = await freeLoopbackPort();
  const origin = previewOriginFor({ mode: 'local-loopback', previewId: record.previewId, port });
  if (!claimPreviewOrigin(record.identity.executionId, origin)) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'router', 'Preview origin is already bound to another execution.', 'router'));
  record.hostPort = port;
  const routerFile = path.join(record.workspace, '.deplai-runtime', 'router.mjs');
  const result = await runPhase(record, {
    ...base(record, 'router', 'node:22-alpine', RUNTIME_RESOURCES.router),
    network: record.names.edge,
    user: '1000:1000',
    readOnly: true,
    detached: true,
    noNewPrivileges: true,
    capDropAll: true,
    tmpfs: ['/tmp:rw,nosuid,size=64m'],
    publish: { hostIp: '127.0.0.1', hostPort: port, containerPort: 3000 },
    env: {
      HOME: '/tmp',
      DEPLAI_WEB_URL: 'http://web:3000',
      DEPLAI_API_URL: 'http://api:8000',
      DEPLAI_PREVIEW_ID: record.previewId,
      DEPLAI_EXECUTION_ID: record.identity.executionId,
      DEPLAI_REVISION_ID: record.identity.revisionId,
    },
    mounts: [{ type: 'bind', source: routerFile, target: '/opt/deplai/router.mjs', readonly: true }],
    command: ['node', '/opt/deplai/router.mjs'],
  }, { timeoutMs: 60_000, signal, phase: 'router', log: 'router', code: 'PREVIEW_NETWORK_FAILED' });
  if (!result.ok) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'router', result.text || 'Preview router did not start', 'router'));
  const connected = await runDocker(['network', 'connect', record.names.network, record.names.router], { timeoutMs: 20_000, signal, secrets: bagOf(record).redact });
  if (!connected.ok) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'router', connected.text || 'Could not attach the preview router to the private network', 'router'));
  record.containerIds.router = await containerId(record.names.router, bagOf(record));
}

async function waitFrontend(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  if (!record.origin) throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_START_FAILED', 'frontend', 'Preview origin was not claimed', 'web'));
  const ready = await poll(record, signal, PREVIEW_TIMEOUTS.frontendStartupMs, async () => {
    const front = await probeHttpHealth(`${record.origin}/`, 200, 8_000, signal);
    if (!front.ok) return { ok: false, exitCode: 1, text: front.summary, cancelled: false };
    const api = await probeHttpHealth(`${record.origin}/backend/health`, 200, 8_000, signal);
    return { ok: api.ok, exitCode: api.ok ? 0 : 1, text: api.summary, cancelled: false };
  });
  noteRunner(record, 'http-health', ready.ok, ready.ok ? 0 : 1, ready.text || 'Frontend health finished.');
  if (!ready.ok) {
    record.health.frontend = { status: 'unhealthy', checkedAt: stamp(), url: record.origin };
    throw new RuntimeStop(previewFailure('PREVIEW_FRONTEND_UNHEALTHY', 'frontend', ready.text || 'Frontend health failed', 'web'));
  }
  record.health.frontend = { status: 'healthy', checkedAt: stamp(), url: record.origin };
}

async function copyTree(record: RuntimeRecord, kind: 'api' | 'web', signal?: AbortSignal): Promise<void> {
  const source = path.join(record.workspace, 'apps', kind);
  const name = `${record.names.network}-copy-${kind}`;
  record.names.transient.push(name);
  const volume = kind === 'api' ? record.names.volumes.api : record.names.volumes.web;
  const extra = kind === 'api' ? ` && chown -R 1000:1000 /app /opt/venv` : ` && chown -R 1000:1000 /app`;
  const mounts: DockerMount[] = [
    { type: 'bind', source, target: '/src', readonly: true },
    { type: 'volume', source: volume, target: '/app' },
  ];
  if (kind === 'api') mounts.push({ type: 'volume', source: record.names.volumes.venv, target: '/opt/venv' });
  const result = await runPhase(record, {
    ...base(record, kind === 'api' ? 'api-copy' : 'web-copy', kind === 'api' ? 'python:3.12-slim' : 'node:22-alpine', kind === 'api' ? RUNTIME_RESOURCES.apiBuild : RUNTIME_RESOURCES.webBuild),
    name,
    network: 'none',
    user: '0:0',
    remove: true,
    readOnly: true,
    tmpfs: ['/tmp:rw,nosuid,size=128m'],
    mounts,
    command: ['sh', '-c', `cp -R /src/. /app${extra}`],
  }, { timeoutMs: 60_000, signal, phase: `${kind}-copy`, log: kind === 'api' ? 'api' : 'web', code: kind === 'api' ? 'PREVIEW_BACKEND_START_FAILED' : 'PREVIEW_FRONTEND_BUILD_FAILED' });
  if (!result.ok) throw new RuntimeStop(previewFailure(kind === 'api' ? 'PREVIEW_BACKEND_START_FAILED' : 'PREVIEW_FRONTEND_BUILD_FAILED', `${kind}-copy`, result.text || 'Could not copy application files', kind));
}

function pipSpec(record: RuntimeRecord): DockerRunSpec {
  const name = `${record.names.network}-pip`;
  record.names.transient.push(name);
  const mounts: DockerMount[] = [
    { type: 'volume', source: record.names.volumes.api, target: '/app', readonly: true },
    { type: 'volume', source: record.names.volumes.venv, target: '/opt/venv' },
  ];
  if (record.cache.pip) mounts.push({ type: 'volume', source: record.cache.pip, target: '/pip-cache' });
  return {
    ...base(record, 'api-build', 'python:3.12-slim', RUNTIME_RESOURCES.apiBuild),
    name,
    network: 'bridge',
    user: '1000:1000',
    remove: true,
    readOnly: true,
    noNewPrivileges: true,
    capDropAll: true,
    tmpfs: ['/tmp:rw,nosuid,size=512m'],
    workdir: '/app',
    env: { HOME: '/tmp', PIP_CACHE_DIR: '/pip-cache', PIP_DISABLE_PIP_VERSION_CHECK: '1' },
    mounts,
    command: ['python', '-m', 'pip', 'install', '--target', '/opt/venv', '-r', '/app/requirements.txt'],
  };
}

function webCommand(record: RuntimeRecord, command: string[], build: boolean): DockerRunSpec {
  const name = `${record.names.network}-${command[0] === 'npm' ? 'npm' : command.includes('tsc') ? 'tsc' : 'next'}`;
  record.names.transient.push(name);
  const mounts: DockerMount[] = [{ type: 'volume', source: record.names.volumes.web, target: '/app' }];
  if (record.cache.npm) mounts.push({ type: 'volume', source: record.cache.npm, target: '/npm-cache' });
  return {
    ...base(record, 'web-build', 'node:22-alpine', RUNTIME_RESOURCES.webBuild),
    name,
    network: 'bridge',
    user: '1000:1000',
    remove: true,
    readOnly: true,
    noNewPrivileges: true,
    capDropAll: true,
    tmpfs: ['/tmp:rw,nosuid,size=512m'],
    workdir: '/app',
    env: build ? { HOME: '/tmp', npm_config_cache: '/npm-cache', NEXT_TELEMETRY_DISABLED: '1' } : webEnv(record),
    mounts,
    command,
  };
}

function webRuntime(record: RuntimeRecord): DockerRunSpec {
  return {
    ...base(record, 'web', 'node:22-alpine', RUNTIME_RESOURCES.web),
    alias: 'web',
    user: '1000:1000',
    readOnly: true,
    noNewPrivileges: true,
    capDropAll: true,
    tmpfs: ['/tmp:rw,nosuid,size=256m'],
    workdir: '/app',
    env: webEnv(record),
    mounts: [{ type: 'volume', source: record.names.volumes.web, target: '/app' }],
    command: [],
  };
}

function webEnv(record: RuntimeRecord): Record<string, string> {
  return {
    HOME: '/tmp',
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    PREVIEW_ID: record.previewId,
    EXECUTION_ID: record.identity.executionId,
    REVISION_ID: record.identity.revisionId,
    SPEC_VERSION: String(record.identity.specVersion),
  };
}

async function createNetwork(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  const internal = ['network', 'create', '--internal'];
  for (const [key, value] of Object.entries(labels(record, 'network'))) internal.push('--label', `${key}=${value}`);
  internal.push(record.names.network);
  const created = await runDocker(internal, { timeoutMs: 30_000, signal, secrets: bagOf(record).redact });
  if (!created.ok) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'network', created.text || 'Could not create the preview network', 'network'));
  const edge = ['network', 'create'];
  for (const [key, value] of Object.entries(labels(record, 'edge'))) edge.push('--label', `${key}=${value}`);
  edge.push(record.names.edge);
  const edgeCreated = await runDocker(edge, { timeoutMs: 30_000, signal, secrets: bagOf(record).redact });
  if (!edgeCreated.ok) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'network', edgeCreated.text || 'Could not create the preview edge network', 'network'));
}

async function createVolumes(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  for (const [service, name] of Object.entries(record.names.volumes)) {
    const args = ['volume', 'create'];
    for (const [key, value] of Object.entries(labels(record, service))) args.push('--label', `${key}=${value}`);
    args.push(name);
    const created = await runDocker(args, { timeoutMs: 30_000, signal, secrets: bagOf(record).redact });
    if (!created.ok) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'volume', created.text || 'Could not create a preview volume', service));
  }
}

async function ensureCaches(record: RuntimeRecord, signal?: AbortSignal): Promise<void> {
  for (const name of [record.cache.pip, record.cache.npm]) {
    if (!name) continue;
    const created = await runDocker(['volume', 'create', '--label', 'deplai.preview-cache=tool', '--label', `deplai.owner=${record.ownerLabel}`, name], { timeoutMs: 30_000, signal });
    if (!created.ok && !/already exists/i.test(created.text)) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'cache', created.text || 'Could not create a tool cache', 'cache'));
    const image = name === record.cache.pip ? 'python:3.12-slim' : 'node:22-alpine';
    const chowned = await runDocker(['run', '--rm', '--user', '0:0', '--network', 'none', '--memory', '128m', '--pids-limit', '64', '--mount', `type=volume,source=${name},target=/cache`, image, 'chown', '1000:1000', '/cache'], { timeoutMs: 60_000, signal });
    if (!chowned.ok) throw new RuntimeStop(previewFailure('PREVIEW_NETWORK_FAILED', 'cache', chowned.text || 'Could not prepare a tool cache', 'cache'));
  }
}

async function schemaFiles(workspace: string): Promise<string[]> {
  const schema = path.join(workspace, 'database', 'schema.sql');
  const files: string[] = [];
  try {
    await readFile(schema, 'utf8');
    files.push(schema);
  } catch {
    return [];
  }
  try {
    const names = (await readdir(path.join(workspace, 'database', 'migrations'))).filter(name => name.endsWith('.sql')).sort();
    for (const name of names) files.push(path.join(workspace, 'database', 'migrations', name));
  } catch { /* schema.sql is enough */ }
  return files;
}

async function runPhase(record: RuntimeRecord, spec: DockerRunSpec, options: { timeoutMs: number; signal?: AbortSignal; phase: string; log: RuntimeLogName; code: PreviewFailure['code'] }): Promise<DockerText> {
  guard(record, options.signal);
  const bag = bagOf(record);
  if (spec.remove) await runDocker(['rm', '-f', spec.name], { timeoutMs: 20_000, signal: options.signal, secrets: bag.redact });
  let args: string[];
  try {
    args = dockerRunArgs({ ...spec, blockedValues: bag.control, labels: spec.labels });
  } catch (error) {
    throw new RuntimeStop(previewFailure(options.code, options.phase, error instanceof Error ? error.message : 'Preview container spec was rejected', options.log));
  }
  const result = await runDocker(args, { timeoutMs: options.timeoutMs, signal: options.signal, secrets: bag.redact });
  record.logs[options.log] = appendLog(record.logs[options.log], result.text, bag.redact);
  record.exitCodes[spec.name] = result.exitCode;
  if (result.cancelled || options.signal?.aborted) throw new RuntimeStop(null, true);
  if (!result.ok && /timed out|ETIMEDOUT|killed/i.test(result.text) && Date.now() > record.deadlineMs) {
    throw new RuntimeStop(previewFailure('PREVIEW_RUNTIME_TIMEOUT', options.phase, result.text || 'Preview phase timed out', options.log));
  }
  return result;
}

async function poll(record: RuntimeRecord, signal: AbortSignal | undefined, timeoutMs: number, probe: () => Promise<DockerText>): Promise<DockerText> {
  const deadline = Date.now() + timeoutMs;
  let last: DockerText = { ok: false, exitCode: 1, text: 'Health check did not run', cancelled: false };
  while (Date.now() < deadline) {
    guard(record, signal);
    last = await probe();
    if (last.cancelled) throw new RuntimeStop(null, true);
    if (last.ok && !/process exited/i.test(last.text)) return last;
    if (/process exited/i.test(last.text)) return last;
    await pause(500);
  }
  return last;
}

/** Frozen logs arrive only at cleanup; a repair of an exited service needs its traceback now. */
async function exitedLogTail(record: RuntimeRecord, name: 'api' | 'web', signal?: AbortSignal): Promise<string> {
  const logs = await runDocker(['logs', '--tail', '60', record.names[name]], { timeoutMs: 15_000, signal, secrets: bagOf(record).redact });
  const text = redactText(logs.text, bagOf(record).redact).trim();
  return text ? `Last ${name} log lines:\n${text.slice(-1_700)}` : '';
}

async function freezeLogs(record: RuntimeRecord): Promise<void> {
  const bag = bagOf(record);
  for (const name of ['postgres', 'api', 'web', 'router'] as const) {
    const logs = await runDocker(['logs', '--tail', '200', record.names[name]], { timeoutMs: 15_000, secrets: bag.redact });
    if (logs.text.trim()) record.logs[name] = appendLog(record.logs[name], logs.text, bag.redact);
  }
}

async function removeContainer(name: string, bag: SecretBag): Promise<void> {
  await removeIfPresent(['rm', '-f', name], bag);
}

async function removeIfPresent(args: string[], bag: SecretBag): Promise<void> {
  const result = await runDocker(args, { timeoutMs: 20_000, secrets: bag.redact });
  if (result.ok || /no such/i.test(result.text)) return;
  throw new Error(result.text || `docker ${args[0]} failed`);
}

async function removeLabeled(filters: string[]): Promise<boolean> {
  let ok = true;
  for (const kind of ['container', 'network', 'volume'] as const) {
    const listed = await runDocker(dockerListArgs(kind, filters), { timeoutMs: 20_000 });
    if (!listed.ok && listed.text.trim()) ok = false;
    const ids = listed.text.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    if (!ids.length) continue;
    const remove = kind === 'container' ? ['rm', '-f', ...ids] : kind === 'network' ? ['network', 'rm', ...ids] : ['volume', 'rm', ...ids];
    const removed = await runDocker(remove, { timeoutMs: 30_000 });
    if (!removed.ok && !/no such/i.test(removed.text)) ok = false;
  }
  return ok;
}

async function containerId(name: string, bag: SecretBag): Promise<string> {
  const result = await runDocker(['inspect', '--format', '{{.Id}}', name], { timeoutMs: 15_000, secrets: bag.redact });
  return result.ok ? result.text.trim() : '';
}

function createRecord(input: StartPreviewInput): RuntimeRecord {
  const ownerLabel = input.ownerLabel ?? 'deplai';
  if (!/^[a-z0-9-]{1,40}$/.test(ownerLabel)) throw new Error('Invalid preview owner label.');
  assertToken(input.ownerUserId, 'owner');
  for (const [label, value] of Object.entries(input.identity)) {
    if (label === 'specVersion') continue;
    assertToken(String(value), label);
  }
  const stampId = randomBytes(5).toString('hex');
  const prefix = `dp${stampId}`;
  const now = new Date().toISOString();
  return {
    runtimeId: `rt-${stampId}`,
    previewId: input.previewId ?? randomUUID(),
    ownerUserId: input.ownerUserId,
    ownerLabel,
    identity: input.identity,
    workspace: input.workspace,
    status: 'starting',
    cancelled: false,
    cleaned: false,
    origin: null,
    originMode: 'local-loopback',
    hostPort: null,
    internal: { database: 'postgres:5432', api: 'http://api:8000', web: 'http://web:3000' },
    health: { database: serviceHealth(), backend: serviceHealth(), frontend: serviceHealth() },
    migration: { ok: false, summary: '' },
    browser: null,
    failure: null,
    cleanupFailure: null,
    stages: [],
    logs: { postgres: '', api: '', web: '', router: '' },
    exitCodes: {},
    runners: [],
    names: {
      network: prefix,
      edge: `${prefix}-edge`,
      postgres: `${prefix}-pg`,
      api: `${prefix}-api`,
      web: `${prefix}-web`,
      router: `${prefix}-edge`,
      volumes: { pg: `${prefix}-pgdata`, api: `${prefix}-apisrc`, venv: `${prefix}-venv`, web: `${prefix}-websrc` },
      transient: [],
    },
    containerIds: {},
    startedAt: now,
    deadlineMs: Date.now() + PREVIEW_TIMEOUTS.overallMs,
    cache: input.cache ?? {},
  };
}

function rememberSecrets(record: RuntimeRecord, control: Record<string, string | undefined>): void {
  const password = randomBytes(24).toString('base64url');
  const sessionSecret = randomBytes(24).toString('base64url');
  const databaseUrl = generatedDatabaseUrl(password, 'postgres');
  const controlSecrets = CONTROL_PLANE_SECRET_KEYS.map(key => control[key] ?? '').filter(value => value.length >= 8);
  secrets.set(record, { redact: [password, sessionSecret, databaseUrl, ...controlSecrets], control: controlSecrets, databaseUrl, sessionSecret });
}

function bagOf(record: RuntimeRecord): SecretBag {
  return secrets.get(record) ?? { redact: [], control: [], databaseUrl: '', sessionSecret: '' };
}

function base(record: RuntimeRecord, service: string, image: DockerRunSpec['image'], resources: { memoryMb: number; cpus: number; pids: number }): DockerRunSpec {
  return {
    name: service === 'postgres' ? record.names.postgres : service === 'api' ? record.names.api : service === 'web' ? record.names.web : service === 'router' ? record.names.router : `${record.names.network}-${service}`,
    image,
    network: record.names.network,
    memoryMb: resources.memoryMb,
    cpus: resources.cpus,
    pids: resources.pids,
    env: {},
    command: [],
    labels: labels(record, service),
    mounts: [],
  };
}

function labels(record: RuntimeRecord, service: string): Record<string, string> {
  return {
    'deplai.preview': 'true',
    'deplai.owner': record.ownerLabel,
    'deplai.execution': record.identity.executionId,
    'deplai.project': record.identity.projectId,
    'deplai.conversation': record.identity.conversationId,
    'deplai.revision': record.identity.revisionId,
    'deplai.runtime': record.runtimeId,
    'deplai.service': service,
    'deplai.started': String(Date.parse(record.startedAt)),
  };
}

function emit(record: RuntimeRecord, stage: RuntimeStageLabel): void {
  record.stages.push({ stage, at: stamp() });
  checkpoints.get(record)?.(runtimeStageNotice(stage));
}

function guard(record: RuntimeRecord, signal?: AbortSignal): void {
  if (signal?.aborted || record.cancelled) throw new RuntimeStop(null, true);
  if (Date.now() > record.deadlineMs) throw new RuntimeStop(previewFailure('PREVIEW_RUNTIME_TIMEOUT', 'runtime', 'Preview startup exceeded the overall timeout.'));
}

function noteRunner(record: RuntimeRecord, runner: RuntimeRecord['runners'][number]['runner'], ok: boolean, exitCode: number | null, summary: string): void {
  record.runners.push({ runner, disposition: 'ran', ok, exitCode, summary: summary.slice(0, 500) });
}

function appendLog(current: string, text: string, redact: string[]): string {
  const lines = redactText(`${current}\n${text}`, redact).split(/\r?\n/);
  return lines.slice(-200).join('\n').trim();
}

function allowed(record: RuntimeRecord, requester: PreviewRequester): boolean {
  if (record.ownerUserId !== requester.userId) return false;
  if (requester.projectId && requester.projectId !== record.identity.projectId) return false;
  return true;
}

function publicStatus(record: RuntimeRecord): PublicPreviewStatus {
  return {
    previewId: record.previewId,
    runtimeId: record.runtimeId,
    projectId: record.identity.projectId,
    conversationId: record.identity.conversationId,
    executionId: record.identity.executionId,
    specVersion: record.identity.specVersion,
    revisionId: record.identity.revisionId,
    status: record.status,
    origin: record.status === 'healthy' ? record.origin : null,
    startedAt: record.startedAt,
    health: record.health,
    migrationPassed: record.migration.ok,
    browserPassed: record.browser?.ok === true,
    desktopScreenshot: record.browser?.desktop === true,
    mobileScreenshot: record.browser?.mobile === true,
    failure: record.failure,
    stages: record.stages,
  };
}

function required(runtimeId: string): RuntimeRecord {
  const record = getRuntime(runtimeId);
  if (!record) throw new Error('Preview runtime was not found.');
  return record;
}

function assertToken(value: string, label: string): void {
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(value)) throw new Error(`${label} is not a safe preview identity.`);
}

function bindContained(source: string, workspace: string): boolean {
  const normalized = source.replace(/\\/g, '/').toLowerCase();
  if (/docker\.sock/i.test(normalized) || /\/\.env($|\/)/i.test(normalized)) return false;
  const marker = path.basename(workspace).toLowerCase();
  const root = path.resolve(workspace).replace(/\\/g, '/').toLowerCase();
  return normalized === root || normalized.startsWith(`${root}/`) || normalized.includes(`/${marker}/`) || normalized.endsWith(`/${marker}`);
}

function published(item: InspectShape | undefined): string[] {
  const ports = item?.NetworkSettings?.Ports ?? {};
  const values: string[] = [];
  for (const bindings of Object.values(ports)) {
    for (const binding of bindings ?? []) {
      if (binding?.HostPort) values.push(`${binding.HostIp || '0.0.0.0'}:${binding.HostPort}`);
    }
  }
  return values;
}

function stamp(): string {
  return new Date().toISOString();
}

function pause(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

type InspectShape = {
  Config?: { Env?: string[] };
  HostConfig?: { Memory?: number; Privileged?: boolean; Binds?: string[] | null };
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string }>;
  NetworkSettings?: { Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null };
};
