import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compileAcceptancePlan } from './acceptance-plan';
import { runAllowlistedVerification } from './agent-tools';
import type { AgentModel } from './agent-model';
import { compileAppSpec, type AppSpec } from './app-spec';
import { compileArchitecture } from './architecture-spec';
import type { ArchitectureArtifact } from './architect';
import { executeAcceptancePlan, type AcceptanceReport } from './browser-acceptance';
import type { BuildScope } from './contracts';
import type { OpenApiContract } from './contract-compiler';
import { openApiContractGaps, type LiveOpenApiDocument } from './openapi-verification';
import { compileDesignSpec, type DesignSpec } from './design-spec';
import type { DesignDirection } from './design-direction';
import { runtimeStageNotice, type ActivityNotice } from './execution-progress';
import { critiqueRenderedPixels, type PixelShot } from './pixel-critic';
import { clearExecutionShots, replaceExecutionShots } from './preview-browser';
import { listRuntimes } from './preview-registry';
import { PreviewRuntimeManager, stopRuntimesForConversation } from './preview-runtime';
import type { RuntimeRecord } from './preview-runtime-types';
import { runtimePreviewUrl } from './preview-frame';
import { sourceDigest } from './project-revision';
import type { RevisionRecorder } from './revision-store';
import { emptyGateEvidence, type RuntimeGateEvidence } from './runtime-gate-evidence';
import { runSchemaFuzz, type SchemaFuzzResult } from './schema-fuzz';
import { runSecurityBaseline, type SecurityBaseline } from './security-baseline';
import { provisionRuntimeAccounts } from './runtime-auth-principals';
import type { SeedAccount } from './production-acceptance';
import {
  compileProductionHandlers,
  frontendApiGaps,
  isRuntimeFixtureDirectory,
  openApiOperations,
  runtimePreconditions,
} from './production-acceptance';
import { codeReview, evaluateReadyGate, reviewRuntimeEvidence, type QualityDimensions, type RuntimeHealth } from './ready-gate';
import type { BuildSpec } from './build-spec';
import { createRepairTask, executeBuildTask, readWorktreeFiles, repairWriteBoundary, type TaskAgentTrace } from './task-executor';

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
  schemaFuzz: SchemaFuzzResult;
  security: SecurityBaseline;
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
  /** Captures the worktree as the execution's next durable revision. */
  recordRevision?: RevisionRecorder;
  /** Persists the redacted gate evidence for the revision it verified. */
  recordEvidence?: (evidence: RuntimeGateEvidence) => Promise<void>;
  /** Evidence for the current revision; owned and filled in by this gate. */
  evidence?: RuntimeGateEvidence;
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
  input.revisionId = sourceDigest(files);
  const evidence = emptyGateEvidence(input.executionId, input.revisionId);
  input.evidence = evidence;
  const missing = runtimePreconditions(files, architecture);
  if (missing.length) {
    const error = new ApplicationPreviewError(`Generated runtime artifacts are missing: ${missing.join(', ')}.`, 'PREVIEW_ARTIFACTS_MISSING');
    await persistRuntimeFailure(input, null, error).catch(() => undefined);
    throw error;
  }
  await expirePreviousPreviews(input.conversationId);
  const manager = new PreviewRuntimeManager();
  let record: RuntimeRecord | null = null;
  let keep = false;
  try {
    record = await bootRuntime(manager, input);
    if (input.signal?.aborted || record.cancelled) throw new ApplicationPreviewError('Preview startup was cancelled.', 'AGENT_CANCELLED');
    let startupRepairs = 0;
    while (record.status !== 'healthy' && record.failure?.failureClass === 'GENERATED_CODE_FAILED' && startupRepairs < 2 && input.model && input.scope && input.architectureArtifact) {
      const failure = record.failure;
      await input.onNotice?.({ checkpoint: 'repairing', activity: 'repairing', taskTitle: 'Repairing preview startup', findingCount: 1 });
      await repairAndRestart(manager, input, record, `${failure.code}: ${failure.message}`, startupRepairs + 1);
      startupRepairs += 1;
      record = refreshed(input.executionId, record);
    }
    if (record.status !== 'healthy' || !record.origin) {
      throw new ApplicationPreviewError(record.failure?.message || 'Preview runtime did not become healthy.', record.failure?.code || 'PREVIEW_RUNTIME_TIMEOUT');
    }
    let origin = record.origin;
    files = await readWorktreeFiles(input.workspace);
    const contract = readContract(files);
    let liveDocument = await readLiveOpenApi(origin, input.signal);
    let live = openApiOperations(liveDocument);
    let divergence = contractDivergence(contract, liveDocument, frontendSource(files));
    let repairs = startupRepairs;
    while (divergence.length && repairs < 2) {
      evidence.openApi = { passed: false, divergence: divergence.map(redact) };
      await repairAndRestart(manager, input, record, `OpenAPI contract divergence: ${divergence.join(' ')}`, repairs + 1);
      repairs += 1;
      record = refreshed(input.executionId, record);
      if (!record.origin || record.status !== 'healthy') throw new ApplicationPreviewError(record.failure?.message || 'Preview did not recover after the API repair.', record.failure?.code || 'API_CONTRACT_DIVERGENCE');
      origin = record.origin;
      files = await readWorktreeFiles(input.workspace);
      liveDocument = await readLiveOpenApi(origin, input.signal);
      live = openApiOperations(liveDocument);
      divergence = contractDivergence(readContract(files), liveDocument, frontendSource(files));
    }
    evidence.repairs = repairs;
    noteRuntime(evidence, record);
    evidence.openApi = { passed: divergence.length === 0, divergence: divergence.map(redact) };
    if (divergence.length) throw new ApplicationPreviewError(`Generated API diverges from the contract: ${divergence.join(', ')}.`, 'API_CONTRACT_DIVERGENCE');
    const reviewed = await reviewRuntime(input, app, design, files, record, origin, live, repairs);
    keep = true;
    evidence.status = 'passed';
    evidence.revisionId = reviewed.revisionId;
    evidence.repairs = reviewed.repairs;
    noteRuntime(evidence, refreshed(input.executionId, record));
    evidence.recordedAt = new Date().toISOString();
    await input.recordEvidence?.(evidence);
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

function noteRuntime(evidence: RuntimeGateEvidence, record: RuntimeRecord) {
  evidence.migration = { passed: record.migration.ok, summary: redact(record.migration.summary).slice(0, 600) };
  evidence.health = {
    database: record.health.database.status === 'healthy',
    backend: record.health.backend.status === 'healthy',
    frontend: record.health.frontend.status === 'healthy',
  };
  evidence.stages = record.stages.slice(-40).map(stage => ({ stage: stage.stage, at: stage.at }));
  evidence.logs = {
    router: tailLines(record.logs.router),
    postgres: tailLines(record.logs.postgres),
    api: tailLines(record.logs.api),
    web: tailLines(record.logs.web),
  };
}

export function securityFindings(security: SecurityBaseline): string[] {
  return security.checks.filter(check => check.status === 'failed').map(check => `${check.tool}: ${check.detail}`);
}

function tailLines(value: string | undefined): string[] {
  return redact(value ?? '').split(/\r?\n/).filter(Boolean).slice(-200).map(line => line.slice(0, 2000));
}

function noteAcceptance(evidence: RuntimeGateEvidence, acceptance: AcceptanceReport, schemaFuzz: SchemaFuzzResult, security: SecurityBaseline) {
  const accessibility = acceptance.steps.find(step => step.id === 'accessibility');
  evidence.browser = {
    passed: acceptance.ok,
    steps: acceptance.steps.map(step => ({ id: step.id, status: step.status, detail: redact(step.detail).slice(0, 600) })),
    consoleErrors: acceptance.consoleErrors.length,
    desktop: acceptance.shots.some(shot => shot.viewport === 'desktop' && !shot.overflow),
    mobile: acceptance.shots.some(shot => shot.viewport === 'mobile' && !shot.overflow),
  };
  evidence.accessibility = accessibility ? { passed: accessibility.status === 'passed', detail: redact(accessibility.detail).slice(0, 600) } : null;
  evidence.schemaFuzz = { passed: schemaFuzz.ok, summary: redact(schemaFuzz.summary).slice(0, 1200) };
  evidence.security = { passed: security.ok, checks: security.checks.map(check => ({ id: check.tool, status: check.status === 'passed' ? 'passed' : 'failed', detail: redact(`${check.detail}${check.status === 'unavailable' ? ' (scanner unavailable)' : ''}`).slice(0, 600) })) };
}

async function reviewRuntime(input: Parameters<typeof runApplicationPreviewGate>[0], app: AppSpec, design: DesignSpec, files: Record<string, string>, record: RuntimeRecord, origin: string, live: ReturnType<typeof openApiOperations>, repairs: number, criticRepaired = false): Promise<ApplicationPreviewResult> {
  await input.onNotice?.(runtimeStageNotice('Running browser checks'));
  let provisioned = app.auth.required ? await provisionRuntimeAccounts(input.workspace, record, input.signal) : { accounts: [], reason: null };
  let acceptance = await runAcceptance(input, app, record, origin, live, provisioned.accounts);
  await writeAcceptanceEvidence(input.workspace, acceptance);
  let findings = acceptanceFindings(app, acceptance, files);
  if (provisioned.reason) findings.push(provisioned.reason);
  let schemaFuzz = await verifyLiveSchema(input, app, record, origin, provisioned.accounts);
  if (!schemaFuzz.ok) findings.push(`Schemathesis: ${schemaFuzz.summary}`);
  let security = await runSecurityBaseline(input.workspace, input.signal);
  // An unavailable scanner still blocks Ready, but a code repair cannot fix it.
  if (!security.ok) findings.push(...securityFindings(security));
  // Repair one observed failure at a time so the specialist has a narrow source boundary.
  let acceptanceRepairs = 0;
  while (findings.length && acceptanceRepairs < 3 && input.model && input.scope && input.architectureArtifact) {
    const target = acceptanceRepairTarget(acceptance, schemaFuzz, security);
    if (!target) break;
    await input.onNotice?.({ checkpoint: 'repairing', activity: 'repairing', taskTitle: 'Repairing issues', findingCount: findings.length });
    const manager = new PreviewRuntimeManager();
    if (input.evidence) noteAcceptance(input.evidence, acceptance, schemaFuzz, security);
    await repairAndRestart(manager, input, record, target, repairs + 1);
    repairs += 1;
    acceptanceRepairs += 1;
    record = refreshed(input.executionId, record);
    if (!record.origin || record.status !== 'healthy') throw new ApplicationPreviewError(record.failure?.message || 'Preview did not recover after repair.', record.failure?.code || 'PREVIEW_RUNTIME_TIMEOUT');
    origin = record.origin;
    files = await readWorktreeFiles(input.workspace);
    const nextLive = openApiOperations(await readLiveOpenApi(origin, input.signal));
    await input.onNotice?.(runtimeStageNotice('Running browser checks'));
    provisioned = app.auth.required ? await provisionRuntimeAccounts(input.workspace, record, input.signal) : { accounts: [], reason: null };
    acceptance = await runAcceptance(input, app, record, origin, nextLive, provisioned.accounts);
    await writeAcceptanceEvidence(input.workspace, acceptance);
    findings = acceptanceFindings(app, acceptance, files);
    if (provisioned.reason) findings.push(provisioned.reason);
    schemaFuzz = await verifyLiveSchema(input, app, record, origin, provisioned.accounts);
    if (!schemaFuzz.ok) findings.push(`Schemathesis: ${schemaFuzz.summary}`);
    security = await runSecurityBaseline(input.workspace, input.signal);
    if (!security.ok) findings.push(...securityFindings(security));
  }
  if (input.evidence) {
    input.evidence.revisionId = input.revisionId;
    input.evidence.repairs = repairs;
    noteAcceptance(input.evidence, acceptance, schemaFuzz, security);
  }
  const shots = acceptance.shots;
  if (shots.length) replaceExecutionShots(input.executionId, shots);
  else clearExecutionShots(input.executionId);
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
  if (input.evidence) {
    input.evidence.critics = { product: product.map(redact), visual: pixels.findings.map(redact), code: code.map(redact), blockers: criticBlockers.map(redact) };
  }
  if (!criticRepaired && findings.length === 0 && (product.length || pixels.findings.length || code.length) && input.model && input.scope && input.architectureArtifact) {
    await input.onNotice?.({ checkpoint: 'repairing', activity: 'repairing', taskTitle: 'Repairing issues', findingCount: product.length + pixels.findings.length + code.length });
    const manager = new PreviewRuntimeManager();
    await repairAndRestart(manager, input, record, [...product, ...pixels.findings, ...code].join(' '), repairs + 1, 'review');
    record = refreshed(input.executionId, record);
    if (!record.origin || record.status !== 'healthy') throw new ApplicationPreviewError(record.failure?.message || 'Preview did not recover after review repair.', record.failure?.code || 'PREVIEW_RUNTIME_TIMEOUT');
    const nextFiles = await readWorktreeFiles(input.workspace);
    const nextLive = openApiOperations(await readLiveOpenApi(record.origin, input.signal));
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
    accessibilityPassed: acceptance.steps.some(step => step.id === 'accessibility' && step.status === 'passed'),
    securityPassed: security.ok,
    codePassed: code.length === 0,
    previewMatches: record.identity.executionId === input.executionId && record.identity.revisionId === input.revisionId,
    criticBlockers,
  });
  const manager = new PreviewRuntimeManager();
  const isolation = await manager.isolationReport(record.runtimeId);
  if (!isolation.ok) criticBlockers.push(...isolation.reasons);
  if (input.evidence) {
    input.evidence.dimensions = { ...gate.dimensions };
    input.evidence.isolation = { passed: isolation.ok, reasons: isolation.reasons.map(redact) };
    input.evidence.critics = { ...(input.evidence.critics ?? { product: [], visual: [], code: [] }), blockers: criticBlockers.map(redact) };
  }
  if (!gate.ready || !isolation.ok) throw new ApplicationPreviewError(gate.reasons.concat(isolation.ok ? [] : isolation.reasons).join(' '), 'QUALITY_GATE');
  await input.onNotice?.({ checkpoint: 'final_verification', activity: 'verification_running', taskTitle: 'Running final checks' });
  await writeEvidence(input.workspace, health, acceptance, isolation.ok, record, schemaFuzz, security);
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
    schemaFuzz,
    security,
    stages: record.stages,
    containerIds: record.containerIds,
    retainWorktree: true,
  };
}

