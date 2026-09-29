import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assembleTaskContext, type ContextFile } from '../agent-os/context/assembler';
import { buildPromptBundle, promptBundleTelemetry } from '../agent-os/prompt-bundle';
import type { AgentModel } from '../agent-model';
import type { EvaluatorModel } from '../critics/evaluators';
import { renderFindings, type Finding } from '../critics/findings';
import type { ActivityNotice } from '../execution-progress';
import type { ActivityKind, TaskActivityStatus } from '../conversation-types';
import { readSourceTree } from '../project-revision';
import type { CapturedRevision, RevisionStore } from '../revision-store';
import { skillPromptReport } from '../skill-loader';
import { STACK_MANIFEST, commandArgv } from '../stack/manifest';
import { materializeStarter } from '../stack/starter';
import { DEFAULT_COMMAND_ALLOWLIST } from '../workspace-tools/command';
import { CodingWorkerManager, type CodingWorkerOutcome, type WorkerEvent } from '../worker/coding-worker';
import { evaluatePreview, MAX_JOURNEYS, type BrowserEvaluation } from './evaluate';
import { startV1Preview, stopV1Preview, stopV1PreviewsForExecution, type V1Preview, type V1PreviewPhase } from './preview';
import { compileProductSpec } from './product-compiler';
import { emptyToolStats, recordToolEvent, type ToolStats } from './benchmark';
import { appendModification, coreJourneys, type ProductSpec } from './product-spec';
import { renderPrismaSchema } from './prisma-schema';
import { evaluateReadyGate, type GateResult } from './ready-gate';
import { runSelfHealingLoop, type HealEpoch, type HealStop } from './self-heal';
import { compileFixedStackPlan, modifyTasks, PROTECTED_PATHS, repairTask, type V1Task } from './task-plan';

/**
 * nextjs-v1 build orchestration: product spec, fixed-stack generation DAG in sandboxed
 * coding workers (one durable revision per task), bounded self-healing against a preview
 * booted from the durable revision, then the Preview Ready gate.
 */

export const V1_CODING_MODEL = 'z-ai/glm-5.3-flash';
export const PRODUCT_SPEC_ARTIFACT = 'product-spec.json';
const CHECK_TIMEOUTS: Record<string, number> = { build: 600_000, typecheck: 300_000 };
const CONTEXT_CANDIDATES = ['prisma/schema.prisma', 'prisma/seed.ts', 'app/layout.tsx', 'app/page.tsx', 'auth.ts', 'lib/db.ts', 'lib/auth.ts', 'app/globals.css'];

export type V1Seed = { parentExecutionId: string; projectId: string; revisionId: string; spec: ProductSpec | null; failure: string | null };
export type V1Mode = { kind: 'create' } | { kind: 'modify'; request: string; seed: V1Seed } | { kind: 'fix'; seed: V1Seed };

export type WorkerRunner = Pick<CodingWorkerManager, 'runTask' | 'destroyExecution'>;
export type PreviewOps = { start: typeof startV1Preview; stop: (previewId: string) => Promise<void>; stopExecution: (executionId: string) => Promise<void> };

export type V1TaskRecord = {
  taskId: string;
  kind: V1Task['kind'];
  title: string;
  status: 'completed' | 'failed';
  code: string;
  summary: string;
  changedPaths: string[];
  checks: Array<{ id: string; ok: boolean; exitCode: number | null; durationMs: number }>;
  usage: { modelCalls: number; inputTokens: number; outputTokens: number; cachedTokens: number; toolCalls: number };
  repairRounds: number;
  durationMs: number;
  revisionId: string | null;
  containerName: string;
  crash: CodingWorkerOutcome['crash'];
  bundle: ReturnType<typeof promptBundleTelemetry>;
  skills: Array<{ id: string; version: number; chars: number }>;
  contextSections: Array<{ id: string; chars: number; included: boolean }>;
  limits: V1Task['limits'] & { maxRepairRounds: number; maxOutputTokens: number };
  tools: ToolStats;
};

export type V1EvaluationRecord = { epoch: number; revisionId: string; evaluation: BrowserEvaluation };

