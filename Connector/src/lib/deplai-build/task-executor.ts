import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SkillRegistryError, assertKnownSkills, skillPromptReport, type ProjectIntelligence, type SkillInjectionReport, type SkillPromptReport, type SkillSelectionQuery } from './agent-context';
import type { AgentManifest, AgentToolName } from './agent-contract';
import type { AgentModel } from './agent-model';
import { assertProductionRuntime, createProductionAgentRuntime } from './agent-runtime';
import { isSecretPath } from './agent-tools';
import { compileAppSpec, type AppSpec } from './app-spec';
import { designArchitecture, type ArchitectureArtifact } from './architect';
import { HARNESS_MODEL } from './build-harness';
import { commitWorktree } from './project-revision';
import { compileImplementationPlan, contractFiles, specialistBriefing, taskRecoveryDecision, type ImplementationPlan } from './task-compiler';
import type { BuildScope } from './contracts';
import { draftProduct } from './product-analyst';
import { resolveRepairSkills } from './skill-resolution';
import { buildTaskGraph, type BuildTask, type SpecialistRole } from './task-graph';
import type { AgentHandoff } from './agent-context';
import { resolveOutputBudget } from '../ai-platform/output-budget';
import type { AgentBudgetTrace } from './agent-contract';
import { boundedVerificationSummary, type VerificationTrace } from './verification-state';
import { noticeFromRuntime, type ActivityNotice, type RuntimeActivityEvent } from './execution-progress';

/**
 * Specialist classification for the production build path:
 * A/B. Keep deterministic: product drafting, architecture selection, design
 * direction, task-graph dependencies, schema/API contract planning, security
 * classification, release verification, quality gates, preview identity, and
 * path/tool permissions.
 * C. Model-worthy implementation and repair run through executeBuildTask.
 * D. renderProduct remains the preview baseline and the fixture path used when
 * no production agent model is attached. presentBuild stays a synchronous plan.
 *
 * LangGraph is not used. The task graph, the agent tool loop, compact/handoff
 * state, and the durable build execution already sequence this work. A
 * checkpointed graph migration is a follow-up only if a single specialist
 * session needs to resume mid-tool-loop across process restarts.
 */

const IMPLEMENTATION = new Set<SpecialistRole>([
  'frontend-engineer', 'backend-engineer', 'database-architect', 'queue-worker-engineer',
  'storage-engineer', 'auth-rbac-engineer', 'runtime-engineer', 'test-engineer', 'browser-qa', 'visual-qa', 'debug-repair',
]);

export type TaskAgentTrace = {
  taskId: string;
  specialist: string;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  executionId: string;
  requiredSkills: string[];
  resolvedSkills: string[];
  skillBytes: Record<string, number>;
  skillInjections: SkillInjectionReport[];
  resolvedTools: string[];
  model: string;
  runtime: 'pi-agent';
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  toolCalls: number;
  filesRead: string[];
  filesChanged: string[];
  verification: 'PASS' | 'FAIL' | 'NOT_RUN';
  status: 'completed' | 'failed' | 'blocked';
  code?: string;
  maxOutputTokens: number;
  contextSections: Array<{ id: string; chars: number; included: boolean }>;
  requestedOutputTokens: number;
  providerMaxOutputTokens: number | null;
  internalMaxOutputTokens: number;
  effectiveOutputTokens: number;
  capSource: string;
  maxIterations: number;
  iterationsUsed: number;
  toolBudget: number;
  toolCallsUsed: number;
  taskTokenBudget: number;
  totalTokens: number;
  remainingTokens: number;
  timeoutMs: number;
  finishReasonsSeen: string[];
  lengthTruncations: number;
  completionToolCalls: number;
  completionRejections: number;
  cachedTokens: number;
  compactionEvents: number;
  retryCount: number;
  verificationRuns: VerificationTrace[];
  completionRejectionReasons: string[];
  staleInvalidations: number;
  repeatedActionFingerprints: string[];
};

export class AgentTaskFailure extends Error {
  readonly code: string;
  readonly traces: TaskAgentTrace[];
  constructor(message: string, code: string, traces: TaskAgentTrace[] = []) {
    super(message);
    this.name = 'AgentTaskFailure';
    this.code = code;
    this.traces = traces;
  }
}

export type ExecuteBuildTaskInput = {
  task: BuildTask;
  model: AgentModel;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  executionId: string;
  scope: BuildScope;
  revision: string;
  worktreeRoot: string;
  modelName?: string;
  architectureSummary?: string;
  constraints?: string[];
  handoff?: AgentHandoff | null;
  briefing?: string;
  repair?: boolean;
  compactionBytes?: number;
  onActivity?: (notice: ActivityNotice) => void | Promise<void>;
  signal?: AbortSignal;
};

export const TASK_TOKEN_BUDGET = 200_000;

