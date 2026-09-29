import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentModel } from './agent-model';
import { compileBuildSpec, alignGuidelines, type BuildComplexity, type BuildSpec } from './build-spec';
import { directionFromSpec, type DesignDirection } from './design-direction';
import { planImplementation, type ImplementationPlan } from './implementation-plan';
import { renderProduct, type RenderedProduct } from './implement-product';
import { nominateReviewRoutes, planProduct, type ProductPlan } from './product-plan';
import { takeAnswers, type InterviewAnswer } from './product-interview';
import { attachPreviewDocument, listPreviewIds, previewIsCurrent, replacePreviewExecution, revokePreview, servePreview, type PreviewBinding } from './preview-app';
import { executionAnomaly, measureImplementation, validateSemantics } from './semantic-gate';
import { stampIdentity } from './visual-critic';
import { responsiveIssues, reviewCode, reviewProduct, reviewStructure, reviewVisualQuality } from './quality-review';
import { captureVersionedPreview, executionShots, replaceExecutionShots, type RenderCapture, type VersionedCaptureRequest } from './preview-browser';
import { critiqueRenderedPixels, parseVisualVerdict, planVisualRepair, scalePng, shotsBelongToExecution, scrubVisualFindings, visualCriticPrompt, type PixelShot } from './pixel-critic';
import { logDiagnosticsPersistFailure, runningCheckpoint, terminalCheckpoint, type ExecutionCheckpoint, type ExecutionIdentity } from './execution-diagnostics';
import { createProgressSession } from './execution-reporter';
import type { ActivityNotice, ProgressSignal } from './execution-progress';
import { AgentTaskFailure, createRepairTask, executeBuildTask, readWorktreeFiles, runProductionImplementation, type TaskAgentTrace } from './task-executor';
import { conversationClosed } from './conversation-activity';
import { ConversationAccessError } from './conversation-types';
import { writeUserCodebase } from './user-codebase';
import { worktreeRecorder, type RevisionCaptureFailure, type RevisionRecorder, type RevisionStore } from './revision-store';import type { ImplementationSeed } from './task-executor';
import { RUNTIME_GATE_ARTIFACT } from './runtime-gate-evidence';
import { applicationRuntimeGaps, parseRuntimeHealth, type QualityDimensions } from './ready-gate';
import type { ArchitectureArtifact } from './architect';
import type { BuildScope } from './contracts';
import { ApplicationPreviewError, runApplicationPreviewGate } from './application-preview-gate';
import { EvaluatorUnavailable, visualEvaluatorModel, type EvaluatorModel } from './critics/evaluators';
import { runtimePreviewUrl } from './preview-frame';
import { PRODUCT_SPEC_ARTIFACT, runV1Pipeline, V1_CODING_MODEL, V1BuildError, type V1Mode, type V1PipelineInput, type V1PipelineResult, type V1TaskRecord } from './v1/pipeline';
import { validateProductSpec, type ProductSpec } from './v1/product-spec';

export class BuildBlocked extends Error {
  readonly status = 'blocked';
  readonly code: string;
  constructor(message: string, code = 'BUILD_BLOCKED') {
    super(message);
    this.name = 'BuildBlocked';
    this.code = code;
  }
}

export class BuildPaused extends Error {
  readonly status = 'paused';
}

export type PipelineEvent = { type: string; buildSpecId: string; version: number; executionId: string; detail?: string };
export type StageUsage = {
  stage: string;
  calls: number;
  maxTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  durationMs: number;
  filesRead: number;
  filesChanged: number;
  validation: string;
};
export type StageImage = { label: string; mediaType: 'image/png'; base64: string };
export type StageCall = { stage: string; system: string; user: string; maxTokens: number; images?: StageImage[] };
export type ModelResult = { output: string; usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number } };

export type PipelineInput = {
  userId: string;
  interviewId: string;
  answers: InterviewAnswer[];
  guidelines: Record<string, unknown>;
  inject?: 'builder-error' | 'semantic-mismatch' | 'stale-preview' | 'render-error' | 'missing-design' | 'budget';
  repairLimit?: number;
  seed?: { files: Record<string, string>; preview: string };
  conversationId?: string;
  organizationId?: string;
  agentModel?: AgentModel;
  complete?: (call: StageCall) => Promise<string | ModelResult>;
  capture?: (input: VersionedCaptureRequest) => Promise<RenderCapture> | RenderCapture;
  recordExecution?: (checkpoint: ExecutionCheckpoint) => Promise<void>;
  applyProgress?: (signal: ProgressSignal) => Promise<void>;
  signal?: AbortSignal;
  onWorktree?: (root: string) => void | Promise<void>;
  onPreview?: (id: string) => void;
  /** Durable generated-source store. Every production build records its revisions here. */
  revisions?: RevisionStore;
  /** Starts a fix build from a failed execution's durable revision. */
  fixSeed?: FixSeed;
  /** Generation stack. `nextjs-v1` is the fixed Next.js/Prisma builder; `legacy` keeps the multi-service path. */
  stack?: 'nextjs-v1' | 'legacy';
  /** Starts a modify build from a completed execution's durable revision (nextjs-v1). */
  modifySeed?: ModifySeed;
  /** Visual and product critics for nextjs-v1. Without one, evaluator checks are recorded as unavailable. */
  evaluator?: EvaluatorModel;
  v1Telemetry?: (executionId: string) => Pick<V1PipelineInput, 'recordTask' | 'recordEvaluation'>;
};

export type ModifySeed = { parentExecutionId: string; projectId: string; seedRevisionId: string; request: string };

export type FixSeed = Omit<ImplementationSeed, 'materialize'> & { projectId: string };

export type DeliveredCodebase = {
  status: 'ready';
  note: string;
  decisions: Array<{ question: string; answer: string }>;
  files: Array<{ path: string; contents: string }>;
  preview: { url: string; reason: string; id: string; executionId: string; buildSpecId: string; buildSpecVersion: number };
  quality: {
    runtime: boolean;
    intent: boolean;
    coverage: boolean;
    visual: boolean;
    identity: boolean;
    assumptions: boolean;
    product: boolean;
    code: boolean;
    responsive: boolean;
    accessibility?: boolean;
    security?: boolean;
  };
  diagnostics: {
    buildSpecId: string;
    version: number;
    originalRequest: string;
    executionId: string;
    previewId: string;
    codebaseId: string;
    events: string[];
    stageUsage: StageUsage[];
    plannerSummary: string;
    builderReceivedSpec: true;
    critiqueCount: number;
    repairCount: number;
    renderCount: number;
    visualEvidence: string;
    screenshots: Array<Omit<PixelShot, 'png'>>;
    agentTraces: TaskAgentTrace[];
    dimensions?: QualityDimensions;
  };
};

type AgentWorkspace = {
  root: string;
  architecture: ArchitectureArtifact;
  revision: string;
  scope: BuildScope;
  traces: TaskAgentTrace[];
  model: AgentModel;
  retain?: boolean;
  recordRevision?: RevisionRecorder;
};

type Prepared = {
  userId: string;
  decisions: Array<{ question: string; answer: string }>;
  guidelines: Record<string, unknown>;
  spec: BuildSpec;
  plan: ProductPlan;
  design: DesignDirection;
  architecture: ImplementationPlan;
  executionId: string;
  conversationId: string;
};

type Assessment = {
  semanticPass: boolean;
  intent: boolean;
  coverage: boolean;
  productMismatch: boolean;
  visualPass: boolean;
  designPass: boolean;
  codePass: boolean;
  runtimePass: boolean;
  responsivePass: boolean;
  reasons: string[];
  shots: RenderCapture | null;
  visualFindings: string[];
  anomaly: string | null;
};

export function stageTokenBudget(complexity: BuildComplexity, stage: string) {
  const substantial = complexity === 'large' || complexity === 'application' || complexity === 'complex-application';
  const budgets: Record<string, number> = {
    planner: substantial ? 4096 : 2048,
    design: substantial ? 8192 : 4096,
    architect: substantial ? 8192 : 2048,
    builder: substantial ? 32768 : complexity === 'medium' ? 8192 : 4096,
    repair: substantial ? 32768 : 4096,
    'product-critic': 4096,
    'visual-critic': 4096,
    'code-critic': 4096,
  };
  return budgets[stage] ?? 2048;
}