export type V1PipelineInput = {
  userId: string;
  organizationId: string;
  conversationId: string;
  executionId: string;
  request: string;
  decisions: Array<{ question: string; answer: string }>;
  mode: V1Mode;
  model: AgentModel;
  modelId?: string;
  evaluator: EvaluatorModel;
  visualModelId?: string;
  revisions: RevisionStore;
  workers?: WorkerRunner;
  previews?: PreviewOps;
  evaluate?: (preview: V1Preview, epoch: number, spec: ProductSpec) => Promise<BrowserEvaluation>;
  recordTask?: (record: V1TaskRecord) => Promise<void>;
  recordEvaluation?: (record: V1EvaluationRecord) => Promise<void>;
  emit?: (notice: ActivityNotice) => Promise<void>;
  onEvent?: (type: string, detail?: string) => void;
  onWorktree?: (root: string) => void | Promise<void>;
  onPreview?: (previewId: string) => void;
  signal?: AbortSignal;
};

export type V1PipelineResult = {
  spec: ProductSpec;
  compiler: { kind: 'model' | 'deterministic' | 'seed'; fallbackReason: string | null };
  projectId: string;
  revisionId: string;
  preview: V1Preview;
  gate: GateResult;
  heal: { stop: HealStop; epochs: HealEpoch[] };
  evaluation: BrowserEvaluation;
  tasks: V1TaskRecord[];
  files: Record<string, string>;
  binary: string[];
};

export class V1BuildError extends Error {
  constructor(message: string, readonly code: string, readonly tasks: V1TaskRecord[] = [], readonly gate: GateResult | null = null) {
    super(message);
    this.name = 'V1BuildError';
  }
}

const PHASE_LABEL: Record<V1PreviewPhase, string> = {
  prepare: 'Preparing preview environment',
  database: 'Starting PostgreSQL',
  'db-init': 'Applying database schema',
  seed: 'Seeding preview data',
  typecheck: 'Type-checking application',
  build: 'Building Next.js application',
  start: 'Starting Next.js',
  router: 'Starting preview router',
  health: 'Waiting for application health',
};

const TOOL_ACTIVITY: Record<string, ActivityKind> = {
  write_files: 'writing_file',
  apply_patch: 'editing_file',
  read_files: 'reading_file',
  project_tree: 'reading_file',
  search_files: 'searching_repository',
  run_command: 'running_command',
};

function specialistOf(task: V1Task): string {
  return { 'data-model': 'database-architect', application: 'fullstack-engineer', auth: 'auth-engineer', integration: 'integration-engineer', repair: 'debug-repair', modify: 'fullstack-engineer' }[task.kind];
}

function checkArgv(id: V1Task['checks'][number]) {
  return { id, argv: commandArgv(STACK_MANIFEST.commands[id]), timeoutMs: CHECK_TIMEOUTS[id] ?? 240_000 };
}

async function contextFiles(root: string, tree: string[], task: V1Task): Promise<ContextFile[]> {
  const wanted = [...new Set([...CONTEXT_CANDIDATES, ...task.expectedArtifacts])].filter(item => tree.includes(item)).slice(0, 8);
  const source = await readSourceTree(root);
  return wanted.map(item => ({ path: item, content: source.files[item] ?? '' })).filter(item => item.content);
}

