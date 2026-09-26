import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { compileAcceptancePlan } from './acceptance-plan';
import type { AgentModel } from './agent-model';
import { compileAppSpec, type AppSpec } from './app-spec';
import { compileArchitecture } from './architecture-spec';
import type { ArchitectureArtifact } from './architect';
import { executeAcceptancePlan, type AcceptanceReport } from './browser-acceptance';
import type { BuildScope } from './contracts';
import type { OpenApiContract } from './contract-compiler';
import { compileDesignSpec, type DesignSpec } from './design-spec';
import type { DesignDirection } from './design-direction';
import { runtimeStageNotice, type ActivityNotice } from './execution-progress';
import { critiqueRenderedPixels, type PixelShot } from './pixel-critic';
import { replaceExecutionShots } from './preview-browser';
import { listRuntimes } from './preview-registry';
import { PreviewRuntimeManager, stopRuntimesForConversation } from './preview-runtime';
import type { RuntimeRecord } from './preview-runtime-types';
import { runtimePreviewUrl } from './preview-frame';
import { snapshotFailedWorktree } from './project-revision';
import {
  compileProductionHandlers,
  frontendApiGaps,
  isRuntimeFixtureDirectory,
  openApiMaterialGaps,
  openApiOperations,
  parseSeedAccounts,
  runtimePreconditions,
} from './production-acceptance';
import { codeReview, evaluateReadyGate, reviewRuntimeEvidence, type QualityDimensions, type RuntimeHealth } from './ready-gate';
import type { BuildSpec } from './build-spec';
import { createRepairTask, executeBuildTask, readWorktreeFiles, type TaskAgentTrace } from './task-executor';

const OWNER = 'deplai-prod';
const PREVIEW_TTL_MS = 2 * 60 * 60 * 1000;
const CACHE = { pip: 'deplai-prod-pip', npm: 'deplai-prod-npm' };

export class ApplicationPreviewError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'ApplicationPreviewError';
    this.code = code;
  }
}

export type ApplicationPreviewResult = {
  url: string;
  previewId: string;
  revisionId: string;
  origin: string;
  health: RuntimeHealth;
  dimensions: QualityDimensions;
  acceptance: Array<{ id: string; status: string; detail: string }>;
  shots: Array<Omit<PixelShot, 'png'>>;
  repairs: number;
  findings: string[];
  isolationOk: boolean;
  stages: RuntimeRecord['stages'];
  containerIds: RuntimeRecord['containerIds'];
  retainWorktree: true;
};