function buildDeleted(input: PipelineInput, conversationId?: string) {
  return Boolean(conversationId && conversationClosed(conversationId));
}

export async function runBuildPipeline(input: PipelineInput): Promise<DeliveredCodebase> {
  if (buildDeleted(input, input.conversationId)) throw new ConversationAccessError(404);
  assertInjectedFailure(input);
  const prepared = prepareBuild(input);
  const events = initialEvents(prepared);
  const stageUsage: StageUsage[] = [];
  recordStage(stageUsage, 'context', { validation: 'spec-created', filesRead: 0 });
  recordStage(stageUsage, 'planning', { validation: prepared.plan.summary, filesChanged: 0 });
  recordStage(stageUsage, 'design', { validation: prepared.design.composition });
  recordStage(stageUsage, 'architecture', { validation: prepared.architecture.components.join(',') });
  let rendered: RenderedProduct = input.inject === 'semantic-mismatch'
    ? { files: { 'apps/web/index.html': '<h1>Team CRM</h1><p>Add Client</p><p>Clients</p><p>Dashboard</p>' }, preview: '<html><head></head><body><h1>Team CRM</h1><button>Add Client</button><p>Clients</p><p>Dashboard</p></body></html>', trace: [], completedRequirements: [] }
    : input.seed
      ? { files: input.seed.files, preview: input.seed.preview, trace: [], completedRequirements: [] }
      : renderProduct(prepared.spec, prepared.plan, prepared.design, prepared.architecture);
  recordStage(stageUsage, 'implementation', { validation: 'files-written', filesChanged: Object.keys(rendered.files).length });
  let workspace: AgentWorkspace | null = null;
  let opened = false;
  let terminalRecorded = false;
  const progress = input.applyProgress ? createProgressSession({
    executionId: prepared.executionId,
    conversationId: prepared.conversationId,
    specId: prepared.spec.id,
    specVersion: prepared.spec.version,
    apply: input.applyProgress,
  }) : null;
  const emit = async (notice: ActivityNotice) => {
    if (!progress) return;
    try { await progress.emit(notice); } catch { /* The next heartbeat retries a missed status write. */ }
  };
  try {
    if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
    await rememberRunning(input, prepared, events, progress?.seed ?? null);
    opened = true;
    await emit({ checkpoint: 'architecting', activity: 'preparing' });
    if (prepared.spec.blockReason) {
      await rememberFailure(input, prepared, events, new BuildBlocked(prepared.spec.blockReason), [], null);
      terminalRecorded = true;
      throw new BuildBlocked(prepared.spec.blockReason);
    }
    if (input.inject === 'render-error') {
      await rememberFailure(input, prepared, events, new BuildBlocked('The preview renderer failed.'), [], null);
      terminalRecorded = true;
      throw new BuildBlocked('The preview renderer failed.');
    }
    if (input.stack === 'nextjs-v1' && !input.inject) {
      return await runNextjsV1(prepared, input, events, stageUsage, emit, () => { terminalRecorded = true; });
    }
    if (input.agentModel && modelDepth(prepared.spec.complexity) && input.inject !== 'semantic-mismatch') {
      const root = await mkdtemp(path.join(tmpdir(), 'deplai-build-'));
      await input.onWorktree?.(root);
      events.push(event(prepared, 'AgentImplementationStarted'));
      const recordRevision = revisionRecorder(input, prepared, root, events);
      try {
        if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
        const seed = await implementationSeed(input, prepared);
        const outcome = await runProductionImplementation({
          request: prepared.spec.originalRequest,
          conversationId: prepared.conversationId,
          buildSpecId: prepared.spec.id,
          buildSpecVersion: prepared.spec.version,
          executionId: prepared.executionId,
          userId: prepared.userId,
          organizationId: input.organizationId,
          model: input.agentModel,
          root,
          constraints: agentConstraints(prepared.spec),
          seedFiles: rendered.files,
          onActivity: (notice) => emit(notice),
          signal: input.signal,
          recordRevision,
          seed,
        });
        workspace = { root, architecture: outcome.architecture, revision: outcome.revision, scope: outcome.scope, traces: outcome.traces, model: input.agentModel, recordRevision };
        rendered = { files: outcome.files, preview: outcome.preview, trace: prepared.architecture.trace, completedRequirements: prepared.spec.requirements.functional };
        for (const trace of outcome.traces) recordAgentStage(stageUsage, trace);
        events.push(event(prepared, 'AgentImplementationCompleted', outcome.traces.map(trace => `${trace.taskId}:${trace.resolvedSkills.join('+') || 'none'}`).join(' ')));
      } catch (error) {
        const traces = error instanceof AgentTaskFailure ? error.traces : [];
        if (!buildDeleted(input, prepared.conversationId)) {
          await recordRevision?.('failed', traces.at(-1)?.taskId ?? null);
          await rememberFailure(input, prepared, events, error, traces, root);
          terminalRecorded = true;
        }
        await rm(root, { recursive: true, force: true });
        if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
        if (error instanceof AgentTaskFailure) throw new BuildBlocked(error.message);
        throw error;
      }
    } else if (input.complete && modelDepth(prepared.spec.complexity)) {
      await emit({ checkpoint: 'implementing', activity: 'requesting_model' });
      rendered = await improveWithModel(prepared, rendered, async (call) => {
        if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
        const result = await input.complete!(call);
        if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
        return result;
      }, events, stageUsage);
    } else {
      await emit({ checkpoint: 'implementing', activity: 'writing_file' });
    }
    return await finalizeBuild(prepared, rendered, input, events, stageUsage, workspace, emit);
  } catch (error) {
    if (buildDeleted(input, prepared.conversationId)) throw error instanceof ConversationAccessError ? error : new ConversationAccessError(404);
    const active = workspace as AgentWorkspace | null;
    if (opened && !terminalRecorded) {
      await active?.recordRevision?.('failed');
      await rememberFailure(input, prepared, events, error, active?.traces ?? [], active?.root ?? null);
    }
    throw error;
  } finally {
    progress?.stop();
    if (workspace && !workspace.retain) await rm(workspace.root, { recursive: true, force: true });
  }
}

export async function runBuildPipelineWithModel(input: PipelineInput & { complete: (call: StageCall) => Promise<string | ModelResult> }): Promise<DeliveredCodebase> {
  return runBuildPipeline(input);
}

export function parseModelFiles(output: string): Record<string, string> | null {
  const text = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(text) as { files?: Array<{ path?: unknown; contents?: unknown }> };
    if (!parsed || !Array.isArray(parsed.files) || !parsed.files.length) return null;
    const files: Record<string, string> = {};
    for (const file of parsed.files) {
      if (typeof file.path !== 'string' || typeof file.contents !== 'string') return null;
      if (!/^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(file.path) || file.path.split('/').includes('..')) return null;
      files[file.path] = file.contents;
    }
    return files;
  } catch {
    return null;
  }
}

function assertInjectedFailure(input: PipelineInput) {
  if (input.inject === 'budget') throw new BuildPaused('Build paused: the compute budget was reached before review could pass.');
  if (input.inject === 'builder-error') throw new BuildBlocked('The builder failed before any application was written.');
  if (input.inject === 'missing-design') throw new BuildBlocked('Design direction is missing, so the build stopped.');
}

function prepareBuild(input: PipelineInput): Prepared {
  const confirmed = takeAnswers(input.userId, input.interviewId, input.answers);
  const spec = compileBuildSpec({ userId: input.userId, interviewId: input.interviewId, request: confirmed.request, decisions: confirmed.decisions, guidelines: input.guidelines });
  const guidelines = alignGuidelines(spec, input.guidelines);
  const plan = planProduct(spec);
  const design = directionFromSpec(spec, guidelines);
  const architecture = planImplementation(spec, plan, design);
  return { userId: input.userId, decisions: confirmed.decisions.map(item => ({ question: item.question, answer: item.answer })), guidelines, spec, plan, design, architecture, executionId: randomUUID(), conversationId: input.conversationId?.trim() || input.interviewId };
}