const ANALYSIS_SPECIALISTS = new Set([
  'product-analyst', 'system-architect', 'architecture-critic', 'ux-director', 'independent-verifier',
  'visual-qa', 'security-engineer', 'repository-analyst', 'api-architect', 'analytics-kpi-engineer',
]);
const LARGE_SPECIALISTS = new Set(['frontend-engineer', 'backend-engineer', 'database-architect', 'queue-worker-engineer']);
const MEDIUM_SPECIALISTS = new Set([
  'auth-rbac-engineer', 'storage-engineer', 'runtime-engineer', 'test-engineer', 'browser-qa',
  'realtime-engineer', 'search-engineer', 'ai-systems-engineer', 'integration-engineer',
]);

export type TaskComplexityClass = 'analysis' | 'small' | 'medium' | 'large' | 'repair';

/** One model turn is one iteration. Tool calls inside the turn count only against the tool budget. */
const ITERATION_LIMITS: Record<TaskComplexityClass, number> = { analysis: 8, small: 8, medium: 12, large: 16, repair: 12 };
const TIMEOUT_LIMITS_MS: Record<TaskComplexityClass, number> = { analysis: 120_000, small: 180_000, medium: 300_000, large: 600_000, repair: 300_000 };
const TOOL_LIMITS: Record<TaskComplexityClass, number> = { analysis: 20, small: 20, medium: 40, large: 60, repair: 40 };

export function classifyTaskComplexity(task: { specialist: string; objective: string; expected_artifacts?: string[] }, repair = false): TaskComplexityClass {
  if (repair || task.specialist === 'debug-repair') return 'repair';
  if (ANALYSIS_SPECIALISTS.has(task.specialist)) return 'analysis';
  if (LARGE_SPECIALISTS.has(task.specialist) || (task.expected_artifacts?.length ?? 0) >= 3 || /implement|interface|endpoint|schema/.test(task.objective.toLowerCase())) return 'large';
  if (MEDIUM_SPECIALISTS.has(task.specialist)) return 'medium';
  return 'small';
}

export function taskRuntimeLimits(task: { specialist: string; objective: string; expected_artifacts?: string[] }, repair = false) {
  const complexity = classifyTaskComplexity(task, repair);
  return {
    complexity,
    maxIterations: ITERATION_LIMITS[complexity],
    timeoutMs: TIMEOUT_LIMITS_MS[complexity],
    toolBudget: TOOL_LIMITS[complexity],
    tokenBudget: TASK_TOKEN_BUDGET,
    outputTokens: taskOutputTokenBudget(task, repair),
  };
}

export function taskOutputTokenBudget(task: { specialist: string; objective: string; expected_artifacts?: string[] }, repair = false): number {
  if (repair || task.specialist === 'debug-repair') return 16_384;
  if (['product-analyst', 'system-architect', 'architecture-critic', 'ux-director', 'independent-verifier', 'visual-qa', 'security-engineer', 'repository-analyst'].includes(task.specialist)) return 2_048;
  if (['frontend-engineer', 'backend-engineer', 'database-architect', 'queue-worker-engineer'].includes(task.specialist) || (task.expected_artifacts?.length ?? 0) >= 3 || /implement|interface|endpoint|schema/.test(task.objective.toLowerCase())) return 16_384;
  return 8_192;
}