export async function runApplicationPreviewGate(input: {
  userId: string;
  conversationId: string;
  executionId: string;
  spec: BuildSpec;
  decisions: Array<{ question: string; answer: string }>;
  workspace: string;
  revisionId: string;
  model?: AgentModel;
  scope?: BuildScope;
  architectureArtifact?: ArchitectureArtifact;
  constraints?: string[];
  traces?: TaskAgentTrace[];
  organizationId?: string;
  projectId?: string;
  signal?: AbortSignal;
  controlEnv?: Record<string, string | undefined>;
  onNotice?: (notice: ActivityNotice) => void | Promise<void>;
}): Promise<ApplicationPreviewResult> {
  if (isRuntimeFixtureDirectory(input.workspace)) {
    throw new ApplicationPreviewError('The runtime fixture directory cannot boot a user build.', 'FIXTURE_NOT_PRODUCTION');
  }
  const app = compileAppSpec({ request: input.spec.originalRequest, decisions: input.decisions });
  if (app.profile !== 'application') throw new ApplicationPreviewError('Application preview was requested for a non-application profile.', 'PROFILE_MISMATCH');
  const architecture = compileArchitecture(app);
  const design = compileDesignSpec(app, architecture);
  await retireUnresolvedSeed(input.workspace);
  let files = await readWorktreeFiles(input.workspace);
  const missing = runtimePreconditions(files, architecture);
  if (missing.length) throw new ApplicationPreviewError(`Generated runtime artifacts are missing: ${missing.join(', ')}.`, 'PREVIEW_ARTIFACTS_MISSING');
  await expirePreviousPreviews(input.conversationId);
  const manager = new PreviewRuntimeManager();
  let record: RuntimeRecord | null = null;
  let keep = false;
  try {
    record = await bootRuntime(manager, input);
    if (input.signal?.aborted || record.cancelled) throw new ApplicationPreviewError('Preview startup was cancelled.', 'AGENT_CANCELLED');
    if (record.status !== 'healthy' || !record.origin) {
      throw new ApplicationPreviewError(record.failure?.message || 'Preview runtime did not become healthy.', record.failure?.code || 'PREVIEW_RUNTIME_TIMEOUT');
    }
    let origin = record.origin;
    files = await readWorktreeFiles(input.workspace);
    const contract = readContract(files);
    let live = await readLiveOpenApi(origin, input.signal);
    let divergence = contractDivergence(contract, live, frontendSource(files));
    let repairs = 0;
    if (divergence.length) {
      await repairAndRestart(manager, input, record, divergence.join(' '), repairs + 1);
      repairs += 1;
      record = refreshed(input.executionId, record);
      if (!record.origin || record.status !== 'healthy') throw new ApplicationPreviewError(record.failure?.message || 'Preview did not recover after the API repair.', record.failure?.code || 'API_CONTRACT_DIVERGENCE');
      origin = record.origin;
      files = await readWorktreeFiles(input.workspace);
      live = await readLiveOpenApi(origin, input.signal);
      divergence = contractDivergence(readContract(files), live, frontendSource(files));
      if (divergence.length) throw new ApplicationPreviewError(`Generated API diverges from the contract: ${divergence.join(', ')}.`, 'API_CONTRACT_DIVERGENCE');
    }
    const reviewed = await reviewRuntime(input, app, design, files, record, origin, live, repairs);
    keep = true;
    return reviewed;
  } catch (error) {
    if (record && !record.cleaned) await manager.cleanup(record.runtimeId).catch(() => undefined);
    const wrapped = error instanceof ApplicationPreviewError
      ? error
      : new ApplicationPreviewError(error instanceof Error ? error.message : 'Application preview failed.', 'PREVIEW_RUNTIME_TIMEOUT');
    await persistRuntimeFailure(input, record, wrapped).catch(() => undefined);
    throw wrapped;
  } finally {
    if (!keep && record && !record.cleaned) await manager.cleanup(record.runtimeId).catch(() => undefined);
  }
}

async function bootRuntime(manager: PreviewRuntimeManager, input: Parameters<typeof runApplicationPreviewGate>[0]): Promise<RuntimeRecord> {
  return manager.start({
    identity: {
      projectId: safeProjectId(input.projectId, input.conversationId),
      conversationId: input.conversationId,
      executionId: input.executionId,
      specVersion: input.spec.version,
      revisionId: input.revisionId,
    },
    ownerUserId: input.userId,
    ownerLabel: OWNER,
    workspace: input.workspace,
    signal: input.signal,
    controlEnv: input.controlEnv ?? process.env,
    cache: CACHE,
    onCheckpoint: notice => input.onNotice?.(notice),
  });
}