/** A delivered build is only Ready once its source is durable. The codebase folder is the legacy store for callers without one. */
async function persistDelivered(input: PipelineInput, prepared: Prepared, files: Record<string, string>) {
  if (!input.revisions) {
    writeUserCodebase(prepared.userId, prepared.executionId, files);
    return;
  }
  try {
    await input.revisions.captureFiles(files, { userId: prepared.userId, conversationId: prepared.conversationId, executionId: prepared.executionId, kind: 'ready' });
  } catch (error) {
    throw new BuildBlocked(`The delivered source could not be stored durably: ${error instanceof Error ? error.message : 'revision capture failed'}.`, 'REVISION_CAPTURE_FAILED');
  }
}

function revisionRecorder(input: PipelineInput, prepared: Prepared, root: string, events: PipelineEvent[]): RevisionRecorder | undefined {
  if (!input.revisions) return undefined;
  return worktreeRecorder(input.revisions, root, { userId: prepared.userId, conversationId: prepared.conversationId, executionId: prepared.executionId }, (failure: RevisionCaptureFailure) => {
    events.push(event(prepared, 'RevisionCaptureFailed', `${failure.kind}${failure.taskId ? `:${failure.taskId}` : ''} ${failure.message}`));
  });
}

async function implementationSeed(input: PipelineInput, prepared: Prepared): Promise<ImplementationSeed | undefined> {
  const seed = input.fixSeed;
  if (!seed) return undefined;
  const store = input.revisions;
  if (!store) throw new BuildBlocked('A fix build needs the durable revision store to restore the failed source.', 'SEED_UNAVAILABLE');
  await store.recordLineage(prepared.executionId, { parentExecutionId: seed.parentExecutionId, seedRevisionId: seed.seedRevisionId });
  return {
    ...seed,
    materialize: async (root) => { await store.materialize(prepared.userId, seed.projectId, seed.seedRevisionId, root); },
  };
}

function checkpointIdentity(prepared: Prepared, events: PipelineEvent[]): ExecutionIdentity {
  return {
    userId: prepared.userId,
    conversationId: prepared.conversationId,
    clarificationId: prepared.spec.interviewId,
    executionId: prepared.executionId,
    spec: prepared.spec as unknown as Record<string, unknown>,
    summary: prepared.plan.summary,
    decisions: prepared.decisions,
    events: events.map((item) => item.type),
  };
}

async function rememberRunning(input: PipelineInput, prepared: Prepared, events: PipelineEvent[], progress: ExecutionCheckpoint['progress']) {
  if (!input.recordExecution || buildDeleted(input, prepared.conversationId)) return;
  await input.recordExecution({ ...runningCheckpoint(checkpointIdentity(prepared, events)), progress });
}

async function rememberFailure(input: PipelineInput, prepared: Prepared, events: PipelineEvent[], error: unknown, traces: TaskAgentTrace[], worktree: string | null) {
  if (!input.recordExecution || buildDeleted(input, prepared.conversationId)) return;
  const checkpoint = terminalCheckpoint(checkpointIdentity(prepared, events), error, traces, worktree);
  try {
    await input.recordExecution(checkpoint);
  } catch {
    logDiagnosticsPersistFailure(prepared.executionId, prepared.conversationId);
    try {
      await input.recordExecution({ ...checkpoint, traces: [], diagnosticsIncomplete: true });
    } catch {
      logDiagnosticsPersistFailure(prepared.executionId, prepared.conversationId);
    }
  }
}

function initialEvents(prepared: Prepared): PipelineEvent[] {
  const base = { buildSpecId: prepared.spec.id, version: prepared.spec.version, executionId: prepared.executionId };
  return [
    { ...base, type: 'BuildSpecCreated' },
    { ...base, type: 'RepositoryDiscovery', detail: 'No repository attached. Greenfield codebase for this request.' },
    { ...base, type: 'PlannerStarted', detail: prepared.plan.summary },
    { ...base, type: 'DesignDirectionCreated' },
    { ...base, type: 'ImplementationPlanned' },
    { ...base, type: 'BuilderStarted' },
  ];
}