export function formatTaskTrace(trace: TaskAgentTrace): string {
  const skills = trace.skillInjections.length
    ? trace.skillInjections.map(item => `  ${item.id}@${item.version} ✓`).join('\n')
    : trace.resolvedSkills.map(id => `  ${id} ✓`).join('\n') || '  none';
  const bytes = Object.entries(trace.skillBytes).map(([id, size]) => `  ${id}: ${size}`).join('\n') || '  none';
  const injections = trace.skillInjections.length
    ? trace.skillInjections.map(item => [
      `  ${item.id}@${item.version} (${item.chars} chars)`,
      '  included:',
      ...item.included.map(slug => `    ${slug}`),
      '  omitted:',
      ...(item.omitted.length ? item.omitted.map(slug => `    ${slug}`) : ['    none']),
    ].join('\n')).join('\n')
    : '  none';
  const files = trace.filesChanged.map(file => `  ${file}`).join('\n') || '  none';
  return [
    '[deplai-build:task]',
    '',
    `task_id: ${trace.taskId}`,
    `specialist: ${trace.specialist}`,
    `conversation_id: ${trace.conversationId}`,
    `build_spec: ${trace.buildSpecId}@${trace.buildSpecVersion}`,
    `execution_id: ${trace.executionId}`,
    '',
    'required_skills:',
    ...trace.requiredSkills.map(id => `  ${id}`),
    'resolved_skills:',
    skills,
    '',
    'skill_bytes:',
    bytes,
    '',
    'skill_context:',
    injections,
    '',
    `runtime: ${trace.runtime}`,
    `model: ${trace.model}`,
    `max_output_tokens: ${trace.maxOutputTokens}`,
    `requested_output_tokens: ${trace.requestedOutputTokens}`,
    `provider_max_output_tokens: ${trace.providerMaxOutputTokens ?? 'unknown'}`,
    `internal_max_output_tokens: ${trace.internalMaxOutputTokens}`,
    `effective_output_tokens: ${trace.effectiveOutputTokens}`,
    `cap_source: ${trace.capSource}`,
    `max_iterations: ${trace.maxIterations}`,
    `iterations_used: ${trace.iterationsUsed}`,
    `tool_budget: ${trace.toolBudget}`,
    `tool_calls_used: ${trace.toolCallsUsed}`,
    `task_token_budget: ${trace.taskTokenBudget}`,
    `model_calls: ${trace.modelCalls}`,
    `tool_calls: ${trace.toolCalls}`,
    `input_tokens: ${trace.inputTokens}`,
    `output_tokens: ${trace.outputTokens}`,
    `cached_tokens: ${trace.cachedTokens}`,
    `compaction_events: ${trace.compactionEvents}`,
    `retry_count: ${trace.retryCount}`,
    `total_tokens: ${trace.totalTokens}`,
    `remaining_tokens: ${trace.remainingTokens}`,
    `timeout_ms: ${trace.timeoutMs}`,
    `duration_ms: ${trace.durationMs}`,
    `finish_reasons: ${trace.finishReasonsSeen.join(' -> ') || 'none'}`,
    `length_truncations: ${trace.lengthTruncations}`,
    `completion_tool_calls: ${trace.completionToolCalls}`,
    `completion_rejections: ${trace.completionRejections}`,
    `completion_rejection_reasons: ${trace.completionRejectionReasons.join(', ') || 'none'}`,
    `stale_invalidations: ${trace.staleInvalidations}`,
    `repeated_action_fingerprints: ${(trace.repeatedActionFingerprints ?? []).join(', ') || 'none'}`,
    '',
    'files_changed:',
    files,
    '',
    'verification_runs:',
    ...(trace.verificationRuns.length ? trace.verificationRuns.map(record => `  ${record.id} ${record.command.join(' ')} ${record.state} exit ${record.exitCode ?? 'none'} rerun ${record.rerunCount} revision ${record.revision ?? 'none'} duration ${record.durationMs ?? 0}ms ${boundedVerificationSummary(record.summary || record.skipReason)}`) : ['  none']),
    '',
    `verification: ${trace.verification}`,
    `status: ${trace.status}`,
  ].join('\n');
}