function acceptanceRepairTarget(acceptance: AcceptanceReport, schemaFuzz: SchemaFuzzResult, security: SecurityBaseline): string | null {
  if (!schemaFuzz.ok && schemaFuzz.classification === 'generated_code') return `Schemathesis FastAPI failure: ${schemaFuzz.summary}`;
  const browser = acceptance.steps.find(step => step.status === 'failed');
  if (browser) return `Playwright browser acceptance ${browser.id} failed: ${browser.detail}`;
  const scanner = security.checks.find(check => check.status === 'failed');
  return scanner ? `${scanner.tool} scanner found generated source issue: ${scanner.detail}` : null;
}

async function runAcceptance(input: Parameters<typeof runApplicationPreviewGate>[0], app: AppSpec, record: RuntimeRecord, origin: string, live: ReturnType<typeof openApiOperations>, accounts: SeedAccount[]): Promise<AcceptanceReport> {
  const plan = compileAcceptancePlan(app);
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

async function verifyLiveSchema(input: Parameters<typeof runApplicationPreviewGate>[0], app: AppSpec, record: RuntimeRecord, origin: string, accounts: SeedAccount[]): Promise<SchemaFuzzResult> {
  const headers: Record<string, string> = {};
  if (app.auth.required) {
    const account = accounts[0];
    if (!account) return { ok: false, version: '4.28.0', summary: 'No verifier-owned runtime principal is available.', classification: 'generated_code' };
    const response = await fetch(`${origin}/backend/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [account.identityField]: account.identity, password: account.password }), signal: input.signal });
    if (!response.ok) return { ok: false, version: '4.28.0', summary: `Runtime login returned HTTP ${response.status}.`, classification: 'generated_code' };
    const cookie = response.headers.get('set-cookie')?.split(';')[0]?.trim() ?? '';
    if (!/^deplai_session=[A-Za-z0-9_.-]{20,160}$/.test(cookie)) return { ok: false, version: '4.28.0', summary: 'Runtime login did not set the contracted session cookie.', classification: 'generated_code' };
    headers.Cookie = cookie;
  }
  return runSchemaFuzz({ origin, headers, signal: input.signal ?? new AbortController().signal, docker: { network: record.names.edge, router: record.names.router } });
}

async function repairAndRestart(manager: PreviewRuntimeManager, input: Parameters<typeof runApplicationPreviewGate>[0], record: RuntimeRecord, evidence: string, attempt: number, source: 'runtime' | 'review' = 'runtime'): Promise<void> {
  if (!input.model || !input.scope || !input.architectureArtifact) {
    throw new ApplicationPreviewError(evidence, 'REPAIR_UNAVAILABLE');
  }
  const focusedEvidence = await focusRepairEvidence(input.workspace, evidence);
  const task = createRepairTask({ evidence: focusedEvidence, architecture: input.architectureArtifact, allowedPaths: repairWriteBoundary(focusedEvidence), attempt });
  input.evidence?.repairTriggers.push({ attempt, taskId: task.id, source, revisionId: input.revisionId, findings: redact(evidence).slice(0, 4000) });
  if (source === 'runtime') input.onNotice?.({ checkpoint: 'repairing', taskId: 'task-preview-runtime', specialist: 'runtime-engineer', taskTitle: 'Preview runtime', taskStatus: 'failed', activity: 'verification_failed' });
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
    resumeFailure: focusedEvidence,
    signal: input.signal,
    onActivity: notice => input.onNotice?.({ ...notice, checkpoint: 'repairing', activity: notice.activity === 'preparing' ? 'repairing' : notice.activity }),
  });
  const settled = await input.recordRevision?.('repair', task.id);
  result.trace.sourceRevisionId = settled?.revisionId ?? null;
  input.traces?.push(result.trace);
  const partial = result.code === 'ITERATION_LIMIT' && result.trace.filesChanged.length > 0 && await repairChecksPass(input.workspace, task.verification_commands, input.signal);
  if (result.status !== 'completed' && !partial) {
    throw new ApplicationPreviewError(`Repair agent failed: ${result.code || result.status}. ${evidence.slice(0, 1500)}`, result.code || 'AGENT_FAILED');
  }
  if (!result.trace.filesChanged.length) throw new ApplicationPreviewError('Repair completed without changing generated source.', 'REPAIR_UNAVAILABLE');
  input.onNotice?.({ checkpoint: 'repairing', taskId: task.id, specialist: task.specialist, taskTitle: task.title, taskStatus: 'completed', activity: null });
  const files = await readWorktreeFiles(input.workspace);
  const revisionId = sourceDigest(files);
  if (input.evidence) input.evidence.revisionId = revisionId;
  await manager.cleanup(record.runtimeId);
  if (!record.cleaned || !manager.retarget(input.executionId, revisionId)) throw new ApplicationPreviewError('The repaired source could not be bound to a new preview revision.', 'PREVIEW_RUNTIME_TIMEOUT');
  input.revisionId = revisionId;
  record.cleaned = false;
  record.cancelled = false;
  record.status = 'starting';
  record.failure = null;
  record.origin = null;
  record.migration = { ok: false, summary: '' };
  const restarted = await bootRuntime(manager, input);
  return;
}

/** An out-of-iterations repair is kept only when its own deterministic checks pass on the edited tree. */
export async function repairChecksPass(root: string, commands: string[][], signal?: AbortSignal): Promise<boolean> {
  for (const command of commands) {
    const result = await runAllowlistedVerification(root, command, signal ?? new AbortController().signal);
    if (!result.ok) return false;
  }
  return true;
}

async function focusRepairEvidence(root: string, evidence: string): Promise<string> {
  if (/create-(?:projects|tasks).*locator\.waitFor/i.test(evidence)) {
    const source = await readFile(path.join(root, 'apps', 'api', 'main.py'), 'utf8').catch(() => '');
    const listing = /^def list_tasks\([\s\S]*?(?=^@app\.|\Z)/m.exec(source)?.[0] ?? '';
    if (/JOIN assignments/i.test(listing) && /ORDER BY id/i.test(listing)) {
      return 'FastAPI GET /tasks contains an ambiguous SQL query after joining assignments: ORDER BY id must be ORDER BY t.id, and task filters must use t.project_id and t.status. The combined data loader waits on GET /tasks, so its error also hides a newly created project. Edit apps/api/main.py list_tasks to qualify columns, return one row per task, and populate Task.assignment from the persisted assignment columns. Keep existing cookie checks.';
    }
    if (/yield conn[\s\S]{0,250}conn\.commit\(\)/.test(source)) {
      return 'FastAPI write visibility race in apps/api/main.py: a create request returned 2xx, then the row was absent from the immediate list read. The get_db yield dependency commits only after the handler response. Edit the POST /projects and POST /tasks handlers to call conn.commit() before returning 2xx, and do the same for task assignment and status update handlers. Keep rollback on exceptions and the existing cookie checks. The next request must see durable rows.';
    }
  }
  if (/auth-context.*session did not authenticate \/auth\/me/i.test(evidence)) {
    return 'FastAPI cookie visibility race in apps/api/main.py: POST /auth/login returned 200, but an immediate GET /auth/me received 401; later requests authenticated. Inspect get_db and auth_login. Commit the auth_sessions INSERT before sending the login response, so the cookie resolves on the next request. Also commit other mutating handlers before returning success. Keep expiry and role checks intact.';
  }
  if (/assign-tasks.*(?:waitForFunction|assignment)/i.test(evidence)) {
    const source = await readFile(path.join(root, 'apps', 'api', 'main.py'), 'utf8').catch(() => '');
    const lines = source.split(/\r?\n/);
    const listing = lines.findIndex(line => /^def list_tasks\(/.test(line));
    const listBody = listing >= 0 ? lines.slice(listing, listing + 45).join('\n') : '';
    if (/assignment:\s*Optional\[Assignment\]/.test(source) && /return\s+\[Task\(/.test(listBody) && !/assignment=/.test(listBody)) {
      return `FastAPI GET /tasks does not return persisted task assignments. Relevant current source: apps/api/main.py:${listing + 1} list_tasks returns Task objects without assignment=. Edit that query and response construction to attach the latest assignments row for each task as Assignment(id, task_id, user_id, name). Qualify task columns with t. in WHERE and ORDER BY when joining assignments, so project and status filtering remain valid. The browser assignee selector must show the saved user after GET /tasks and after reload. Keep the existing authentication.`;
    }
  }
  if (/response(?:\[\])?\.assignment is missing/i.test(evidence)) {
    const source = await readFile(path.join(root, 'apps', 'api', 'main.py'), 'utf8').catch(() => '');
    const lines = source.split(/\r?\n/);
    const task = lines.findIndex(line => /^class Task\(BaseModel\):/.test(line));
    const listing = lines.findIndex(line => /^def list_tasks\(/.test(line));
    return `${evidence}\nRelevant current source: apps/api/main.py:${task + 1} Task model; apps/api/main.py:${listing + 1} list_tasks. Repair objective: edit apps/api/main.py now. Define the Assignment Pydantic model before Task (or use a valid forward reference), add Task.assignment: Optional[Assignment] = None, then make GET /tasks populate that field from the latest persisted assignments row for each task. POST /tasks and PATCH /tasks/{id} may return assignment=None until assigned. Keep the existing database schema and auth dependency. Do not finish after reading source; write the model and query changes.`;
  }
  if (/has no represented auth requirement|does not require the contracted .*security scheme|security scheme .* is not declared in components\.securitySchemes/i.test(evidence) || evidence.includes('GET /projects is missing')) {
    const objectives: string[] = [];
    if (/has no represented auth requirement|does not require the contracted .*security scheme|security scheme .* is not declared in components\.securitySchemes/i.test(evidence)) objectives.push('In apps/api/main.py, declare session cookie authentication in live FastAPI OpenAPI using fastapi.security.APIKeyCookie(name="deplai_session", auto_error=False) and Security(session_cookie) in get_current_user. Keep the existing database-backed session validation and reject caller-chosen identity headers.');
    if (evidence.includes('GET /projects is missing')) objectives.push('Add a protected GET /projects route returning persisted project rows with the declared response schema.');
    if (evidence.includes('POST /auth/logout must document its 204 response')) objectives.push('Make POST /auth/logout return HTTP 204 and document that status in OpenAPI.');
    return `${evidence}\nRepair objective: ${objectives.join(' ')} Make these source edits before completing the task.`;
  }
  const mismatch = /\b(PATCH|POST|PUT)\s+(\/[^\s]+)\s+request\.([A-Za-z_][A-Za-z0-9_]*) is not required/i.exec(evidence);
  if (!mismatch) return evidence;
  const source = await readFile(path.join(root, 'apps', 'api', 'main.py'), 'utf8').catch(() => '');
  const lines = source.split(/\r?\n/);
  const field = mismatch[3];
  const candidates = lines.map((line, index) => ({ line, index })).filter(item => new RegExp(`^\\s*${field}\\s*:`).test(item.line));
  const target = candidates.find(item => /Optional|=\s*None/.test(item.line)) ?? candidates[0];
  if (!target) return evidence;
  return `${evidence}\nRelevant current source: apps/api/main.py:${target.index + 1}: ${redact(target.line.trim()).slice(0, 180)}\nRepair objective: edit the request model used by ${mismatch[1].toUpperCase()} ${mismatch[2]} so ${field} is required in its live OpenAPI request schema. Make the source edit before completing the task.`;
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

async function writeEvidence(root: string, health: RuntimeHealth, acceptance: AcceptanceReport, isolationOk: boolean, record: RuntimeRecord, schemaFuzz: SchemaFuzzResult, security: SecurityBaseline): Promise<void> {
  const dir = path.join(root, '.deplai');
  await writeFile(path.join(dir, 'runtime-health.json'), `${JSON.stringify({ ...health, isolationOk, schemaFuzz, security, stages: record.stages, containerIds: record.containerIds }, null, 2)}\n`, 'utf8');
  await writeAcceptanceEvidence(root, acceptance);
}

async function writeAcceptanceEvidence(root: string, acceptance: AcceptanceReport): Promise<void> {
  const dir = path.join(root, '.deplai');
  const steps = acceptance.steps.map(step => ({ ...step, detail: redact(step.detail) }));
  await writeFile(path.join(dir, 'acceptance-report.json'), `${JSON.stringify({
    ok: acceptance.ok,
    executionId: acceptance.executionId,
    revisionId: acceptance.revisionId,
    origin: acceptance.origin,
    steps,
    consoleErrors: acceptance.consoleErrors.map(redact),
    screenshotIds: acceptance.screenshotIds,
    accessibility: acceptance.accessibility,
  }, null, 2)}\n`, 'utf8');
}

/** The failed candidate stays durable: its source becomes a `failed` revision and the redacted runtime evidence is stored beside it. */
async function persistRuntimeFailure(input: Parameters<typeof runApplicationPreviewGate>[0], record: RuntimeRecord | null, error: ApplicationPreviewError): Promise<void> {
  const captured = await input.recordRevision?.('failed');
  const evidence = input.evidence ?? emptyGateEvidence(input.executionId, input.revisionId);
  if (captured) evidence.revisionId = captured.revisionId;
  if (record) noteRuntime(evidence, record);
  evidence.status = 'failed';
  evidence.failure = {
    code: error.code,
    message: redact(error.message).slice(0, 1200),
    service: record?.failure?.service ?? null,
  };
  evidence.recordedAt = new Date().toISOString();
  await input.recordEvidence?.(evidence);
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

async function readLiveOpenApi(origin: string, signal?: AbortSignal): Promise<LiveOpenApiDocument> {
  const response = await fetch(`${origin}/backend/openapi.json`, { signal, headers: { accept: 'application/json' } });
  if (!response.ok) throw new ApplicationPreviewError(`Live OpenAPI returned ${response.status}.`, 'API_CONTRACT_DIVERGENCE');
  return await response.json() as LiveOpenApiDocument;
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

function contractDivergence(contract: OpenApiContract | null, live: LiveOpenApiDocument, source: string): string[] {
  if (!contract) return ['OpenAPI contract is missing.'];
  const operations = openApiOperations(live);
  return [...openApiContractGaps(contract, live), ...frontendApiGaps(source, operations).map(item => `frontend ${item}`)];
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