async function finalizeBuild(prepared: Prepared, rendered: RenderedProduct, input: PipelineInput, events: PipelineEvent[], stageUsage: StageUsage[], workspace: AgentWorkspace | null, emit: (notice: ActivityNotice) => Promise<void> = async () => undefined): Promise<DeliveredCodebase> {
  if (prepared.spec.appSpec?.profile === 'application') return finalizeApplicationPreview(prepared, rendered, input, events, stageUsage, workspace, emit);
  const limit = input.repairLimit ?? (input.inject === 'semantic-mismatch' ? 0 : prepared.spec.buildDepth === 'deep' ? 3 : 2);
  const capture = (request: VersionedCaptureRequest) => {
    if (buildDeleted(input, prepared.conversationId)) return { status: 'unavailable' as const, reason: 'Preview capture was cancelled.' };
    if (input.capture) return input.capture(request);
    return captureVersionedPreview(request, { signal: input.signal });
  };
  const binding: PreviewBinding = { buildSpecId: prepared.spec.id, buildSpecVersion: prepared.spec.version, executionId: prepared.executionId, interviewId: prepared.spec.interviewId, conversationId: prepared.conversationId };
  if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
  const opened = servePreview(prepared.userId, '<!doctype html><title>Preview</title>', [prepared.plan.primaryCta], binding);
  input.onPreview?.(opened.id);
  const routes = nominateReviewRoutes(prepared.plan);
  let current = rendered;
  let repairs = 0;
  let critiqueCount = 0;
  let renderCount = 0;
  let previousFindings: string[] = [];
  const started = Date.now();
  try {
    await emit({ checkpoint: 'preview_starting', activity: 'starting_preview' });
    await emit({ checkpoint: 'rendering', activity: 'capturing_screenshot' });
    let report = await assess(prepared, current, capture, input.complete, stageUsage, opened.id, binding, routes, previousFindings);
    critiqueCount += 1;
    renderCount += report.shots?.status === 'captured' ? 1 : 0;
    await emit({ checkpoint: 'product_review', activity: 'reviewing' });
    await emit({ checkpoint: 'visual_review', activity: 'reviewing' });
    await emit({ checkpoint: 'code_review', activity: 'reviewing' });
    events.push(event(prepared, 'ProductReviewStarted'));
    events.push(event(prepared, 'VisualReviewStarted', visualDetail(prepared.spec, report.shots)));
    events.push(event(prepared, 'CodeReviewStarted'));
    while (needsRepair(prepared.spec, report) && repairs < limit) {
      if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
      repairs += 1;
      if (report.visualFindings.length) {
        const plan = planVisualRepair(prepared.executionId, report.visualFindings);
        previousFindings = plan.findings;
        events.push(event(prepared, 'RepairPlanCreated', plan.actions.join(' ')));
      }
      const repairEvidence = report.productMismatch ? 'Architecture rebuild because the product did not match the request.' : report.visualFindings.join(' ') || report.reasons.join(' ') || 'Quality repair';
      const findingCount = report.visualFindings.length + report.reasons.length;
      await emit({ checkpoint: 'repairing', activity: 'repairing', findingCount });
      events.push(event(prepared, 'RepairStarted', repairEvidence));
      current = workspace ? await repairWithAgent(prepared, workspace, input, current, repairEvidence, repairs, events, stageUsage, emit) : renderProduct(prepared.spec, prepared.plan, prepared.design, prepared.architecture);
      await emit({ checkpoint: 'rendering', activity: 'capturing_screenshot' });
      report = await assess(prepared, current, capture, input.complete, stageUsage, opened.id, binding, routes, previousFindings);
      critiqueCount += 1;
      renderCount += report.shots?.status === 'captured' ? 1 : 0;
      await emit({ checkpoint: 'product_review', activity: 'reviewing' });
      await emit({ checkpoint: 'visual_review', activity: 'reviewing' });
      await emit({ checkpoint: 'code_review', activity: 'reviewing' });
      events.push(event(prepared, 'RenderStarted'));
      events.push(event(prepared, 'ProductReviewStarted'));
      events.push(event(prepared, 'VisualReviewStarted', visualDetail(prepared.spec, report.shots)));
      events.push(event(prepared, 'CodeReviewStarted'));
    }
    recordStage(stageUsage, 'review', { durationMs: Date.now() - started, validation: report.reasons.join(' ') || 'passed', calls: critiqueCount });
    if (repairs) recordStage(stageUsage, 'repair', { validation: `${repairs} repair cycles`, filesChanged: Object.keys(current.files).length, calls: repairs });
    if (report.shots?.status === 'rejected') throw new BuildBlocked(report.shots.reason);
    if (report.productMismatch) throw new BuildBlocked(`Build blocked: Rejected: the generated product does not match ${prepared.spec.product.category}.`);
    if (requiresPixels(prepared.spec) && report.runtimePass && report.shots?.status !== 'captured') {
      const reason = report.shots?.status === 'unavailable' ? report.shots.reason : 'No screenshot was captured.';
      throw new BuildBlocked(`Visual review did not run: ${reason}`);
    }
    if (!report.semanticPass || !report.visualPass || !report.designPass || !report.codePass || !report.runtimePass || !report.responsivePass || report.anomaly) {
      throw new BuildBlocked(`Build blocked: ${report.reasons.join(' ') || report.anomaly || 'Quality checks failed.'}`);
    }
    if (input.inject === 'stale-preview') replacePreviewExecution(opened.id, prepared.userId);
    await emit({ checkpoint: 'final_verification', activity: 'verification_running' });
    if (!previewIsCurrent(opened.id, prepared.userId, binding)) throw new BuildBlocked('Preview is stale and was not shown.');
    const previewHtml = stampIdentity(current.preview.replaceAll('__ID__', opened.id), prepared.spec, prepared.executionId, prepared.conversationId);
    if (!attachPreviewDocument(opened.id, prepared.userId, previewHtml)) throw new BuildBlocked('Preview identity does not match this execution.');
    if (report.shots?.status === 'captured') events.push(event(prepared, 'RenderCaptured', report.shots.source));
    events.push(event(prepared, 'SemanticValidationPassed'));
    events.push(event(prepared, 'ArtifactCreated'));
    const sessionFiles = publishFiles(prepared, current, previewHtml, { critiqueCount, repairs, renderCount }, workspace?.traces ?? []);
    if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
    await persistDelivered(input, prepared, sessionFiles);
    events.push(event(prepared, 'ReadyForReview'));
    const visualEvidence = report.shots?.status === 'captured' ? `playwright:${report.shots.executionId}` : 'not-required';
    const screenshots = executionShots(prepared.executionId).map(({ png: _png, ...shot }) => shot);
    const visualPhrase = requiresPixels(prepared.spec) ? 'rendered visual review, code review' : 'code review';
    return {
      status: 'ready',
      note: `${prepared.spec.product.name} is ready to review. Intent, assumption safety, coverage, runtime, preview identity, product review, ${visualPhrase}, and responsive review passed.`,
      decisions: prepared.decisions,
      files: Object.entries(sessionFiles).map(([path, contents]) => ({ path, contents })),
      preview: { url: opened.url, reason: 'This preview is the page generated for the current build spec.', id: opened.id, executionId: prepared.executionId, buildSpecId: prepared.spec.id, buildSpecVersion: prepared.spec.version },
      quality: { runtime: true, intent: report.intent, coverage: report.coverage, visual: report.visualPass, identity: true, assumptions: true, product: true, code: true, responsive: true },
      diagnostics: {
        buildSpecId: prepared.spec.id,
        version: prepared.spec.version,
        originalRequest: prepared.spec.originalRequest,
        executionId: prepared.executionId,
        previewId: opened.id,
        codebaseId: prepared.executionId,
        events: events.map(item => item.type),
        stageUsage,
        plannerSummary: prepared.plan.summary,
        builderReceivedSpec: true,
        critiqueCount,
        repairCount: repairs,
        renderCount,
        visualEvidence,
        screenshots,
        agentTraces: workspace?.traces ?? [],
      },
    };
  } catch (error) {
    revokePreview(opened.id, prepared.userId);
    throw error;
  }
}

async function finalizeApplicationPreview(prepared: Prepared, rendered: RenderedProduct, input: PipelineInput, events: PipelineEvent[], stageUsage: StageUsage[], workspace: AgentWorkspace | null, emit: (notice: ActivityNotice) => Promise<void>): Promise<DeliveredCodebase> {
  if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
  if (!workspace) throw new BuildBlocked('Application builds require the generated worktree before preview.', 'MISSING_GENERATED_REVISION');
  const started = Date.now();
  let preview;
  try {
    preview = await runApplicationPreviewGate({
      userId: prepared.userId,
      conversationId: prepared.conversationId,
      executionId: prepared.executionId,
      spec: prepared.spec,
      decisions: prepared.decisions,
      workspace: workspace.root,
      revisionId: workspace.revision,
      model: input.agentModel,
      scope: workspace.scope,
      architectureArtifact: workspace.architecture,
      constraints: agentConstraints(prepared.spec),
      traces: workspace.traces,
      organizationId: input.organizationId,
      signal: input.signal,
      controlEnv: process.env,
      onNotice: emit,
      recordRevision: workspace.recordRevision,
      recordEvidence: input.revisions ? async (evidence) => {
        try {
          await input.revisions!.attachArtifacts({ userId: prepared.userId, conversationId: prepared.conversationId, executionId: prepared.executionId }, { [RUNTIME_GATE_ARTIFACT]: `${JSON.stringify(evidence, null, 2)}\n` }, evidence.revisionId);
        } catch {
          events.push(event(prepared, 'RevisionCaptureFailed', 'runtime gate evidence'));
        }
      } : undefined,
    });
  } catch (error) {
    if (error instanceof ApplicationPreviewError) throw new BuildBlocked(error.message, error.code);
    throw error;
  }
  workspace.retain = true;
  workspace.revision = preview.revisionId;
  events.push(event(prepared, 'ProductReviewStarted'));
  events.push(event(prepared, 'VisualReviewStarted', 'runtime-preview'));
  events.push(event(prepared, 'CodeReviewStarted'));
  events.push(event(prepared, 'SemanticValidationPassed'));
  events.push(event(prepared, 'ArtifactCreated'));
  recordStage(stageUsage, 'review', { durationMs: Date.now() - started, validation: 'runtime-preview', calls: 1 });
  if (preview.repairs) recordStage(stageUsage, 'repair', { validation: `${preview.repairs} repair cycles`, calls: preview.repairs });
  const files = await readWorktreeFiles(workspace.root);
  const current = { ...rendered, files, preview: files['apps/web/app/page.tsx'] ?? files['apps/web/page.tsx'] ?? '' };
  const note = '<!doctype html><title>Runtime preview</title><p>This application is served from its preview runtime.</p>';
  const sessionFiles = publishFiles(prepared, current, note, { critiqueCount: 1, repairs: preview.repairs, renderCount: preview.shots.length }, workspace.traces);
  input.onPreview?.(preview.previewId);
  if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
  await persistDelivered(input, prepared, sessionFiles);
  events.push(event(prepared, 'ReadyForReview'));
  const screenshots = preview.shots;
  return {
    status: 'ready',
    note: `${prepared.spec.product.name} is ready to review. The generated revision passed runtime health, browser acceptance, product review, visual review, and code review.`,
    decisions: prepared.decisions,
    files: Object.entries(sessionFiles).map(([filePath, contents]) => ({ path: filePath, contents })),
    preview: {
      url: preview.url,
      reason: 'This preview is the running application for the generated revision.',
      id: preview.previewId,
      executionId: prepared.executionId,
      buildSpecId: prepared.spec.id,
      buildSpecVersion: prepared.spec.version,
    },
    quality: {
      runtime: preview.dimensions.runtime,
      intent: preview.dimensions.intent,
      coverage: preview.dimensions.behavior,
      visual: preview.dimensions.visual,
      identity: preview.dimensions.previewIdentity,
      assumptions: true,
      product: preview.dimensions.intent && preview.dimensions.behavior,
      code: preview.dimensions.code,
      responsive: preview.dimensions.responsive,
      accessibility: preview.dimensions.accessibility,
      security: preview.dimensions.security,
    },
    diagnostics: {
      buildSpecId: prepared.spec.id,
      version: prepared.spec.version,
      originalRequest: prepared.spec.originalRequest,
      executionId: prepared.executionId,
      previewId: preview.previewId,
      codebaseId: prepared.executionId,
      events: events.map(item => item.type),
      stageUsage,
      plannerSummary: prepared.plan.summary,
      builderReceivedSpec: true,
      critiqueCount: 1,
      repairCount: preview.repairs,
      renderCount: preview.shots.length,
      visualEvidence: screenshots.length ? `playwright:${prepared.executionId}` : 'missing',
      screenshots,
      agentTraces: workspace.traces,
      dimensions: preview.dimensions,
    },
  };
}