async function reviewRuntime(input: Parameters<typeof runApplicationPreviewGate>[0], app: AppSpec, design: DesignSpec, files: Record<string, string>, record: RuntimeRecord, origin: string, live: ReturnType<typeof openApiOperations>, repairs: number, criticRepaired = false): Promise<ApplicationPreviewResult> {
  await input.onNotice?.(runtimeStageNotice('Running browser checks'));
  let acceptance = await runAcceptance(input, app, files, record, origin, live);
  let findings = acceptanceFindings(app, acceptance, files);
  if (findings.length && repairs < 1 && input.model && input.scope && input.architectureArtifact) {
    await input.onNotice?.({ checkpoint: 'repairing', activity: 'repairing', taskTitle: 'Repairing issues', findingCount: findings.length });
    const manager = new PreviewRuntimeManager();
    await repairAndRestart(manager, input, record, findings.join(' '), repairs + 1);
    repairs += 1;
    record = refreshed(input.executionId, record);
    if (!record.origin || record.status !== 'healthy') throw new ApplicationPreviewError(record.failure?.message || 'Preview did not recover after repair.', record.failure?.code || 'PREVIEW_RUNTIME_TIMEOUT');
    origin = record.origin;
    files = await readWorktreeFiles(input.workspace);
    const nextLive = await readLiveOpenApi(origin, input.signal);
    await input.onNotice?.(runtimeStageNotice('Running browser checks'));
    acceptance = await runAcceptance(input, app, files, record, origin, nextLive);
    findings = acceptanceFindings(app, acceptance, files);
  }
  const shots = acceptance.shots;
  replaceExecutionShots(input.executionId, shots);
  await input.onNotice?.({ checkpoint: 'product_review', activity: 'reviewing', taskTitle: 'Reviewing product requirements' });
  await input.onNotice?.({ checkpoint: 'visual_review', activity: 'reviewing', taskTitle: 'Reviewing layout and visual quality' });
  await input.onNotice?.({ checkpoint: 'code_review', activity: 'reviewing', taskTitle: 'Reviewing code quality' });
  const pixels = await critiqueRenderedPixels({
    spec: input.spec,
    assumptions: input.spec.assumptions,
    direction: directionFromDesign(design),
    shots,
    previousFindings: [],
    executionId: input.executionId,
    conversationId: input.conversationId,
  });
  const product = reviewRuntimeEvidence(app, {
    executionId: input.executionId,
    acceptance: acceptance.steps.map(step => ({ flow: step.id, status: step.status })),
    health: healthFrom(record, acceptance),
    screenshots: shots.map(shot => ({ executionId: shot.executionId, viewport: shot.viewport })),
  });
  const code = codeReview(app, files);
  const criticBlockers = [...findings, ...product, ...pixels.findings, ...code];
  if (!criticRepaired && findings.length === 0 && (product.length || pixels.findings.length || code.length) && input.model && input.scope && input.architectureArtifact) {
    await input.onNotice?.({ checkpoint: 'repairing', activity: 'repairing', taskTitle: 'Repairing issues', findingCount: product.length + pixels.findings.length + code.length });
    const manager = new PreviewRuntimeManager();
    await repairAndRestart(manager, input, record, [...product, ...pixels.findings, ...code].join(' '), repairs + 1);
    record = refreshed(input.executionId, record);
    if (!record.origin || record.status !== 'healthy') throw new ApplicationPreviewError(record.failure?.message || 'Preview did not recover after review repair.', record.failure?.code || 'PREVIEW_RUNTIME_TIMEOUT');
    const nextFiles = await readWorktreeFiles(input.workspace);
    const nextLive = await readLiveOpenApi(record.origin, input.signal);
    return reviewRuntime(input, app, design, nextFiles, record, record.origin, nextLive, repairs + 1, true);
  }
  const health = healthFrom(record, acceptance);
  const gate = evaluateReadyGate({
    app,
    files,
    health,
    behaviorPassed: acceptance.ok,
    visualCaptured: shots.some(shot => shot.viewport === 'desktop') && shots.some(shot => shot.viewport === 'mobile'),
    visualPassed: pixels.pass,
    codePassed: code.length === 0,
    previewMatches: record.identity.executionId === input.executionId && record.identity.revisionId === input.revisionId,
    criticBlockers,
  });
  const manager = new PreviewRuntimeManager();
  const isolation = await manager.isolationReport(record.runtimeId);
  if (!isolation.ok) criticBlockers.push(...isolation.reasons);
  if (!gate.ready || !isolation.ok) throw new ApplicationPreviewError(gate.reasons.concat(isolation.ok ? [] : isolation.reasons).join(' '), 'QUALITY_GATE');
  await input.onNotice?.({ checkpoint: 'final_verification', activity: 'verification_running', taskTitle: 'Running final checks' });
  await writeEvidence(input.workspace, health, acceptance, isolation.ok, record);
  manager.attachBrowser(record.runtimeId, input.revisionId, { ok: acceptance.ok, desktop: health.desktopScreenshot === true, mobile: health.mobileScreenshot === true });
  return {
    url: runtimePreviewUrl(origin, input.executionId, input.revisionId),
    previewId: record.previewId,
    revisionId: input.revisionId,
    origin,
    health,
    dimensions: gate.dimensions,
    acceptance: acceptance.steps,
    shots: shots.map(({ png: _png, ...shot }) => shot),
    repairs,
    findings: criticBlockers,
    isolationOk: isolation.ok,
    stages: record.stages,
    containerIds: record.containerIds,
    retainWorktree: true,
  };
}