export async function executeBuildTask(input: ExecuteBuildTaskInput): Promise<{ status: 'completed' | 'failed' | 'blocked'; code?: string; text: string; trace: TaskAgentTrace; handoff: AgentHandoff | null; manifestSkills: string[] }> {
  if (input.signal?.aborted) throw new AgentTaskFailure('Agent cancelled', 'AGENT_CANCELLED');
  const started = Date.now();
  const task = input.task;
  const limits = taskRuntimeLimits(task, Boolean(input.repair));
  const outputBudget = resolveOutputBudget({
    taskRequested: limits.outputTokens,
    providerMax: null,
    unknownProviderPolicy: 'defer',
  });
  const base = {
    taskId: task.id,
    specialist: task.specialist,
    conversationId: input.conversationId,
    buildSpecId: input.buildSpecId,
    buildSpecVersion: input.buildSpecVersion,
    executionId: input.executionId,
    requiredSkills: [...(task.required_skills ?? [])],
    model: input.modelName || HARNESS_MODEL,
    runtime: 'pi-agent' as const,
    maxOutputTokens: limits.outputTokens,
    requestedOutputTokens: outputBudget.requestedOutputTokens,
    providerMaxOutputTokens: outputBudget.providerMaxOutputTokens,
    internalMaxOutputTokens: outputBudget.internalMaxOutputTokens,
    effectiveOutputTokens: outputBudget.effectiveOutputTokens,
    capSource: outputBudget.capSource,
    maxIterations: limits.maxIterations,
    iterationsUsed: 0,
    toolBudget: limits.toolBudget,
    toolCallsUsed: 0,
    taskTokenBudget: limits.tokenBudget,
    totalTokens: 0,
    remainingTokens: limits.tokenBudget,
    timeoutMs: limits.timeoutMs,
    finishReasonsSeen: [] as string[],
    lengthTruncations: 0,
    completionToolCalls: 0,
    completionRejections: 0,
    verificationRuns: [] as VerificationTrace[],
    completionRejectionReasons: [] as string[],
    staleInvalidations: 0,
    repeatedActionFingerprints: [] as string[],
  };
  let skills: string[] = [];
  try {
    if (!task?.id || !task.specialist || !task.objective) throw new AgentTaskFailure(`Task ${task?.id || 'unknown'} is incomplete`, 'INVALID_TASK');
    skills = assertKnownSkills(task.required_skills ?? []);
    if (input.repair && !skills.length) throw new SkillRegistryError('Repair task has no applicable skills');
  } catch (error) {
    const code = error instanceof SkillRegistryError ? error.code : error instanceof AgentTaskFailure ? error.code : 'INVALID_TASK';
    const trace = emptyTrace(base, code === 'UNKNOWN_SKILL' || code === 'SKILL_LIMIT' ? 'blocked' : 'failed', code);
    note(trace);
    return { status: trace.status, code, text: error instanceof Error ? error.message : 'Task failed', trace, handoff: null, manifestSkills: skills };
  }
  const instruction = taskInstruction(input, skills);
  let skillReport: SkillPromptReport;
  try {
    skillReport = await skillPromptReport(skills, 20_000, skillQuery(input, instruction));
  } catch (error) {
    const code = error instanceof SkillRegistryError ? error.code : 'SKILL_LOAD';
    const trace = emptyTrace(base, 'blocked', code, {}, skills);
    note(trace);
    return { status: 'blocked', code, text: error instanceof Error ? error.message : 'Task failed', trace, handoff: null, manifestSkills: skills };
  }
  let tools: AgentToolName[];
  try {
    tools = allowedTools(task.required_tools);
  } catch (error) {
    const trace = emptyTrace(base, 'blocked', 'INVALID_TOOLS', skillReport.bytes, skills, skillReport.injections);
    note(trace);
    return { status: 'blocked', code: 'INVALID_TOOLS', text: error instanceof Error ? error.message : 'Invalid tools', trace, handoff: null, manifestSkills: skills };
  }
  const project = projectFor(input, instruction);
  const sections: TaskAgentTrace['contextSections'] = [];
  const runtime = createProductionAgentRuntime({
    model: input.model,
    outputTokenBudget: base.maxOutputTokens,
    completion: {
      expectedArtifacts: [...task.expected_artifacts],
      acceptanceCriteria: [...task.acceptance_criteria],
      verificationCommands: task.verification_commands.map(command => command.join(' ')),
      verificationArgv: task.verification_commands.map(command => [...command]),
    },
    compactionBytes: input.compactionBytes,
    signal: input.signal,
    onPrompt: meta => {
      sections.splice(0, sections.length, ...meta.sections);
      if (meta.skills) skillReport = meta.skills;
    },
    onActivity: (event: RuntimeActivityEvent) => {
      if (!input.onActivity) return;
      void input.onActivity(noticeFromRuntime(task, event, Boolean(input.repair)));
    },
  });
  assertProductionRuntime(runtime);
  await ensureWriteRoots(input.worktreeRoot, task.write_paths);
  const manifest: AgentManifest = {
    role: task.specialist,
    taskId: task.id,
    model: base.model,
    scope: input.scope,
    worktreeRoot: input.worktreeRoot,
    revision: input.revision,
    readPaths: uniquePaths([...task.read_paths, ...task.write_paths]),
    writePaths: [...task.write_paths],
    allowedTools: tools,
    forbiddenTools: [],
    skills,
    maxIterations: limits.maxIterations,
    timeoutMs: limits.timeoutMs,
    tokenBudget: limits.tokenBudget,
    toolBudget: limits.toolBudget,
  };
  const sessionId = await runtime.createSession(manifest, project);
  let handoff: AgentHandoff | null = null;
  try {
    const result = await runtime.executeTask(sessionId, instruction);
    const usage = result.usage ?? { modelCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, toolCalls: 0, filesRead: [], filesChanged: [] };
    const artifacts = await verifyArtifacts(input.worktreeRoot, task, usage.filesChanged);
    const verification = commandVerificationLabel(artifacts, result.verification, task.verification_commands.length);
    let status: TaskAgentTrace['status'] = result.status === 'completed' ? 'completed' : result.code === 'VERIFICATION_UNAVAILABLE' ? 'blocked' : 'failed';
    let code = result.code;
    if (status === 'completed' && verification === 'FAIL') {
      status = 'failed';
      code = code || 'MISSING_ARTIFACT';
    }
    if (status === 'completed' && requiredVerificationOutstanding(result.verification, task.verification_commands.length)) {
      status = 'failed';
      code = 'VERIFICATION_REQUIRED';
    }
    if (status === 'completed' && usage.filesChanged.length === 0) {
      status = 'failed';
      code = 'NO_IMPLEMENTATION';
    }
    if (status === 'completed') handoff = await runtime.handoff(sessionId);
    const trace: TaskAgentTrace = {
      ...base,
      ...budgetFields(result.budget),
      resolvedSkills: [...skills],
      skillBytes: skillReport.bytes,
      skillInjections: skillReport.injections,
      resolvedTools: tools,
      modelCalls: usage.modelCalls,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens ?? 0,
      compactionEvents: result.compactions?.length ?? 0,
      retryCount: 0,
      durationMs: Date.now() - started,
      toolCalls: usage.toolCalls,
      filesRead: usage.filesRead,
      filesChanged: usage.filesChanged,
      verification: status === 'completed' ? verification : verification === 'NOT_RUN' ? 'NOT_RUN' : 'FAIL',
      verificationRuns: result.verification ?? [],
      completionRejectionReasons: result.completionRejectionReasons ?? [],
      staleInvalidations: result.staleInvalidations ?? 0,
      repeatedActionFingerprints: result.repeatedActionFingerprints ?? [],
      status,
      code,
      contextSections: [...sections],
    };
    note(trace);
    return { status, code, text: result.text, trace, handoff, manifestSkills: [...skills] };
  } finally {
    await runtime.destroy(sessionId).catch(() => undefined);
  }
}