export async function runV1Pipeline(input: V1PipelineInput): Promise<V1PipelineResult> {
  const modelId = input.modelId ?? V1_CODING_MODEL;
  const workers = input.workers ?? new CodingWorkerManager();
  const previews = input.previews ?? { start: startV1Preview, stop: stopV1Preview, stopExecution: stopV1PreviewsForExecution };
  const ids = { userId: input.userId, conversationId: input.conversationId, executionId: input.executionId };
  const emit = async (notice: ActivityNotice) => { try { await input.emit?.(notice); } catch { /* progress is best effort; durable state is written at the end */ } };
  const event = (type: string, detail?: string) => input.onEvent?.(type, detail);
  const aborted = () => Boolean(input.signal?.aborted);
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-v1-'));
  await input.onWorktree?.(root);
  const tasks: V1TaskRecord[] = [];
  const statuses = new Map<string, TaskActivityStatus>();
  let plan: V1Task[] = [];
  let head: CapturedRevision | null = null;
  let spec: ProductSpec | null = null;

  const snapshot = () => plan.map(task => ({ id: task.id, title: task.title, specialist: specialistOf(task), status: statuses.get(task.id) ?? 'queued' as TaskActivityStatus }));
  const capture = async (kind: 'task' | 'repair' | 'failed' | 'ready', taskId: string | null, title?: string) => {
    const captured = await input.revisions.capture(root, { ...ids, kind, taskId, title });
    head = captured;
    return captured;
  };

  const runTask = async (task: V1Task, extra: { findings?: string; failureEvidence?: string | null; browserRepair?: boolean; modifyRequest?: string } = {}): Promise<V1TaskRecord> => {
    if (!spec) throw new Error('Product spec missing');
    const started = Date.now();
    const specialist = specialistOf(task);
    statuses.set(task.id, 'running');
    const base = { taskId: task.id, taskTitle: task.title, specialist };
    await emit({ ...base, checkpoint: task.kind === 'repair' ? 'repairing' : 'implementing', activity: 'preparing', taskStatus: 'running', tasks: snapshot() });
    const tree = Object.keys((await readSourceTree(root)).files).sort();
    const context = assembleTaskContext({
      task,
      spec,
      referenceSchema: task.kind === 'data-model' || task.kind === 'modify' ? renderPrismaSchema(spec) : null,
      tree,
      files: await contextFiles(root, tree, task),
      failureEvidence: extra.failureEvidence ?? null,
      findings: extra.findings ?? null,
      priorSummaries: tasks.filter(item => item.status === 'completed').map(item => ({ taskId: item.taskId, summary: item.summary })),
      modifyRequest: extra.modifyRequest ?? null,
    });
    const skills = await skillPromptReport(task.skills, 14_000, { objective: task.objective });
    const bundle = buildPromptBundle({ taskId: task.id, taskKind: task.kind, browserRepair: extra.browserRepair, skills, context, model: modelId });
    const limits = { ...task.limits, maxRepairRounds: 3, maxOutputTokens: 16_384 };
    let last = { key: '', at: 0 };
    const tools = emptyToolStats();
    const notice = (activity: ActivityKind, target: string | null, checkpoint: ActivityNotice['checkpoint'], taskStatus: TaskActivityStatus = 'running') => {
      const key = `${checkpoint}|${activity}|${target}`;
      const now = Date.now();
      if (key === last.key && now - last.at < 5_000) return;
      last = { key, at: now };
      statuses.set(task.id, taskStatus);
      void emit({ ...base, checkpoint, activity, target, taskStatus });
    };
    const onEvent = (item: WorkerEvent) => {
      const checkpoint = task.kind === 'repair' ? 'repairing' as const : 'implementing' as const;
      if (item.t === 'lifecycle') {
        event(`Worker${item.stage === 'container_started' ? 'Started' : item.stage === 'container_exited' ? 'Exited' : 'Killed'}`, `${task.id} ${item.detail}`);
        return;
      }
      if (item.kind === 'tool') {
        recordToolEvent(tools, item, Date.now() - started);
        notice(TOOL_ACTIVITY[item.tool] ?? 'running_command', item.changedPaths[0] ?? null, checkpoint);
      }
      else if (item.kind === 'model') notice('model_responded', null, checkpoint);
      else if (item.kind === 'check') notice(item.result.ok ? 'verification_passed' : 'verification_failed', item.result.id, 'verifying', item.result.ok ? 'verifying' : 'repairing');
      else if (item.kind === 'phase' && /verif|check/i.test(item.phase)) notice('verification_running', null, 'verifying', 'verifying');
      else if (item.kind === 'phase' && /repair/i.test(item.phase)) notice('repairing', null, 'repairing', 'repairing');
    };
    const outcome = await workers.runTask({
      executionId: input.executionId,
      taskId: task.id,
      workspace: root,
      job: {
        taskKind: task.kind,
        model: modelId,
        system: bundle.system,
        user: bundle.user,
        writePaths: task.writePaths,
        protectedPaths: PROTECTED_PATHS,
        commandAllowlist: DEFAULT_COMMAND_ALLOWLIST.map(item => [...item]),
        checks: task.checks.map(checkArgv),
        limits,
      },
      scope: { user: input.userId, org: input.organizationId, project: head?.projectId ?? null },
      model: input.model,
      signal: input.signal,
      onEvent,
    });
    const result = outcome.result;
    const completed = result?.status === 'completed';
    let revisionId: string | null = null;
    try {
      revisionId = (await capture(completed ? (task.kind === 'repair' ? 'repair' : 'task') : 'failed', task.id, task.title)).revisionId;
    } catch (error) {
      event('RevisionCaptureFailed', `${task.id} ${error instanceof Error ? error.message.slice(0, 200) : ''}`);
    }
    const record: V1TaskRecord = {
      taskId: task.id,
      kind: task.kind,
      title: task.title,
      status: completed ? 'completed' : 'failed',
      code: result?.code ?? outcome.crash?.code ?? 'WORKER_NO_RESULT',
      summary: (result?.summary ?? outcome.crash?.message ?? '').slice(0, 1_200),
      changedPaths: result?.changedPaths ?? [],
      checks: (result?.checks ?? []).map(item => ({ id: item.id, ok: item.ok, exitCode: item.exitCode, durationMs: item.durationMs })),
      usage: result?.usage ?? { modelCalls: outcome.modelCalls, inputTokens: 0, outputTokens: 0, cachedTokens: 0, toolCalls: 0 },
      repairRounds: result?.repairRounds ?? 0,
      durationMs: Date.now() - started,
      revisionId,
      containerName: outcome.containerName,
      crash: outcome.crash,
      bundle: promptBundleTelemetry(bundle),
      skills: skills.injections.map(item => ({ id: item.id, version: item.version, chars: item.chars })),
      contextSections: context.sections.map(item => ({ id: item.id, chars: item.chars, included: !item.dropped })),
      limits,
      tools,
    };
    tasks.push(record);
    statuses.set(task.id, completed ? 'completed' : 'failed');
    await emit({ ...base, checkpoint: completed ? 'verifying' : 'blocked', activity: completed ? 'verification_passed' : 'verification_failed', taskStatus: completed ? 'completed' : 'failed', tasks: snapshot() });
    event(completed ? 'AgentTaskCompleted' : 'AgentTaskFailed', `${task.id}:${record.code}:${record.skills.map(item => item.id).join('+')}`);
    await input.recordTask?.(record).catch(() => event('TelemetryWriteFailed', task.id));
    return record;
  };

  try {
    await emit({ checkpoint: 'planning', activity: 'requesting_model', taskTitle: 'Writing product spec' });
    let compiler: V1PipelineResult['compiler'];
    if (input.mode.kind === 'create' || !input.mode.seed.spec) {
      const compiled = await compileProductSpec({
        request: input.request,
        decisions: input.decisions,
        analyst: async ({ system, user }) => (await input.model.complete({
          model: modelId,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          maxTokens: 8_192,
          timeoutMs: 180_000,
          signal: input.signal ?? new AbortController().signal,
          maxAttempts: 2,
        })).text,
      });
      spec = compiled.spec;
      compiler = { kind: compiled.compiler, fallbackReason: compiled.fallbackReason };
    } else {
      spec = input.mode.seed.spec;
      compiler = { kind: 'seed', fallbackReason: null };
    }
    if (input.mode.kind === 'modify') spec = appendModification(spec, input.mode.request, input.executionId);
    event('ProductSpecCompiled', `${compiler.kind} ${spec.identity.name}: ${spec.entities.length} entities, ${spec.pages.length} pages, ${spec.journeys.length} journeys${compiler.fallbackReason ? ` (fallback: ${compiler.fallbackReason.slice(0, 120)})` : ''}`);
    if (aborted()) throw new V1BuildError('The build was cancelled.', 'BUILD_CANCELLED');

    await emit({ checkpoint: 'architecting', activity: 'preparing', taskTitle: input.mode.kind === 'create' ? 'Preparing starter application' : 'Restoring application source' });
    if (input.mode.kind === 'create') {
      await materializeStarter(root);
      await capture('task', 'starter', 'Starter application');
    } else {
      const seed = input.mode.seed;
      await input.revisions.recordLineage(input.executionId, { parentExecutionId: seed.parentExecutionId, seedRevisionId: seed.revisionId });
      await input.revisions.materialize(input.userId, seed.projectId, seed.revisionId, root);
      await capture('task', 'seed', 'Restored source');
    }
    await input.revisions.attachArtifacts(ids, { [PRODUCT_SPEC_ARTIFACT]: `${JSON.stringify(spec, null, 2)}\n` }, head!.revisionId);

    plan = input.mode.kind === 'create'
      ? compileFixedStackPlan(spec)
      : input.mode.kind === 'modify'
        ? modifyTasks(spec, input.mode.request)
        : compileFixedStackPlan(spec).filter(task => task.kind === 'integration').map(task => ({ ...task, objective: `Finish the previously failed build: ${task.objective}` }));
    await emit({ checkpoint: 'task_graph', activity: 'preparing', tasks: snapshot() });
    event('TaskGraphCompiled', plan.map(task => task.id).join(' > '));

    for (const task of plan) {
      if (aborted()) throw new V1BuildError('The build was cancelled.', 'BUILD_CANCELLED', tasks);
      const record = await runTask(task, {
        modifyRequest: input.mode.kind === 'modify' ? input.mode.request : undefined,
        failureEvidence: input.mode.kind === 'fix' ? input.mode.seed.failure : null,
      });
      if (record.status !== 'completed') {
        const failedCheck = record.checks.find(item => !item.ok);
        throw new V1BuildError(`${task.title} failed (${record.code})${failedCheck ? ` — ${failedCheck.id} did not pass` : ''}: ${record.summary.slice(0, 300)}`, record.code, tasks);
      }
    }

    const projectId = (head as CapturedRevision | null)?.projectId;
    if (!projectId) throw new V1BuildError('No durable revision was captured for this build.', 'REVISION_CAPTURE_FAILED', tasks);
    const specNow = spec;
    const evaluations = new Map<string, BrowserEvaluation>();
    const heal = await runSelfHealingLoop((head as unknown as CapturedRevision).revisionId, {
      signal: input.signal,
      boot: async (revisionId) => {
        await emit({ checkpoint: 'preview_starting', activity: 'starting_preview', taskId: 'task-preview-runtime', taskTitle: PHASE_LABEL.prepare, specialist: 'runtime-engineer', taskStatus: 'running' });
        const source = await mkdtemp(path.join(tmpdir(), 'deplai-v1-src-'));
        try {
          await input.revisions.materialize(input.userId, projectId, revisionId, source);
          const preview = await previews.start({
            ...ids,
            revisionId,
            source,
            signal: input.signal,
            onPhase: (phase, state) => {
              if (state === 'started') void emit({ checkpoint: 'preview_starting', activity: phase === 'health' ? 'waiting_for_preview' : 'starting_preview', taskId: 'task-preview-runtime', taskTitle: PHASE_LABEL[phase], specialist: 'runtime-engineer', taskStatus: 'running' });
            },
          });
          event(preview.status === 'healthy' ? 'PreviewHealthy' : 'PreviewFailed', preview.status === 'healthy' ? revisionId.slice(0, 12) : `${preview.failure?.code} ${preview.failure?.phase}`);
          if (preview.status === 'healthy') input.onPreview?.(preview.previewId);
          return preview;
        } finally {
          await rm(source, { recursive: true, force: true }).catch(() => undefined);
        }
      },
      evaluate: async (preview, epoch) => {
        await emit({ checkpoint: 'rendering', activity: 'capturing_screenshot', taskId: 'task-browser', taskTitle: 'Running browser checks', specialist: 'browser-qa', taskStatus: 'running' });
        const evaluation = input.evaluate ? await input.evaluate(preview, epoch, specNow) : await evaluatePreview({
          spec: specNow,
          preview,
          epoch,
          journeyModel: input.model,
          journeyModelId: modelId,
          evaluator: input.evaluator,
          visualModelId: input.visualModelId,
          signal: input.signal,
          storeScreenshot: async (name, png) => {
            await input.revisions.attachArtifacts(ids, { [`${name}.b64`]: png.toString('base64') }, preview.revisionId);
            return `${name}.b64`;
          },
        });
        evaluations.set(preview.revisionId, evaluation);
        await emit({ checkpoint: 'visual_review', activity: 'reviewing', taskId: 'task-browser', taskTitle: 'Reviewing preview', specialist: 'browser-qa', taskStatus: 'running', findingCount: evaluation.findings.length });
        event('BrowserEvaluationCompleted', `epoch ${epoch}: ${evaluation.findings.length} findings${evaluation.incomplete ? ` (incomplete: ${evaluation.incomplete.slice(0, 120)})` : ''}`);
        await input.recordEvaluation?.({ epoch, revisionId: preview.revisionId, evaluation }).catch(() => event('TelemetryWriteFailed', `evaluation ${epoch}`));
        return evaluation;
      },
      repair: async (epoch, findings: Finding[], preview) => {
        await emit({ checkpoint: 'repairing', activity: 'repairing', findingCount: findings.length });
        const touchesData = findings.some(item => /database|prisma|seed|schema/i.test(`${item.category} ${item.evidence}`));
        const task = repairTask(epoch, specNow, touchesData);
        plan = [...plan, task];
        const before = (head as CapturedRevision | null)?.revisionId ?? '';
        const record = await runTask(task, { findings: renderFindings(findings), failureEvidence: preview.failure?.logTail ?? null, browserRepair: preview.status === 'healthy' });
        return { changed: Boolean(record.revisionId && record.revisionId !== before), revisionId: record.revisionId ?? before, code: record.code, summary: record.summary };
      },
      release: async (preview) => { await previews.stop(preview.previewId); },
      onEpoch: (epoch) => { event('HealEpochCompleted', `epoch ${epoch.epoch}: ${epoch.findings.length} findings, ${epoch.actionable} actionable, preview ${epoch.previewStatus}${epoch.repair ? `, repair ${epoch.repair.code}` : ''}`); },
    });
    event('SelfHealingStopped', `${heal.stop} after ${heal.epochs.length} epoch(s)`);
    if (heal.stop === 'cancelled') throw new V1BuildError('The build was cancelled.', 'BUILD_CANCELLED', tasks);
    const preview = heal.preview;
    if (!preview) throw new V1BuildError('No preview was started.', 'PREVIEW_NOT_STARTED', tasks);
    if (heal.stop === 'infrastructure') {
      throw new V1BuildError(`The preview could not start for an infrastructure reason: ${preview.failure?.message ?? 'unknown'}`, preview.failure?.code ?? 'PREVIEW_INFRASTRUCTURE', tasks);
    }
    const evaluation = evaluations.get(preview.revisionId) ?? null;
    await emit({ checkpoint: 'final_verification', activity: 'verification_running', taskTitle: 'Preview Ready gate' });
    const gate = evaluateReadyGate({
      revisionId: heal.revisionId,
      durable: true,
      preview,
      homeRendered: evaluation?.homeRendered ?? { desktop: false, mobile: false },
      coreJourneyIds: coreJourneys(specNow).slice(0, MAX_JOURNEYS).map(item => item.id),
      journeys: evaluation?.journeys ?? [],
      findings: heal.findings,
      evaluations: evaluation?.evaluations ?? [],
      evaluationIncomplete: preview.status !== 'healthy' ? `Preview ${preview.status}: ${preview.failure?.message ?? ''}` : evaluation?.incomplete ?? (evaluation ? null : 'The preview was not evaluated.'),
    });
    await input.revisions.attachArtifacts(ids, { 'ready-gate.json': `${JSON.stringify({ revisionId: heal.revisionId, stop: heal.stop, gate }, null, 2)}\n` }, heal.revisionId).catch(() => event('RevisionCaptureFailed', 'ready gate evidence'));
    if (!gate.ready) throw new V1BuildError(`Preview is not ready: ${gate.blocking.slice(0, 4).join('; ')}`, 'PREVIEW_NOT_READY', tasks, gate);
    const ready = await capture('ready', null, 'Ready');
    if (ready.revisionId !== heal.revisionId) throw new V1BuildError('The verified preview revision does not match the delivered source.', 'REVISION_MISMATCH', tasks, gate);
    const source = await readSourceTree(root, { includeBinary: true });
    event('ReadyForReview', ready.revisionId.slice(0, 12));
    return {
      spec: specNow,
      compiler,
      projectId,
      revisionId: ready.revisionId,
      preview,
      gate,
      heal: { stop: heal.stop, epochs: heal.epochs },
      evaluation: evaluation!,
      tasks,
      files: source.files,
      binary: Object.keys(source.blobs),
    };
  } catch (error) {
    await previews.stopExecution(input.executionId).catch(() => undefined);
    if (head && !(error instanceof V1BuildError && error.code === 'BUILD_CANCELLED')) await capture('failed', tasks.at(-1)?.taskId ?? null, 'Failed').catch(() => undefined);
    throw error;
  } finally {
    await workers.destroyExecution(input.executionId).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}