const unavailableEvaluator: EvaluatorModel = async () => { throw new EvaluatorUnavailable('No evaluator model is configured for this build.'); };

async function seedSpec(store: RevisionStore, userId: string, parentExecutionId: string): Promise<ProductSpec | null> {
  const raw = await store.readArtifact(userId, parentExecutionId, PRODUCT_SPEC_ARTIFACT);
  if (!raw) return null;
  try { return validateProductSpec(JSON.parse(raw)); } catch { return null; }
}

async function v1Mode(input: PipelineInput, store: RevisionStore): Promise<V1Mode> {
  if (input.modifySeed) {
    const seed = input.modifySeed;
    return { kind: 'modify', request: seed.request, seed: { parentExecutionId: seed.parentExecutionId, projectId: seed.projectId, revisionId: seed.seedRevisionId, spec: await seedSpec(store, input.userId, seed.parentExecutionId), failure: null } };
  }
  if (input.fixSeed) {
    const seed = input.fixSeed;
    return { kind: 'fix', seed: { parentExecutionId: seed.parentExecutionId, projectId: seed.projectId, revisionId: seed.seedRevisionId, spec: await seedSpec(store, input.userId, seed.parentExecutionId), failure: seed.failure } };
  }
  return { kind: 'create' };
}

async function runNextjsV1(prepared: Prepared, input: PipelineInput, events: PipelineEvent[], stageUsage: StageUsage[], emit: (notice: ActivityNotice) => Promise<void>, markTerminal: () => void): Promise<DeliveredCodebase> {
  if (!input.agentModel || !input.revisions || !input.organizationId) {
    throw new BuildBlocked('The nextjs-v1 builder needs the production agent model, an organization and the durable revision store.', 'V1_RUNTIME_UNAVAILABLE');
  }
  events.push(event(prepared, 'AgentImplementationStarted', 'nextjs-v1'));
  const telemetry = input.v1Telemetry?.(prepared.executionId);
  try {
    const result = await runV1Pipeline({
      userId: prepared.userId,
      organizationId: input.organizationId,
      conversationId: prepared.conversationId,
      executionId: prepared.executionId,
      request: prepared.spec.originalRequest,
      decisions: prepared.decisions,
      mode: await v1Mode(input, input.revisions),
      model: input.agentModel,
      evaluator: input.evaluator ?? unavailableEvaluator,
      visualModelId: visualEvaluatorModel(),
      revisions: input.revisions,
      recordTask: telemetry?.recordTask,
      recordEvaluation: telemetry?.recordEvaluation,
      emit,
      onEvent: (type, detail) => { events.push(event(prepared, type, detail)); },
      onWorktree: input.onWorktree,
      onPreview: input.onPreview,
      signal: input.signal,
    });
    for (const task of result.tasks) recordAgentStage(stageUsage, v1Trace(prepared, task));
    return deliveredFromV1(prepared, result, events, stageUsage);
  } catch (error) {
    if (buildDeleted(input, prepared.conversationId)) throw new ConversationAccessError(404);
    if (error instanceof V1BuildError) {
      const blocked = new BuildBlocked(error.message, error.code);
      await rememberFailure(input, prepared, events, blocked, error.tasks.map(task => v1Trace(prepared, task)), null);
      markTerminal();
      throw blocked;
    }
    throw error;
  }
}

function deliveredFromV1(prepared: Prepared, result: V1PipelineResult, events: PipelineEvent[], stageUsage: StageUsage[]): DeliveredCodebase {
  const check = (id: string) => result.gate.checks.find(item => item.id === id)?.ok ?? false;
  const journeys = result.gate.checks.filter(item => item.id.startsWith('journey:')).every(item => item.ok);
  const overflow = result.evaluation.findings.some(item => item.category === 'horizontal-overflow' && item.severity !== 'MINOR');
  const visual = result.evaluation.evaluations.find(item => item.evaluator === 'visual');
  const traces = result.tasks.map(task => v1Trace(prepared, task));
  const repairs = result.heal.epochs.filter(epoch => epoch.repair).length;
  const shots = result.evaluation.snapshots.map(item => ({
    executionId: prepared.executionId,
    conversationId: prepared.conversationId,
    buildSpecId: prepared.spec.id,
    buildSpecVersion: prepared.spec.version,
    previewId: result.preview.previewId,
    viewport: item.viewport,
    route: item.route,
    width: item.layout.viewportWidth,
    height: item.viewport === 'mobile' ? 844 : 900,
    sha256: item.screenshotSha256,
    byteLength: item.screenshotBytes,
    overflow: item.layout.horizontalOverflowPx > 8,
  }));
  events.push(event(prepared, 'AgentImplementationCompleted', result.tasks.map(task => `${task.taskId}:${task.skills.map(skill => skill.id).join('+') || 'none'}`).join(' ')));
  recordStage(stageUsage, 'review', { validation: `ready-gate ${result.gate.ready ? 'passed' : 'failed'}; heal ${result.heal.stop}`, calls: result.heal.epochs.length });
  if (repairs) recordStage(stageUsage, 'repair', { validation: `${repairs} self-healing repair(s)`, calls: repairs });
  const advisories = result.gate.advisories.length ? ` Advisories: ${result.gate.advisories.slice(0, 3).join('; ')}.` : '';
  return {
    status: 'ready',
    note: `${result.spec.identity.name} is ready to review. The Next.js application was built from revision ${result.revisionId.slice(0, 12)}, passed its preview health check, rendered at desktop and mobile widths, and completed its core journeys.${advisories}`,
    decisions: prepared.decisions,
    files: Object.entries(result.files).map(([filePath, contents]) => ({ path: filePath, contents })),
    preview: {
      url: runtimePreviewUrl(result.preview.origin!, prepared.executionId, result.revisionId),
      reason: 'This preview is the running Next.js application built from the verified revision.',
      id: result.preview.previewId,
      executionId: prepared.executionId,
      buildSpecId: prepared.spec.id,
      buildSpecVersion: prepared.spec.version,
    },
    quality: {
      runtime: check('preview-healthy'),
      intent: journeys,
      coverage: journeys,
      visual: check('no-blocking-findings') && (visual?.status !== 'completed' || !visual.findings.some(item => item.severity === 'BLOCKING')),
      identity: check('preview-revision'),
      assumptions: true,
      product: journeys,
      code: result.tasks.every(task => task.status === 'completed'),
      responsive: check('desktop-render') && check('mobile-render') && !overflow,
    },
    diagnostics: {
      buildSpecId: prepared.spec.id,
      version: prepared.spec.version,
      originalRequest: prepared.spec.originalRequest,
      executionId: prepared.executionId,
      previewId: result.preview.previewId,
      codebaseId: prepared.executionId,
      events: events.map(item => item.type),
      stageUsage,
      plannerSummary: result.spec.summary,
      builderReceivedSpec: true,
      critiqueCount: result.heal.epochs.length,
      repairCount: repairs,
      renderCount: result.evaluation.snapshots.length,
      visualEvidence: `playwright:${prepared.executionId}`,
      screenshots: shots,
      agentTraces: traces,
    },
  };
}