export function createRepairTask(input: { evidence: string; architecture: ArchitectureArtifact; allowedPaths: string[]; attempt: number }): BuildTask {
  const skills = resolveRepairSkills(input.architecture, input.evidence);
  if (!skills.length) throw new SkillRegistryError('Repair task has no applicable skills');
  const paths = input.allowedPaths.filter(item => item && !item.includes('..'));
  if (!paths.length) throw new Error('Repair task has no write boundary');
  return {
    id: `task-repair-${input.attempt}`,
    title: 'Repair the failing implementation',
    objective: `Repair only the reported failure. ${input.evidence}`.trim(),
    specialist: 'debug-repair',
    dependencies: [],
    input_artifacts: [],
    read_paths: paths,
    write_paths: paths,
    required_skills: skills,
    required_tools: ['read', 'edit'],
    expected_artifacts: [],
    acceptance_criteria: ['repair-keeps-the-approved-product'],
    verification_commands: [['node', '--test']],
    rollback_boundary: paths[0],
    parallel: false,
    checkpoint_required: true,
    runtime_changes: [],
  };
}

export async function runProductionImplementation(input: {
  request: string;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  executionId: string;
  userId: string;
  organizationId?: string;
  model: AgentModel;
  modelName?: string;
  root: string;
  constraints: string[];
  seedFiles: Record<string, string>;
  onActivity?: (notice: ActivityNotice) => void | Promise<void>;
  signal?: AbortSignal;
}): Promise<{ files: Record<string, string>; preview: string; traces: TaskAgentTrace[]; architecture: ArchitectureArtifact; revision: string; scope: BuildScope }> {
  const app = compileAppSpec({ request: input.request, constraints: input.constraints });
  if (app.profile === 'application') return runApplicationBuild(input, app);
  const product = draftProduct(input.request);
  const designed = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse'] });
  const graph = buildTaskGraph(product, designed.architecture);
  const scope = buildScope(input.userId, input.organizationId, input.buildSpecId, input.executionId);
  const revision = createHash('sha256').update(`${input.conversationId}:${input.executionId}:${input.buildSpecVersion}`).digest('hex');
  await writeSeed(input.root, input.seedFiles);
  const summary = architectureSummary(designed.architecture);
  const pending = graph.tasks.filter(task => IMPLEMENTATION.has(task.specialist));
  const pendingIds = new Set(pending.map(task => task.id));
  const done = new Set<string>();
  const taskSnapshot = () => pending.map(task => ({
    id: task.id,
    title: task.title,
    specialist: task.specialist,
    status: done.has(task.id) ? 'completed' as const : 'queued' as const,
  }));
  await input.onActivity?.({ checkpoint: 'task_graph', activity: 'preparing', tasks: taskSnapshot() });
  const traces: TaskAgentTrace[] = [];
  let handoff: AgentHandoff | null = null;
  while (done.size < pending.length) {
    if (input.signal?.aborted) throw new AgentTaskFailure('Agent cancelled', 'AGENT_CANCELLED', traces);
    const ready = pending.filter(task => !done.has(task.id) && task.dependencies.every(id => !pendingIds.has(id) || done.has(id)));
    if (!ready.length) throw new AgentTaskFailure('Implementation tasks are blocked by a dependency cycle', 'TASK_CYCLE', traces);
    for (const task of ready) {
      await input.onActivity?.({
        checkpoint: 'implementing',
        activity: 'preparing',
        taskId: task.id,
        specialist: task.specialist,
        taskTitle: task.title,
        taskStatus: 'running',
        tasks: taskSnapshot().map(item => item.id === task.id ? { ...item, status: 'running' as const } : item),
      });
      const result = await executeBuildTask({
        task,
        model: input.model,
        conversationId: input.conversationId,
        buildSpecId: input.buildSpecId,
        buildSpecVersion: input.buildSpecVersion,
        executionId: input.executionId,
        scope,
        revision,
        worktreeRoot: input.root,
        modelName: input.modelName,
        architectureSummary: summary,
        constraints: input.constraints,
        handoff,
        onActivity: input.onActivity,
        signal: input.signal,
      });
      traces.push(result.trace);
      if (result.status !== 'completed') {
        const reason = result.text && result.text !== result.code ? `${result.code || result.status}: ${result.text}` : (result.code || result.status);
        throw new AgentTaskFailure(`Agent task ${task.id} failed: ${reason}`, result.code || 'AGENT_FAILED', traces);
      }
      handoff = result.handoff;
      done.add(task.id);
      await input.onActivity?.({
        checkpoint: 'implementing',
        activity: 'model_responded',
        taskId: task.id,
        specialist: task.specialist,
        taskTitle: task.title,
        taskStatus: 'completed',
        tasks: taskSnapshot(),
      });
    }
  }
  const files = await readWorktreeFiles(input.root);
  const preview = files['apps/web/index.html'] ?? '';
  if (!/<html/i.test(preview)) throw new AgentTaskFailure('Agent implementation did not produce an HTML preview', 'MISSING_PREVIEW', traces);
  return { files, preview, traces, architecture: designed.architecture, revision, scope };
}