async function runAcceptance(input: Parameters<typeof runApplicationPreviewGate>[0], app: AppSpec, files: Record<string, string>, record: RuntimeRecord, origin: string, live: ReturnType<typeof openApiOperations>): Promise<AcceptanceReport> {
  const plan = compileAcceptancePlan(app);
  const accounts = parseSeedAccounts(files['database/schema.sql'] ?? '');
  const handlers = compileProductionHandlers({ app, plan, accounts, live, nonce: randomBytes(3).toString('hex') });
  const acceptance = await executeAcceptancePlan({
    plan,
    origin,
    previewId: record.previewId,
    executionId: input.executionId,
    revisionId: input.revisionId,
    conversationId: input.conversationId,
    buildSpecId: input.spec.id,
    buildSpecVersion: input.spec.version,
    handlers,
    signal: input.signal,
  });
  if (acceptance.cancelled || input.signal?.aborted) throw new ApplicationPreviewError('Browser acceptance was cancelled.', 'AGENT_CANCELLED');
  return acceptance;
}

async function repairAndRestart(manager: PreviewRuntimeManager, input: Parameters<typeof runApplicationPreviewGate>[0], record: RuntimeRecord, evidence: string, attempt: number): Promise<void> {
  if (!input.model || !input.scope || !input.architectureArtifact) {
    throw new ApplicationPreviewError(evidence, 'REPAIR_UNAVAILABLE');
  }
  const task = createRepairTask({ evidence, architecture: input.architectureArtifact, allowedPaths: repairPaths(evidence), attempt });
  const result = await executeBuildTask({
    task,
    model: input.model,
    conversationId: input.conversationId,
    buildSpecId: input.spec.id,
    buildSpecVersion: input.spec.version,
    executionId: input.executionId,
    scope: input.scope,
    revision: input.revisionId,
    worktreeRoot: input.workspace,
    architectureSummary: '',
    constraints: input.constraints ?? [],
    repair: true,
    signal: input.signal,
    onActivity: notice => input.onNotice?.({ ...notice, checkpoint: 'repairing', activity: notice.activity === 'preparing' ? 'repairing' : notice.activity }),
  });
  input.traces?.push(result.trace);
  if (result.status !== 'completed') throw new ApplicationPreviewError(`Repair agent failed: ${result.code || result.status}. ${evidence.slice(0, 1500)}`, result.code || 'AGENT_FAILED');
  const changed = result.trace.filesChanged;
  if (changed.some(item => item.startsWith('database/'))) {
    await manager.cleanup(record.runtimeId);
    record.cleaned = false;
    record.cancelled = false;
    record.status = 'starting';
    record.failure = null;
    record.browser = null;
    record.origin = null;
    record.migration = { ok: false, summary: '' };
    const restarted = await bootRuntime(manager, input);
    if (restarted.status !== 'healthy') throw new ApplicationPreviewError(restarted.failure?.message || 'Schema repair did not restore the runtime.', restarted.failure?.code || 'PREVIEW_MIGRATION_FAILED');
    return;
  }
  if (changed.some(item => item.startsWith('apps/api') || item.startsWith('apps/auth'))) {
    await manager.restartService(record.runtimeId, 'api', input.signal);
    return;
  }
  await manager.restartService(record.runtimeId, 'web', input.signal);
}