function v1Trace(prepared: Prepared, task: V1TaskRecord): TaskAgentTrace {
  const total = task.usage.inputTokens + task.usage.outputTokens;
  return {
    taskId: task.taskId,
    specialist: task.kind,
    conversationId: prepared.conversationId,
    buildSpecId: prepared.spec.id,
    buildSpecVersion: prepared.spec.version,
    executionId: prepared.executionId,
    requiredSkills: task.skills.map(item => item.id),
    resolvedSkills: task.skills.map(item => item.id),
    skillBytes: Object.fromEntries(task.skills.map(item => [item.id, item.chars])),
    skillInjections: task.bundle.skills.map(item => ({ id: item.id, version: item.version, included: [], omitted: [], chars: item.chars })),
    resolvedTools: ['project_tree', 'search_files', 'read_files', 'write_files', 'apply_patch', 'run_command', 'complete_task', 'report_verification_issue'],
    model: task.bundle.model || V1_CODING_MODEL,
    runtime: 'pi',
    modelCalls: task.usage.modelCalls,
    inputTokens: task.usage.inputTokens,
    outputTokens: task.usage.outputTokens,
    durationMs: task.durationMs,
    toolCalls: task.usage.toolCalls,
    filesRead: [],
    filesChanged: task.changedPaths,
    verification: task.checks.length ? (task.checks.every(item => item.ok) ? 'PASS' : 'FAIL') : 'NOT_RUN',
    status: task.status === 'completed' ? 'completed' : 'failed',
    code: task.code,
    maxOutputTokens: task.limits.maxOutputTokens,
    contextSections: task.contextSections,
    requestedOutputTokens: task.limits.maxOutputTokens,
    providerMaxOutputTokens: null,
    internalMaxOutputTokens: task.limits.maxOutputTokens,
    effectiveOutputTokens: task.limits.maxOutputTokens,
    capSource: 'nextjs-v1-task',
    maxIterations: task.limits.maxTurns,
    iterationsUsed: task.usage.modelCalls,
    toolBudget: task.limits.toolBudget,
    toolCallsUsed: task.usage.toolCalls,
    taskTokenBudget: 0,
    totalTokens: total,
    remainingTokens: 0,
    timeoutMs: task.limits.timeoutMs,
    finishReasonsSeen: [],
    lengthTruncations: 0,
    completionToolCalls: task.status === 'completed' ? 1 : 0,
    completionRejections: 0,
    cachedTokens: task.usage.cachedTokens,
    compactionEvents: 0,
    retryCount: task.repairRounds,
    verificationRuns: [],
    completionRejectionReasons: [],
    staleInvalidations: 0,
    repeatedActionFingerprints: [],
    classifiedComplexity: task.kind === 'repair' ? 'repair' : 'large',
    resolvedMaxIterations: task.limits.maxTurns,
    resolvedToolBudget: task.limits.toolBudget,
    resolvedTimeoutMs: task.limits.timeoutMs,
    resolvedTokenBudget: 0,
    resolvedOutputTokenBudget: task.limits.maxOutputTokens,
    policySource: task.kind === 'repair' ? 'repair-task' : 'task-complexity',
    sourceRevisionId: task.revisionId,
  };
}

async function assess(prepared: Prepared, current: RenderedProduct, capture: (input: VersionedCaptureRequest) => Promise<RenderCapture> | RenderCapture, complete: PipelineInput['complete'], stageUsage: StageUsage[], previewId: string, binding: PreviewBinding, routes: string[], previousFindings: string[]): Promise<Assessment> {
  const css = current.files['apps/web/styles.css'] ?? '';
  const preview = current.preview.replaceAll('__ID__', previewId);
  const semantic = validateSemantics(prepared.spec, current.files);
  const structure = reviewStructure(prepared.spec, preview);
  const product = reviewProduct(prepared.spec, preview);
  const code = reviewCode(current.files);
  const runtime = validateRuntime(current.files, preview, prepared.spec);
  const design = reviewVisualQuality(prepared.spec, preview, css);
  let shots: RenderCapture | null = null;
  let visualFindings: string[] = [];
  let visualPass = !requiresPixels(prepared.spec);
  if (requiresPixels(prepared.spec) && runtime.pass) {
    const stamped = stampIdentity(preview, prepared.spec, prepared.executionId, prepared.conversationId);
    if (!attachPreviewDocument(previewId, prepared.userId, stamped) || !previewIsCurrent(previewId, prepared.userId, binding)) {
      shots = { status: 'rejected', reason: 'Preview is stale and was not captured.' };
    } else {
      const captured = await capture({ userId: prepared.userId, previewId, conversationId: prepared.conversationId, buildSpecId: prepared.spec.id, buildSpecVersion: prepared.spec.version, executionId: prepared.executionId, interviewId: prepared.spec.interviewId, routes });
      shots = captured.status === 'captured' && (!shotsBelongToExecution(prepared.executionId, captured.shots) || captured.executionId !== prepared.executionId)
        ? { status: 'rejected', reason: 'Screenshots from another execution cannot validate this build.' }
        : captured;
      if (shots.status === 'captured') {
        const capturedShots = shots;
        replaceExecutionShots(prepared.executionId, capturedShots.shots);
        const critique = await critiqueRenderedPixels({
          spec: prepared.spec,
          assumptions: prepared.spec.assumptions,
          direction: prepared.design,
          shots: shots.shots,
          missingRoutes: shots.missingRoutes,
          previousFindings,
          executionId: prepared.executionId,
          conversationId: prepared.conversationId,
          model: complete ? async (packet) => {
            const output = await callStage(complete, prepared, 'visual-critic', `You are the visual critic. Inspect only the attached screenshots. The accepted brand is ${JSON.stringify(prepared.spec.product.name)}. ACCEPT that brand when it appears in the header or hero. Do not reject for CSS, corner radius, type scale, or browser-default control chrome — those are checked separately. Do not restate previous findings unless they remain visible in the screenshots. Return JSON only: {"verdict":"REJECT"|"ACCEPT","findings":string[]}. REJECT only material problems visible in the screenshots. ACCEPT a complete page with a clear heading and designed controls.`, visualCriticPrompt({ spec: prepared.spec, assumptions: prepared.spec.assumptions, direction: prepared.design, previousFindings, shots: capturedShots.shots }), stageUsage, screenshotImages(packet));
            const parsed = parseVisualVerdict(output);
            if (!parsed) throw new Error('The visual critic did not return a verdict from the screenshots.');
            return parsed;
          } : undefined,
        });
        const scrubbed = scrubVisualFindings(critique.findings, { designPass: design.pass, productPass: product.pass });
        visualFindings = scrubbed;
        visualPass = scrubbed.length === 0;
      }
    }
  }
  const mobileOverflow = shots?.status === 'captured' && shots.shots.some(shot => shot.viewport === 'mobile' && shot.route === '/' && shot.overflow);
  const responsive = responsiveIssues(preview, css, mobileOverflow);
  const measured = measureImplementation(current.files);
  const anomaly = executionAnomaly(prepared.spec, { ...measured, visualReviews: shots?.status === 'captured' ? 1 : requiresPixels(prepared.spec) ? 0 : 1, modelCalls: stageUsage.length, critiques: 1 });
  const reasons = [
    ...semantic.reasons,
    ...structure.issues,
    ...product.issues,
    ...design.issues,
    ...visualFindings,
    ...code.issues,
    ...runtime.reasons,
    ...responsive,
    ...(anomaly ? [anomaly] : []),
  ];
  return {
    semanticPass: semantic.pass && structure.pass,
    intent: semantic.intentAlignment,
    coverage: semantic.requirementCoverage,
    productMismatch: semantic.productMismatch || structure.productMismatch || product.productMismatch,
    visualPass,
    designPass: design.pass,
    codePass: code.pass,
    runtimePass: runtime.pass,
    responsivePass: responsive.length === 0,
    reasons,
    shots,
    visualFindings,
    anomaly,
  };
}