export async function readWorktreeFiles(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (relative: string) => {
    const dir = path.join(root, ...relative.split('/').filter(Boolean));
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.isSymbolicLink()) continue;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (isSecretPath(next)) continue;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) {
        const bytes = await readFile(path.join(dir, entry.name));
        if (bytes.length > 200_000 || bytes.includes(0)) continue;
        files[next] = bytes.toString('utf8');
      }
    }
  };
  await walk('');
  return files;
}

function skillQuery(input: ExecuteBuildTaskInput, instruction: string): SkillSelectionQuery {
  return {
    objective: instruction,
    specialist: input.task.specialist,
    architecture: input.architectureSummary ?? '',
    failure: '',
    acceptance: input.task.acceptance_criteria,
  };
}

function budgetFields(budget: AgentBudgetTrace | undefined): Partial<TaskAgentTrace> {
  if (!budget) return {};
  return {
    requestedOutputTokens: budget.requestedOutputTokens,
    providerMaxOutputTokens: budget.providerMaxOutputTokens,
    internalMaxOutputTokens: budget.internalMaxOutputTokens,
    effectiveOutputTokens: budget.effectiveOutputTokens,
    capSource: budget.capSource,
    maxIterations: budget.maxIterations,
    iterationsUsed: budget.iterationsUsed,
    toolBudget: budget.toolBudget,
    toolCallsUsed: budget.toolCallsUsed,
    taskTokenBudget: budget.taskTokenBudget,
    totalTokens: budget.totalTokens,
    remainingTokens: budget.remainingTokens,
    timeoutMs: budget.timeoutMs,
    finishReasonsSeen: budget.finishReasonsSeen,
    lengthTruncations: budget.lengthTruncations,
    completionToolCalls: budget.completionToolCalls,
    completionRejections: budget.completionRejections,
  };
}

function emptyTrace(base: Omit<TaskAgentTrace, 'resolvedSkills' | 'skillBytes' | 'skillInjections' | 'resolvedTools' | 'modelCalls' | 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'compactionEvents' | 'retryCount' | 'durationMs' | 'toolCalls' | 'filesRead' | 'filesChanged' | 'verification' | 'status' | 'contextSections' | 'code'>, status: TaskAgentTrace['status'], code: string, skillBytes: Record<string, number> = {}, skills: string[] = [], skillInjections: SkillInjectionReport[] = []): TaskAgentTrace {
  return {
    ...base,
    resolvedSkills: skills,
    skillBytes,
    skillInjections,
    resolvedTools: [],
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    compactionEvents: 0,
    retryCount: 0,
    durationMs: 0,
    toolCalls: 0,
    filesRead: [],
    filesChanged: [],
    verification: 'NOT_RUN',
    verificationRuns: [],
    completionRejectionReasons: [],
    staleInvalidations: 0,
    status,
    code,
    contextSections: [],
  };
}

function note(trace: TaskAgentTrace) {
  if (process.env.DEPLAI_BUILD_AGENT_TRACE === '1') console.info(formatTaskTrace(trace));
}

function allowedTools(required: string[]): AgentToolName[] {
  const tools = new Set<AgentToolName>();
  for (const tool of required ?? []) {
    if (tool === 'read' || tool === 'grep' || tool === 'find' || tool === 'list') {
      tools.add('read');
      tools.add('list');
      tools.add('grep');
      tools.add('find');
    } else if (tool === 'edit' || tool === 'patch' || tool === 'write') {
      tools.add('edit');
      tools.add('write');
    } else if (tool === 'shell' || tool === 'run') tools.add('shell');
    else if (tool === 'git_diff' || tool === 'runtime_status') tools.add(tool);
    else throw new Error(`Task tool "${tool}" is not an approved agent tool`);
  }
  if (!tools.size) throw new Error('Task has no allowed tools');
  return [...tools];
}

function uniquePaths(paths: string[]): string[] {
  const unique = [...new Set(paths.map(item => item.replace(/\/$/, '')).filter(Boolean))];
  if (unique.length > 32) throw new Error('Task path list is too large');
  return unique;
}