function acceptanceFindings(app: AppSpec, acceptance: AcceptanceReport, files: Record<string, string>): string[] {
  const findings = acceptance.steps.filter(step => step.status !== 'passed').map(step => `${step.id}: ${step.detail}`);
  if (!acceptance.ok && !findings.length) findings.push('Browser acceptance did not pass.');
  if (app.auth.required && !acceptance.steps.some(step => step.id === 'role-boundary' && step.status === 'passed')) findings.push('Server-side role authorization was not proven.');
  if (app.acceptanceCriteria.some(item => item.id === 'AC_PERSIST') && !acceptance.steps.some(step => step.id === 'reload' && step.status === 'passed')) findings.push('Reload persistence was not proven.');
  if (/DEPLAI_SEED_UNRESOLVED/.test(Object.values(files).join('\n'))) findings.push('Unresolved seed content is still in the generated tree.');
  return findings;
}

function healthFrom(record: RuntimeRecord, acceptance: AcceptanceReport): RuntimeHealth {
  const desktop = acceptance.shots.some(shot => shot.viewport === 'desktop' && shot.png.byteLength > 32 && !shot.overflow);
  const mobile = acceptance.shots.some(shot => shot.viewport === 'mobile' && shot.png.byteLength > 32 && !shot.overflow);
  return {
    database: record.health.database.status === 'healthy',
    backend: record.health.backend.status === 'healthy',
    frontend: record.health.frontend.status === 'healthy',
    revisionId: record.identity.revisionId,
    executionId: record.identity.executionId,
    migrationPassed: record.migration.ok,
    browserPassed: acceptance.ok,
    desktopScreenshot: desktop,
    mobileScreenshot: mobile,
    staticHtml: false,
    revisionMatches: true,
  };
}

async function writeEvidence(root: string, health: RuntimeHealth, acceptance: AcceptanceReport, isolationOk: boolean, record: RuntimeRecord): Promise<void> {
  const dir = path.join(root, '.deplai');
  const steps = acceptance.steps.map(step => ({ ...step, detail: step.detail.replace(/postgresql:\/\/\S+/gi, '[redacted]') }));
  await writeFile(path.join(dir, 'runtime-health.json'), `${JSON.stringify({ ...health, isolationOk, stages: record.stages, containerIds: record.containerIds }, null, 2)}\n`, 'utf8');
  await writeFile(path.join(dir, 'acceptance-report.json'), `${JSON.stringify({
    ok: acceptance.ok,
    executionId: acceptance.executionId,
    revisionId: acceptance.revisionId,
    origin: acceptance.origin,
    steps,
    consoleErrors: acceptance.consoleErrors,
    screenshotIds: acceptance.screenshotIds,
  }, null, 2)}\n`, 'utf8');
}

async function persistRuntimeFailure(input: Parameters<typeof runApplicationPreviewGate>[0], record: RuntimeRecord | null, error: ApplicationPreviewError): Promise<void> {
  const snapshot = await snapshotFailedWorktree(input.workspace, path.join(tmpdir(), 'deplai-failed-executions'), input.userId, input.executionId);
  const logs = record ? {
    postgres: redact(record.logs.postgres),
    api: redact(record.logs.api),
    web: redact(record.logs.web),
    router: redact(record.logs.router),
  } : {};
  await writeFile(path.join(snapshot, 'runtime-diagnostics.json'), `${JSON.stringify({
    code: error.code,
    message: redact(error.message),
    failure: record?.failure ? { code: record.failure.code, message: redact(record.failure.message), service: record.failure.service } : null,
    health: record?.health ?? null,
    stages: record?.stages ?? [],
    containerIds: record?.containerIds ?? {},
    logs,
  }, null, 2)}\n`, 'utf8');
}

async function expirePreviousPreviews(conversationId: string): Promise<void> {
  const manager = new PreviewRuntimeManager();
  const now = Date.now();
  for (const runtime of listRuntimes()) {
    if (runtime.ownerLabel !== OWNER || runtime.cleaned) continue;
    if (runtime.identity.conversationId === conversationId) continue;
    if (now - Date.parse(runtime.startedAt) < PREVIEW_TTL_MS) continue;
    await manager.cleanup(runtime.runtimeId).catch(() => undefined);
  }
  await stopRuntimesForConversation(conversationId).catch(() => undefined);
}