function needsRepair(spec: BuildSpec, report: Assessment) {
  const nonVisualFail = !report.semanticPass || !report.designPass || !report.codePass || !report.runtimePass || !report.responsivePass || report.productMismatch || Boolean(report.anomaly);
  // Screenshot capture can fail independently of CSS/code quality. Keep repairing those.
  if (requiresPixels(spec) && (report.shots?.status === 'unavailable' || report.shots?.status === 'rejected')) return nonVisualFail;
  return nonVisualFail || !report.visualPass;
}

function requiresPixels(spec: BuildSpec) {
  return spec.buildDepth !== 'fast';
}

function visualDetail(spec: BuildSpec, shots: RenderCapture | null) {
  if (!requiresPixels(spec)) return 'not-required';
  if (shots?.status === 'captured') return shots.source;
  if (shots?.status === 'unavailable' || shots?.status === 'rejected') return shots.reason;
  return 'No screenshot was captured.';
}

function screenshotImages(packet: { desktopPng: Buffer; mobilePng: Buffer; routeShots: Array<{ route: string; viewport: 'desktop' | 'mobile'; png: Buffer }> }): StageImage[] {
  const images: StageImage[] = [
    { label: 'desktop', mediaType: 'image/png', base64: scalePng(packet.desktopPng, 640).toString('base64') },
    { label: 'mobile', mediaType: 'image/png', base64: scalePng(packet.mobilePng, 640).toString('base64') },
  ];
  for (const shot of packet.routeShots.filter(item => item.viewport === 'desktop').slice(0, 4)) {
    images.push({ label: `${shot.viewport} ${shot.route}`, mediaType: 'image/png', base64: scalePng(shot.png, 640).toString('base64') });
  }
  return images;
}

async function improveWithModel(prepared: Prepared, fallback: RenderedProduct, complete: (call: StageCall) => Promise<string | ModelResult>, events: PipelineEvent[], stageUsage: StageUsage[]) {
  const context = JSON.stringify({ buildSpec: prepared.spec, plan: prepared.plan, design: prepared.design, implementation: prepared.architecture });
  try {
    await callStage(complete, prepared, 'planner', 'You are the product planner. Return JSON only: {"summary": string}. Do not change the product category, brand, or authorized facts. Do not invent prices, regions, uptime, or hardware.', context, stageUsage);
    await callStage(complete, prepared, 'design', 'You are the design critic. Find every material reason this design direction should not ship. Return JSON only: {"verdict":"REJECT"|"ACCEPT","findings":string[]}.', context, stageUsage);
    await callStage(complete, prepared, 'architect', 'You are the implementation architect. Return JSON only: {"components": string[]}. Components must earn their files. Do not change the product category.', context, stageUsage);
    const built = await callStage(complete, prepared, 'builder', builderContract(), context, stageUsage);
    let accepted = acceptModelOutput(prepared, built);
    const critiques = await Promise.all([
      callStage(complete, prepared, 'product-critic', 'Find every material reason this product should NOT ship. Return JSON only: {"verdict":"REJECT"|"ACCEPT","findings":string[]}.', `${context}\n${built.slice(0, 8000)}`, stageUsage),
      callStage(complete, prepared, 'code-critic', 'Find every material code reason this should NOT ship, including stub components and unused files. Return JSON only: {"verdict":"REJECT"|"ACCEPT","findings":string[]}.', `${context}\n${built.slice(0, 8000)}`, stageUsage),
    ]);
    const criticReject = critiques.some(item => /"verdict"\s*:\s*"REJECT"/i.test(item));
    if (accepted && !criticReject) return accepted;
    events.push(event(prepared, 'RepairStarted', 'Model output failed the product, design, or depth check.'));
    const repaired = await callStage(complete, prepared, 'repair', `${builderContract()} The previous output was rejected. Rebuild the product in the build spec without invented business facts.`, context, stageUsage);
    accepted = acceptModelOutput(prepared, repaired);
    return accepted ?? fallback;
  } catch (error) {
    if (error instanceof ConversationAccessError || error instanceof BuildPaused || error instanceof BuildBlocked) throw error;
    const message = error instanceof Error ? error.message : '';
    if (/budget|quota|credit/i.test(message)) throw new BuildPaused('Build paused: the compute budget was reached before review could pass.');
    events.push(event(prepared, 'ModelStageFailed', message.slice(0, 180) || 'A model stage failed.'));
    return fallback;
  }
}

function acceptModelOutput(prepared: Prepared, output: string): RenderedProduct | null {
  const files = parseModelFiles(output);
  if (!files) return null;
  const preview = files['apps/web/index.html'] && /<html/i.test(files['apps/web/index.html']) ? files['apps/web/index.html'] : '';
  if (!preview) return null;
  const css = files['apps/web/styles.css'] ?? '';
  const semantic = validateSemantics(prepared.spec, files);
  const structure = reviewStructure(prepared.spec, preview);
  const product = reviewProduct(prepared.spec, preview);
  const design = reviewVisualQuality(prepared.spec, preview, css);
  const code = reviewCode(files);
  const measured = measureImplementation(files);
  if (!semantic.pass || !structure.pass || !product.pass || !design.pass || !code.pass || executionAnomaly(prepared.spec, { ...measured, visualReviews: 1, modelCalls: 1, critiques: 1 })) return null;
  return { files, preview, trace: prepared.architecture.trace, completedRequirements: prepared.spec.requirements.functional };
}

async function callStage(complete: (call: StageCall) => Promise<string | ModelResult>, prepared: Prepared, stage: string, system: string, user: string, stageUsage: StageUsage[], images?: StageImage[]) {
  const maxTokens = stageTokenBudget(prepared.spec.complexity, stage);
  const started = Date.now();
  const result = unwrap(await complete({ stage, system, user, maxTokens, images }));
  stageUsage.push({
    stage,
    calls: 1,
    maxTokens,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    cachedTokens: result.usage.cachedTokens,
    durationMs: Date.now() - started,
    filesRead: stage === 'builder' || stage === 'repair' ? 4 : 1,
    filesChanged: stage === 'builder' || stage === 'repair' ? 1 : 0,
    validation: 'model-returned',
  });
  return result.output;
}

function unwrap(result: string | ModelResult) {
  if (typeof result === 'string') return { output: result, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } };
  return {
    output: result.output,
    usage: {
      inputTokens: result.usage?.inputTokens ?? 0,
      outputTokens: result.usage?.outputTokens ?? 0,
      cachedTokens: result.usage?.cachedTokens ?? 0,
    },
  };
}

function builderContract() {
  return 'You implement the authoritative build spec. Output JSON only: {"files":[{"path":"apps/web/index.html","contents":"..."}]}. Do not change the product. A hosting spec must not become a CRM. Do not use Deplai as the customer brand unless the spec allows it. Do not invent prices, hardware, regions, uptime, SLAs, or provisioning. A UI-only spec must not claim a backend ran. Implement the design direction with a type scale, content width, and designed buttons, inputs, and selects. Write complete files rather than empty component stubs.';
}

function agentConstraints(spec: BuildSpec): string[] {
  return [`Product category: ${spec.product.category}`, `Product name: ${spec.product.name}`, ...spec.forbiddenAssumptions, ...spec.technicalContext.architectureNotes];
}

function recordAgentStage(stageUsage: StageUsage[], trace: TaskAgentTrace) {
  recordStage(stageUsage, 'agent', {
    calls: trace.modelCalls,
    maxTokens: trace.maxOutputTokens,
    inputTokens: trace.inputTokens,
    outputTokens: trace.outputTokens,
    durationMs: trace.durationMs,
    filesRead: trace.filesRead.length,
    filesChanged: trace.filesChanged.length,
    validation: `${trace.taskId} ${trace.verification} ${trace.resolvedSkills.join(',')}`,
  });
}