function taskInstruction(input: ExecuteBuildTaskInput, skills: string[]): string {
  const task = input.task;
  const lines = [
    `Task ${task.id}`,
    `Specialist ${task.specialist}`,
    `Objective: ${task.objective}`,
    'Expected artifacts:',
    ...(task.expected_artifacts.length ? task.expected_artifacts.map(item => `- ${item}`) : ['- none']),
    'Acceptance:',
    ...task.acceptance_criteria.map(item => `- ${item}`),
    'Verification commands:',
    ...(task.verification_commands.length ? task.verification_commands.map(command => `- ${command.join(' ')}`) : ['- none']),
    'The runtime executes required verification commands before it accepts complete_task. A command that has not run does not count as passed.',
    'Implement the expected artifacts, then call complete_task. The runtime runs verification when complete_task is called. A prose summary does not finish the task.',
    'If an expected file is missing, create it inside the write boundary after one look. Do not repeat a read that already reported the file missing.',
    `Conversation: ${input.conversationId}`,
    `Build spec: ${input.buildSpecId} version ${input.buildSpecVersion}`,
    `Execution: ${input.executionId}`,
  ];
  if (task.expected_artifacts.includes('database/schema.sql')) {
    lines.push('database/schema.sql may be absent on a greenfield build. After one missing-file read, write database/schema.sql. Do not keep searching for a migration tool, an ORM, or another schema path. When verification names database/schema.test.js, write that test so it reads database/schema.sql and checks the CREATE TABLE statements, then call complete_task.');
  }
  if (input.briefing) lines.push(input.briefing);
  if (input.handoff) {
    const shared = input.handoff.skills.filter(skill => skills.includes(skill));
    const compact = input.handoff.compact;
    lines.push(`Handoff facts from ${input.handoff.source_session_id}. Files changed: ${compact.files_changed.join(', ') || 'none'}. Decisions: ${compact.architectural_decisions.join('; ') || 'none'}. Verification failures: ${compact.verification_failures.join('; ') || 'none'}. Shared skills: ${shared.join(', ') || 'none'}.`);
  }
  return lines.join('\n');
}

function projectFor(input: ExecuteBuildTaskInput, instruction: string): ProjectIntelligence {
  const summary = input.architectureSummary || '';
  return {
    repositoryMap: {},
    currentArchitecture: summary,
    desiredArchitecture: summary,
    userConstraints: wholeItems(input.constraints ?? [], 12),
    runtimeManifest: '',
    apiMap: [],
    dbSchemaSummary: '',
    symbolSummaries: [],
    recentChanges: input.handoff?.compact.files_changed ?? [],
    task: instruction,
    acceptance: [...input.task.acceptance_criteria],
    logs: [],
    fileBodies: {},
    verificationCommands: input.task.verification_commands.map(command => command.join(' ')),
  };
}

function wholeItems(items: string[], limit: number): string[] {
  const kept: string[] = [];
  for (const item of items) {
    if (kept.length >= limit) break;
    if (!item.trim() || item.length > 500) continue;
    kept.push(item.trim());
  }
  return kept;
}

async function ensureWriteRoots(root: string, writePaths: string[]) {
  for (const relative of writePaths) {
    const last = relative.split('/').pop() ?? '';
    const directory = last.includes('.') ? path.posix.dirname(relative) : relative;
    if (!directory || directory === '.') continue;
    await mkdir(path.join(root, ...directory.split('/')), { recursive: true });
  }
}

function commandVerificationLabel(artifact: 'PASS' | 'FAIL' | 'NOT_RUN', records: VerificationTrace[] | undefined, required: number): 'PASS' | 'FAIL' | 'NOT_RUN' {
  if (!required) return artifact;
  if (!records?.length || records.some(record => record.state === 'pending' || record.state === 'running')) return 'NOT_RUN';
  if (records.some(record => record.state === 'failed')) return 'FAIL';
  if (records.every(record => record.state === 'passed')) return artifact === 'FAIL' ? 'FAIL' : 'PASS';
  return artifact === 'FAIL' ? 'FAIL' : 'NOT_RUN';
}

function requiredVerificationOutstanding(records: VerificationTrace[] | undefined, required: number): boolean {
  if (!required) return false;
  if (!records || records.length < required) return true;
  return records.some(record => record.state === 'pending' || record.state === 'running' || record.state === 'failed' || (record.state === 'skipped' && !record.skipReason));
}

async function verifyArtifacts(root: string, task: BuildTask, filesChanged: string[]): Promise<'PASS' | 'FAIL' | 'NOT_RUN'> {
  if (!task.expected_artifacts.length) return filesChanged.length ? 'PASS' : 'FAIL';
  for (const relative of task.expected_artifacts) {
    try {
      const info = await stat(path.join(root, ...relative.split('/')));
      if (!info.isFile()) return 'FAIL';
    } catch {
      return 'FAIL';
    }
  }
  return filesChanged.length ? 'PASS' : 'FAIL';
}