async function retireUnresolvedSeed(root: string): Promise<void> {
  const entry = await readFile(path.join(root, 'apps', 'web', 'app', 'page.tsx'), 'utf8').catch(() => '');
  if (!entry.trim()) return;
  const indexPath = path.join(root, 'apps', 'web', 'index.html');
  const index = await readFile(indexPath, 'utf8').catch(() => '');
  if (index.includes('DEPLAI_SEED_UNRESOLVED')) await rm(indexPath, { force: true });
  const readmePath = path.join(root, 'README.md');
  const readme = await readFile(readmePath, 'utf8').catch(() => '');
  if (readme.includes('DEPLAI_SEED_UNRESOLVED')) {
    await writeFile(readmePath, readme.replaceAll('DEPLAI_SEED_UNRESOLVED', '').replace(/\n{3,}/g, '\n\n'), 'utf8');
  }
}

async function readLiveOpenApi(origin: string, signal?: AbortSignal): Promise<ReturnType<typeof openApiOperations>> {
  const response = await fetch(`${origin}/backend/openapi.json`, { signal, headers: { accept: 'application/json' } });
  if (!response.ok) throw new ApplicationPreviewError(`Live OpenAPI returned ${response.status}.`, 'API_CONTRACT_DIVERGENCE');
  const body = await response.json() as OpenApiContract;
  return openApiOperations(body);
}

function readContract(files: Record<string, string>): OpenApiContract | null {
  const raw = files['.deplai/contracts/api.openapi.json'];
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OpenApiContract;
  } catch {
    return null;
  }
}

function contractDivergence(contract: OpenApiContract | null, live: ReturnType<typeof openApiOperations>, source: string): string[] {
  if (!contract) return ['OpenAPI contract is missing.'];
  return [...openApiMaterialGaps(contract, live).map(item => `missing ${item}`), ...frontendApiGaps(source, live).map(item => `frontend ${item}`)];
}

function frontendSource(files: Record<string, string>): string {
  return Object.entries(files).filter(([item]) => item.startsWith('apps/web/') && /\.(tsx|ts|jsx|js)$/.test(item)).map(([, contents]) => contents).join('\n');
}

function directionFromDesign(design: DesignSpec): DesignDirection {
  return {
    alignedWithRequest: true,
    rejectedNotes: [],
    tone: [design.productExperience],
    hierarchy: design.informationArchitecture,
    composition: design.layoutSystem,
    typography: design.typography.scale.join(', '),
    density: design.spacing,
    navigation: design.navigation.join(', '),
    cta: design.forms,
    motion: design.motion,
    responsive: `${design.mobileBehavior} ${design.desktopBehavior}`,
    constraints: [],
    grid: design.layoutSystem,
    contentWidth: design.desktopBehavior,
    typeScale: design.typography.scale.join(', '),
    fonts: `${design.typography.heading}; ${design.typography.body}`,
    spacing: design.spacing,
    surfaces: design.surfaceSystem,
    borders: design.componentLanguage.join(', '),
    buttons: design.componentLanguage.join(', '),
    forms: design.forms,
    pricing: 'Application workspace. No brochure pricing.',
    states: `${design.states.empty} ${design.states.loading} ${design.states.error} ${design.states.success}`,
  };
}

function repairPaths(evidence: string): string[] {
  const text = evidence.toLowerCase();
  const paths = ['apps/web'];
  if (/\b(api|endpoint|openapi|fastapi)\b/.test(text)) paths.push('apps/api');
  if (/\b(auth|role|member|admin)\b/.test(text)) paths.push('apps/auth');
  if (/\b(schema|sql|postgres|migration)\b/.test(text)) paths.push('database');
  return paths;
}

function refreshed(executionId: string, fallback: RuntimeRecord): RuntimeRecord {
  return listRuntimes().find(item => item.identity.executionId === executionId && !item.cleaned) ?? fallback;
}

function safeProjectId(projectId: string | undefined, conversationId: string): string {
  const candidate = projectId?.trim() || conversationId;
  return /^[A-Za-z0-9._:-]{1,80}$/.test(candidate) ? candidate : 'local-project';
}

function redact(value: string): string {
  return value.replace(/postgresql:\/\/\S+/gi, 'postgresql://[redacted]').replace(/\b(password|secret|token)=([^\s&]+)/gi, '$1=[redacted]');
}