async function repairWithAgent(prepared: Prepared, workspace: AgentWorkspace, input: PipelineInput, current: RenderedProduct, evidence: string, attempt: number, events: PipelineEvent[], stageUsage: StageUsage[], emit: (notice: ActivityNotice) => Promise<void> = async () => undefined): Promise<RenderedProduct> {
  if (!input.agentModel) throw new BuildBlocked('Repair requires the production agent runtime.');
  let task;
  try {
    task = createRepairTask({ evidence, architecture: workspace.architecture, allowedPaths: repairPaths(evidence), attempt });
  } catch (error) {
    throw new BuildBlocked(error instanceof Error ? error.message : 'Repair could not resolve skills.');
  }
  const result = await executeBuildTask({
    task,
    model: input.agentModel,
    conversationId: prepared.conversationId,
    buildSpecId: prepared.spec.id,
    buildSpecVersion: prepared.spec.version,
    executionId: prepared.executionId,
    scope: workspace.scope,
    revision: workspace.revision,
    worktreeRoot: workspace.root,
    architectureSummary: '',
    constraints: agentConstraints(prepared.spec),
    repair: true,
    signal: input.signal,
    onActivity: (notice) => emit({ ...notice, checkpoint: 'repairing', activity: notice.activity === 'preparing' ? 'repairing' : notice.activity }),
  });
  const settled = await workspace.recordRevision?.(result.status === 'completed' ? 'repair' : 'failed', task.id);
  result.trace.sourceRevisionId = settled?.revisionId ?? null;
  workspace.traces.push(result.trace);
  recordAgentStage(stageUsage, result.trace);
  events.push(event(prepared, 'AgentRepairCompleted', `${result.trace.taskId}:${result.trace.resolvedSkills.join('+') || 'none'}`));
  if (result.status !== 'completed') throw new BuildBlocked(`Repair agent failed: ${result.code || result.status}`);
  const files = await readWorktreeFiles(workspace.root);
  const preview = files['apps/web/index.html'] ?? '';
  if (!/<html/i.test(preview)) throw new BuildBlocked('Repair did not leave a preview document.');
  return { ...current, files, preview };
}

function repairPaths(evidence: string): string[] {
  const text = evidence.toLowerCase();
  const paths = ['apps/web'];
  if (/\b(api|endpoint|handler)\b/.test(text)) paths.push('apps/api');
  if (/\b(schema|sql|postgres|mongodb)\b/.test(text)) paths.push('database');
  return paths;
}

function publishFiles(prepared: Prepared, rendered: RenderedProduct, previewHtml: string, counts: { critiqueCount: number; repairs: number; renderCount: number }, traces: TaskAgentTrace[] = []) {
  const state = {
    buildSpecId: prepared.spec.id,
    buildSpecVersion: prepared.spec.version,
    completedRequirements: rendered.completedRequirements,
    remainingRequirements: prepared.spec.requirements.functional.filter(item => !rendered.completedRequirements.includes(item)),
    createdFiles: Object.keys(rendered.files),
    modifiedFiles: [] as string[],
    validationFailures: [] as string[],
    visualIssues: [] as string[],
    executionIteration: counts.repairs + 1,
    critiqueCount: counts.critiqueCount,
    repairCount: counts.repairs,
    renderCount: counts.renderCount,
    conversationId: prepared.conversationId,
    executionId: prepared.executionId,
    agentTasks: traces.map(trace => ({
      taskId: trace.taskId,
      specialist: trace.specialist,
      skills: trace.resolvedSkills,
      tools: trace.resolvedTools,
      model: trace.model,
      runtime: trace.runtime,
      modelCalls: trace.modelCalls,
      inputTokens: trace.inputTokens,
      outputTokens: trace.outputTokens,
      durationMs: trace.durationMs,
      toolCalls: trace.toolCalls,
      filesRead: trace.filesRead,
      filesChanged: trace.filesChanged,
      verification: trace.verification,
    })),
  };
  return {
    ...rendered.files,
    '.deplai/build-spec.json': `${JSON.stringify(prepared.spec, null, 2)}\n`,
    '.deplai/assumptions.json': `${JSON.stringify(prepared.spec.assumptions, null, 2)}\n`,
    '.deplai/product-plan.json': `${JSON.stringify(prepared.plan, null, 2)}\n`,
    '.deplai/design-direction.json': `${JSON.stringify(prepared.design, null, 2)}\n`,
    '.deplai/implementation-plan.json': `${JSON.stringify(prepared.architecture, null, 2)}\n`,
    '.deplai/traceability.json': `${JSON.stringify(rendered.trace, null, 2)}\n`,
    '.deplai/execution-state.json': `${JSON.stringify(state, null, 2)}\n`,
    '.deplai/design_guidelines.json': `${JSON.stringify(prepared.guidelines, null, 2)}\n`,
    '.deplai/preview.html': previewHtml,
    '.deplai/screenshots.json': `${JSON.stringify({
      executionId: prepared.executionId,
      conversationId: prepared.conversationId,
      buildSpecId: prepared.spec.id,
      buildSpecVersion: prepared.spec.version,
      shots: executionShots(prepared.executionId).map(({ png: _png, ...shot }) => shot),
    }, null, 2)}\n`,
  };
}

function validateRuntime(files: Record<string, string>, preview: string, spec?: BuildSpec) {
  const reasons: string[] = [];
  if (!/<h1[\s>]/i.test(preview)) reasons.push('The preview has no page heading.');
  if (spec?.appSpec?.profile === 'application') {
    const corpus = `${preview}\n${Object.values(files).join('\n')}`;
    if (/DEPLAI_SEED_UNRESOLVED/.test(corpus)) reasons.push('Unresolved seed content cannot satisfy an application runtime.');
    const health = parseRuntimeHealth(files['.deplai/runtime-health.json']);
    reasons.push(...applicationRuntimeGaps({
      profile: 'application',
      health,
      migrationPassed: health?.migrationPassed,
      browserPassed: health?.browserPassed,
      desktopScreenshot: health?.desktopScreenshot,
      mobileScreenshot: health?.mobileScreenshot,
      staticHtml: health?.staticHtml,
      revisionMatches: health?.revisionMatches,
    }));
    if (spec.appSpec.backend === 'fastapi' && !/FastAPI\(/.test(files['apps/api/main.py'] ?? '')) reasons.push('FastAPI backend is not present.');
  }
  const html = files['apps/web/index.html'] || '';
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = match[1];
    if (!ref || ref.startsWith('#') || ref.startsWith('http') || ref.startsWith('mailto:')) continue;
    const path = `apps/web/${ref.replace(/^\.\//, '')}`;
    if (!files[path]) reasons.push(`Missing asset ${ref}`);
  }
  return { pass: reasons.length === 0, reasons };
}

function recordStage(stageUsage: StageUsage[], stage: string, extra: Partial<StageUsage>) {
  stageUsage.push({
    stage,
    calls: extra.calls ?? 0,
    maxTokens: extra.maxTokens ?? 0,
    inputTokens: extra.inputTokens ?? 0,
    outputTokens: extra.outputTokens ?? 0,
    cachedTokens: extra.cachedTokens ?? 0,
    durationMs: extra.durationMs ?? 0,
    filesRead: extra.filesRead ?? 0,
    filesChanged: extra.filesChanged ?? 0,
    validation: extra.validation ?? 'completed',
  });
}

function modelDepth(complexity: BuildComplexity) {
  return complexity === 'medium' || complexity === 'large' || complexity === 'application' || complexity === 'complex-application';
}

function event(prepared: Prepared, type: string, detail?: string): PipelineEvent {
  return { type, buildSpecId: prepared.spec.id, version: prepared.spec.version, executionId: prepared.executionId, detail };
}

export { listPreviewIds };