async function runApplicationBuild(input: {
  request: string;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  executionId: string;
  userId: string;
  organizationId?: string;
  model: AgentModel;
  modelName?: string;
  root: string;
  constraints: string[];
  seedFiles: Record<string, string>;
  onActivity?: (notice: ActivityNotice) => void | Promise<void>;
  signal?: AbortSignal;
}, app: AppSpec): Promise<{ files: Record<string, string>; preview: string; traces: TaskAgentTrace[]; architecture: ArchitectureArtifact; revision: string; scope: BuildScope }> {
  const plan = compileImplementationPlan(app);
  if (plan.blocked || !plan.artifact) throw new AgentTaskFailure(plan.blocked || 'BLOCKED_UNSUPPORTED_ARCHITECTURE', 'BLOCKED_UNSUPPORTED_ARCHITECTURE');
  await writeSeed(input.root, { ...input.seedFiles, ...contractFiles(plan) });
  const committed = await commitWorktree(input.root, `Deplai contracts for ${input.executionId}`).catch(() => null);
  const revision = committed?.sha ?? createHash('sha256').update(JSON.stringify(contractFiles(plan))).digest('hex');
  const scope = buildScope(input.userId, input.organizationId, input.buildSpecId, input.executionId);
  const pending = plan.tasks.filter(task => IMPLEMENTATION.has(task.specialist));
  const pendingIds = new Set(pending.map(task => task.id));
  const done = new Set<string>();
  const traces: TaskAgentTrace[] = [];
  let handoff: AgentHandoff | null = null;
  const taskSnapshot = () => pending.map(task => ({ id: task.id, title: task.title, specialist: task.specialist, status: done.has(task.id) ? 'completed' as const : 'queued' as const }));
  await input.onActivity?.({ checkpoint: 'task_graph', activity: 'preparing', tasks: taskSnapshot() });
  while (done.size < pending.length) {
    if (input.signal?.aborted) throw new AgentTaskFailure('Agent cancelled', 'AGENT_CANCELLED', traces);
    const ready = pending.filter(task => !done.has(task.id) && task.dependencies.every(id => !pendingIds.has(id) || done.has(id)));
    if (!ready.length) throw new AgentTaskFailure('Implementation tasks are blocked by a dependency cycle', 'TASK_CYCLE', traces);
    for (const task of ready) {
      let attempt = 0;
      let failure = '';
      let result = await runOne(input, plan, task, scope, revision, handoff, failure);
      while (result.status !== 'completed' && taskRecoveryDecision(result.code || result.status, attempt, task.recovery?.maxAttempts ?? 1) === 'retry') {
        attempt += 1;
        failure = result.text || result.code || result.status;
        result = await runOne(input, plan, task, scope, revision, handoff, failure);
      }
      result.trace.retryCount = attempt;
      traces.push(result.trace);
      if (result.status !== 'completed') {
        const reason = result.text && result.text !== result.code ? `${result.code || result.status}: ${result.text}` : (result.code || result.status);
        throw new AgentTaskFailure(`Agent task ${task.id} failed: ${reason}`, result.code || 'AGENT_FAILED', traces);
      }
      handoff = result.handoff;
      done.add(task.id);
    }
  }
  const files = await readWorktreeFiles(input.root);
  const finalized = await commitWorktree(input.root, `Deplai generated ${input.executionId}`).catch(() => null);
  const frozen = finalized?.sha ?? contentRevision(files);
  const preview = files['apps/web/index.html'] ?? files['apps/web/app/page.tsx'] ?? files['apps/web/page.tsx'] ?? '';
  return { files, preview, traces, architecture: plan.artifact, revision: frozen, scope };
}

function contentRevision(files: Record<string, string>): string {
  const hash = createHash('sha256');
  for (const key of Object.keys(files).sort()) hash.update(key).update('\0').update(files[key]).update('\0');
  return hash.digest('hex');
}

async function runOne(input: {
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  executionId: string;
  model: AgentModel;
  modelName?: string;
  root: string;
  constraints: string[];
  onActivity?: (notice: ActivityNotice) => void | Promise<void>;
  signal?: AbortSignal;
}, plan: ImplementationPlan, task: BuildTask, scope: BuildScope, revision: string, handoff: AgentHandoff | null, failure: string) {
  const briefing = [specialistBriefing(task, plan), failure ? `Previous attempt failed: ${failure}` : ''].filter(Boolean).join('\n');
  return executeBuildTask({
    task,
    model: input.model,
    conversationId: input.conversationId,
    buildSpecId: input.buildSpecId,
    buildSpecVersion: input.buildSpecVersion,
    executionId: input.executionId,
    scope,
    revision,
    worktreeRoot: input.root,
    modelName: input.modelName,
    architectureSummary: architectureSummary(plan.artifact!),
    constraints: input.constraints,
    handoff,
    briefing,
    repair: Boolean(failure),
    onActivity: input.onActivity,
    signal: input.signal,
  });
}

function architectureSummary(architecture: ArchitectureArtifact): string {
  return Object.entries(architecture.components).filter(([, decision]) => decision.selected).map(([name, decision]) => `${name}: ${decision.technology}`).join('\n');
}

function buildScope(userId: string, organizationId: string | undefined, buildSpecId: string, executionId: string): BuildScope {
  return {
    owner_user_id: scopeId(userId, 'user'),
    organization_id: scopeId(organizationId || 'build-local', 'organization'),
    project_id: scopeId(buildSpecId, 'project'),
    session_id: scopeId(executionId, 'session'),
  };
}

function scopeId(value: string, label: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) throw new Error(`Invalid ${label} for agent scope`);
  return value;
}

async function writeSeed(root: string, files: Record<string, string>) {
  for (const [relative, contents] of Object.entries(files)) {
    if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\')) continue;
    if (isSecretPath(relative)) continue;
    const full = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents, 'utf8');
  }
}
