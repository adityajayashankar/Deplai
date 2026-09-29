import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { GovernanceError } from './governance';
import { AgentPolicyError, validateManifest, type AgentBudgetTrace, type AgentEvent, type AgentManifest, type AgentRunResult, type AgentToolName, type SpecialistLifecycleTrace } from './agent-contract';
import { normalizeFinishReason } from './agent-model';
import { composeSystemPrompt, createHandoff, renderContext, selectContext, skillPromptReport, validateCompact, type CompactState, type ProjectIntelligence } from './agent-context';
import { executeTool, openWorktree, runAllowlistedVerification, snapshotWorktree, ToolResultError, TOOL_SCHEMAS, type RuntimeStatus } from './agent-tools';
import { beginVerificationRun, buildVerificationRecords, finishVerificationRun, finishVerificationSkip, syncVerificationFreshness, verificationTrace, worktreeRevision, BROWSER_VERIFICATION_SKIP_REASON, UNAVAILABLE_VERIFICATION_SKIP_REASON, isBrowserVerificationCommand, type VerificationRecord } from './verification-state';
import { resolveOutputBudget, type OutputBudgetDecision } from '../ai-platform/output-budget';
import { projectRelativePath, type RuntimeActivityEvent } from './execution-progress';
import { findProductionPersistenceFallback } from './persistence-policy';
import { ARTIFACT_VERIFICATION_BLOCKED, FAILURE_MESSAGE_LIMIT, failureDigest, missingArtifactGuidance, preservedImplementationMessage, runnerLabel, verificationFailedMessage, verificationPassedMessage, type AgentExecutionPhase, type RepairEpoch } from './specialist-lifecycle';
import { createGatewayPiProvider, gatewayPiModel, DEPLAI_PI_PROVIDER } from './pi-gateway-provider';
import { piResourceLoader } from './pi-resources';

export { piResourceLoader };
import type { CompletionRequirements, SpecialistAgentRuntime, SpecialistRuntimeDeps } from './agent-runtime';

/** Deplai-owned repair prompts sent into the same Pi session after a failed verification. */
export const PI_MAX_REPAIR_ROUNDS = 3;
/** Repair rounds that change no file before the task stops as REPAIR_NO_PROGRESS. */
export const PI_MAX_IDLE_REPAIRS = 2;
export const PI_MAX_ARTIFACT_NUDGES = 2;
export const PI_MAX_LENGTH_CONTINUATIONS = 3;
export const PI_VERIFY_TOOL = 'verify_task';
export const PI_COMPLETE_TOOL = 'complete_task';
export const PI_REPORT_TOOL = 'report_verification_issue';
/** Pi owns transport retries of one gateway attempt; Deplai owns task, verification, and repair retries. */
export const PI_TRANSPORT_RETRY = { enabled: true, maxRetries: 2, baseDelayMs: 1_000 };

const PI_LENGTH_CONTINUATION = [
  'LENGTH_TRUNCATED',
  'Your previous response was cut off by the output limit.',
  'Continue the unfinished task without repeating completed work.',
].join('\n');

type PiModules = {
  ai: typeof import('@earendil-works/pi-ai');
  coding: typeof import('@earendil-works/pi-coding-agent');
  typebox: typeof import('typebox');
};

type PiEvent = Parameters<Parameters<AgentSession['subscribe']>[0]>[0];

let piModules: Promise<PiModules> | null = null;

/** Pi ships ESM only; it loads on first Pi task so the legacy default never imports it. */
export function loadPiModules(): Promise<PiModules> {
  piModules ??= Promise.all([import('@earendil-works/pi-ai'), import('@earendil-works/pi-coding-agent'), import('typebox')])
    .then(([ai, coding, typebox]) => ({ ai, coding, typebox }))
    .catch(error => {
      piModules = null;
      throw Object.assign(new Error(`Pi runtime packages failed to load: ${error instanceof Error ? error.message : 'unknown error'}`), { code: 'AGENT_RUNTIME_UNAVAILABLE' });
    });
  return piModules;
}

type Stop = { status: 'failed' | 'cancelled'; code: string; message: string };

type PiState = {
  id: string;
  manifest: AgentManifest;
  project?: ProjectIntelligence;
  root: string;
  baseline: Map<string, string>;
  listeners: Set<(event: AgentEvent) => void>;
  abort: AbortController;
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'destroyed';
  runtimeStatus: RuntimeStatus;
  outputDecision: OutputBudgetDecision;
  completion?: CompletionRequirements;
  verification: VerificationRecord[];
  generation: number;
  ledger: CompactState;
  agent: AgentSession | null;
  agentDir: string | null;
  activeTools: string[];
  steerQueue: string[];
  stop: Stop | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  toolCalls: number;
  filesRead: Set<string>;
  filesChanged: Set<string>;
  finishReasons: string[];
  lastStopReason: string;
  lastModelError: string;
  lengthTruncations: number;
  completionToolCalls: number;
  completionSummary: string;
  verifierReport: string;
  phase: AgentExecutionPhase;
  phaseTransitions: SpecialistLifecycleTrace['phaseTransitions'];
  automaticVerificationCount: number;
  manualVerificationCount: number;
  verificationFailures: number;
  verificationPasses: number;
  verificationRunCount: number;
  turnFirstArtifactComplete: number | null;
  turnFirstVerification: number | null;
  turnCompletion: number | null;
  repairEpochs: RepairEpoch[];
  repairEpoch: RepairEpoch | null;
  missingArtifactsByTurn: Array<{ turn: number; missing: string[] }>;
  artifactSetCompleteAtTurn: number | null;
  artifactSetCompleteGeneration: number | null;
  staleInvalidations: number;
  startedAt: number;
  resumeExisting: boolean;
  resumeFailure: string;
  notify?: (event: RuntimeActivityEvent) => void;
};

/**
 * Specialist runtime backed by one Pi AgentSession per task attempt. Pi drives turns and
 * tool calls in-process with an explicit Deplai tool allowlist, an empty agent directory,
 * in-memory settings/session, no extensions, and a keyless gateway model. Deplai owns the
 * envelope, verification, repair prompts, budgets, and the terminal result.
 */
export function createPiSpecialistRuntime(deps: SpecialistRuntimeDeps): SpecialistAgentRuntime {
  const sessions = new Map<string, PiState>();
  const limit = deps.sessionLimit ?? 4;
  const emit = (state: PiState, event: AgentEvent) => { for (const listener of state.listeners) listener(event); };
  const requireState = (id: string) => {
    const state = sessions.get(id);
    if (!state || state.status === 'destroyed') throw new Error('Agent session is not active');
    return state;
  };

  const runtime: SpecialistAgentRuntime = {
    runtimeKind: 'pi',
    async createSession(manifest, project) {
      const active = [...sessions.values()].filter(state => state.status !== 'destroyed').length;
      if (active >= limit) throw new GovernanceError('CONCURRENT_AGENTS_EXCEEDED', 'Agent session limit reached');
      const valid = validateManifest(manifest);
      const root = await openWorktree(valid.worktreeRoot);
      const id = randomUUID();
      const state: PiState = {
        id, manifest: { ...valid, worktreeRoot: root }, project, root, baseline: await snapshotWorktree(root),
        listeners: new Set(), abort: new AbortController(), status: 'idle',
        runtimeStatus: deps.runtimeStatus?.(valid) ?? { revision: valid.revision, services: [] },
        outputDecision: resolveOutputBudget({ taskRequested: deps.outputTokenBudget, providerMax: deps.providerMaxOutputTokens, unknownProviderPolicy: 'defer' }),
        completion: deps.completion,
        verification: buildVerificationRecords(deps.completion),
        generation: 0,
        ledger: ledgerFor(valid, project?.task || valid.taskId, project, deps.completion),
        agent: null, agentDir: null, activeTools: [], steerQueue: [], stop: null,
        modelCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, toolCalls: 0,
        filesRead: new Set(), filesChanged: new Set(), finishReasons: [], lastStopReason: '', lastModelError: '', lengthTruncations: 0,
        completionToolCalls: 0, completionSummary: '', verifierReport: '',
        phase: 'implementing', phaseTransitions: ['implementing'],
        automaticVerificationCount: 0, manualVerificationCount: 0, verificationFailures: 0, verificationPasses: 0, verificationRunCount: 0,
        turnFirstArtifactComplete: null, turnFirstVerification: null, turnCompletion: null,
        repairEpochs: [], repairEpoch: null, missingArtifactsByTurn: [], artifactSetCompleteAtTurn: null, artifactSetCompleteGeneration: null,
        staleInvalidations: 0, startedAt: Date.now(),
        resumeExisting: Boolean(deps.resumeExisting), resumeFailure: deps.resumeFailure ?? '', notify: deps.onActivity,
      };
      sessions.set(id, state);
      deps.killSwitch?.registerTask(valid.scope, id, state.abort);
      return id;
    },

    async executeTask(sessionId, instruction) {
      const state = requireState(sessionId);
      if (state.status === 'running') throw new Error('Agent session is already running');
      state.status = 'running';
      state.stop = null;
      state.abort = new AbortController();
      linkExternalAbort(deps.signal, state.abort);
      deps.killSwitch?.registerTask(state.manifest.scope, sessionId, state.abort);
      state.abort.signal.addEventListener('abort', () => {
        state.stop ??= { status: 'cancelled', code: 'AGENT_CANCELLED', message: 'cancelled' };
        void state.agent?.abort().catch(() => undefined);
      }, { once: true });
      if (state.modelCalls === 0) state.ledger.objective = instruction;
      state.startedAt = Date.now();
      emit(state, { type: 'AGENT_STARTED', sessionId, taskId: state.manifest.taskId });
      const timer = setTimeout(() => halt(state, 'TIMEOUT', 'Agent timed out'), Math.max(1, state.manifest.timeoutMs));
      try {
        if (!state.agent) state.agent = await openPiSession(state, deps, emit);
        let prompt = instruction;
        if (state.resumeExisting && state.modelCalls === 0) prompt = `${instruction}\n\n${await preservedWork(state)}`;
        await runPrompt(state, prompt);
        let repairs = 0;
        let idleRepairs = 0;
        let nudges = 0;
        let continuations = 0;
        for (;;) {
          const stopped = stopOf(state);
          if (stopped) return finish(state, emit, stopped.status, stopped.code, stopped.message);
          if (deps.killSwitch?.isTaskCancelled(sessionId)) return finish(state, emit, 'cancelled', 'AGENT_CANCELLED', 'cancelled');
          if (state.lastModelError) return finish(state, emit, 'failed', state.lastModelError.startsWith('Model output was stopped by a content filter') ? 'CONTENT_FILTER' : 'MODEL_ERROR', state.lastModelError);
          if (state.verifierReport) return finish(state, emit, 'failed', 'VERIFICATION_EVIDENCE_INVALID', state.verifierReport);
          if (state.lastStopReason === 'length' && continuations < PI_MAX_LENGTH_CONTINUATIONS) {
            continuations += 1;
            await runPrompt(state, PI_LENGTH_CONTINUATION);
            continue;
          }
          const missing = await missingArtifacts(state);
          state.missingArtifactsByTurn.push({ turn: state.modelCalls, missing });
          if (missing.length) {
            if (nudges >= PI_MAX_ARTIFACT_NUDGES) return finish(state, emit, 'failed', 'MISSING_ARTIFACT', `Required artifacts are still missing: ${missing.join(', ')}`);
            nudges += 1;
            await runPrompt(state, artifactNudge(state, missing));
            continue;
          }
          noteArtifactSetComplete(state);
          const outcome = await runVerification(state, 'automatic');
          if (state.stop) continue;
          if (outcome.passed) {
            state.turnCompletion = state.modelCalls;
            return finish(state, emit, 'completed', 'AGENT_COMPLETED', state.completionSummary || 'Deplai verification passed.');
          }
          if (repairs >= PI_MAX_REPAIR_ROUNDS) return finish(state, emit, 'failed', 'VERIFICATION_FAILED', failureDigest(outcome.message, 1_200));
          repairs += 1;
          const before = state.generation;
          await runPrompt(state, outcome.message);
          if (state.generation === before && !state.verifierReport && !state.stop) {
            idleRepairs += 1;
            if (idleRepairs >= PI_MAX_IDLE_REPAIRS) return finish(state, emit, 'failed', 'REPAIR_NO_PROGRESS', 'Repair turns changed no files and filed no verifier report.');
          } else idleRepairs = 0;
        }
      } catch (error) {
        const stopped = stopOf(state);
        if (stopped) return finish(state, emit, stopped.status, stopped.code, stopped.message);
        const code = (error as { code?: string }).code;
        if (code === 'CANCELLED' || state.abort.signal.aborted) return finish(state, emit, 'cancelled', 'AGENT_CANCELLED', 'cancelled');
        const failure = error instanceof GovernanceError ? error.code : code || 'MODEL_ERROR';
        const message = error instanceof Error && error.message ? error.message : failure;
        return finish(state, emit, 'failed', failure, message.slice(0, 500));
      } finally {
        clearTimeout(timer);
      }
    },

    async steer(sessionId, text) {
      const state = requireState(sessionId);
      if (typeof text !== 'string' || !text || text.length > 4000) throw new Error('Invalid steer message');
      state.ledger.user_constraints = [...state.ledger.user_constraints, text].slice(-12);
      state.ledger.build_constraints = [...state.ledger.build_constraints, text].slice(-12);
      if (state.agent?.isStreaming) await state.agent.steer(text);
      else state.steerQueue.push(text);
    },
    async followUp(sessionId, text) {
      const state = requireState(sessionId);
      if (state.status === 'running') throw new Error('Agent session is already running');
      return runtime.executeTask(sessionId, text);
    },
    async cancel(sessionId) {
      const state = requireState(sessionId);
      state.stop ??= { status: 'cancelled', code: 'AGENT_CANCELLED', message: 'cancelled' };
      state.abort.abort();
      deps.killSwitch?.cancelAgentTask(state.manifest.scope.owner_user_id, state.manifest.scope, sessionId);
      if (state.status === 'running') return;
      state.status = 'cancelled';
      emit(state, { type: 'AGENT_CANCELLED', sessionId });
    },
    subscribe(sessionId, listener) {
      const state = requireState(sessionId);
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    async compact(sessionId) {
      return validateCompact(requireState(sessionId).ledger);
    },
    async fork() {
      throw Object.assign(new Error('The Pi runtime does not fork sessions; each task attempt owns one session.'), { code: 'AGENT_FORK_UNSUPPORTED' });
    },
    async destroy(sessionId) {
      const state = requireState(sessionId);
      state.abort.abort();
      state.status = 'destroyed';
      try { state.agent?.dispose(); } catch { /* disposal is best effort */ }
      state.agent = null;
      if (state.agentDir) await rm(state.agentDir, { recursive: true, force: true }).catch(() => undefined);
      state.agentDir = null;
    },
    async handoff(sessionId) {
      const state = requireState(sessionId);
      return createHandoff({ sessionId, role: state.manifest.role, skills: state.manifest.skills, readPaths: state.manifest.readPaths, writePaths: state.manifest.writePaths, compact: validateCompact(state.ledger) });
    },
  };
  return runtime;
}

/** The Deplai tool names a Pi session may activate for this manifest. Nothing else is exposed. */
export function piToolAllowlist(manifest: Pick<AgentManifest, 'allowedTools'>): string[] {
  const work = manifest.allowedTools.filter(name => name in TOOL_SCHEMAS);
  return [...new Set([...work, PI_VERIFY_TOOL, PI_COMPLETE_TOOL, PI_REPORT_TOOL])];
}

/** Immutable task envelope: composed once per session and used as Pi's whole system prompt. */
export async function piTaskEnvelope(state: Pick<PiState, 'manifest' | 'project' | 'ledger' | 'completion'>, instruction: string) {
  const skills = state.manifest.skills.length ? await skillPromptReport(state.manifest.skills, 20_000, {
    objective: instruction,
    specialist: state.manifest.role,
    architecture: [state.project?.currentArchitecture, state.project?.desiredArchitecture].filter(Boolean).join('\n'),
    acceptance: state.ledger.acceptance,
  }) : undefined;
  const context = renderContext(selectContext({ ...EMPTY_PROJECT, ...state.project, task: instruction }, state.manifest.readPaths));
  const prompt = composeSystemPrompt({
    role: state.manifest.role,
    tools: piToolAllowlist(state.manifest),
    readPaths: state.manifest.readPaths,
    writePaths: state.manifest.writePaths,
    task: instruction,
    acceptance: state.ledger.acceptance,
    constraints: state.ledger.build_constraints.length ? state.ledger.build_constraints : state.ledger.user_constraints,
    architecture: state.project?.desiredArchitecture || state.ledger.architectural_decisions.join('\n'),
    skills: skills?.text ?? '',
    verification: state.project?.verificationCommands ?? [],
    repositoryContext: context,
    history: state.ledger.implementation_state,
    taskState: [
      'TASK PROTOCOL',
      'Deplai runs the required verification itself when you stop or call complete_task. complete_task is a signal only and never marks the task verified.',
      'A failed verification arrives as the next message in this session. Repair it with a material edit inside the write boundary.',
      'If the verifier itself is wrong, call report_verification_issue with the failing runner, an exact quote of its output, and the reason.',
      `Expected artifacts: ${state.completion?.expectedArtifacts.join(', ') || 'none'}`,
      `Required verification: ${state.completion?.verificationCommands.join(' | ') || 'none'}`,
    ].join('\n'),
  });
  return { text: prompt.text, sections: prompt.sections, skills };
}

const EMPTY_PROJECT: ProjectIntelligence = { repositoryMap: {}, currentArchitecture: '', desiredArchitecture: '', userConstraints: [], runtimeManifest: '', apiMap: [], dbSchemaSummary: '', symbolSummaries: [], recentChanges: [], task: '', acceptance: [], logs: [], fileBodies: {} };

async function openPiSession(state: PiState, deps: SpecialistRuntimeDeps, emit: (state: PiState, event: AgentEvent) => void): Promise<AgentSession> {
  const pi = await loadPiModules();
  const envelope = await piTaskEnvelope(state, state.ledger.objective);
  deps.onPrompt?.({ sections: envelope.sections, skills: envelope.skills });
  state.agentDir = await mkdtemp(path.join(os.tmpdir(), 'deplai-pi-agent-'));
  const piModel = gatewayPiModel(state.manifest.model, state.outputDecision.effectiveOutputTokens);
  const modelRuntime = await pi.coding.ModelRuntime.create({
    authPath: path.join(state.agentDir, 'auth.json'),
    modelsPath: null,
    modelsStorePath: path.join(state.agentDir, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(createGatewayPiProvider(pi.ai, deps.model, {
    beforeRequest: () => {
      if (state.stop) throw Object.assign(new Error(state.stop.message), { code: state.stop.code });
      if (state.modelCalls >= state.manifest.maxIterations) {
        halt(state, 'ITERATION_LIMIT', 'Agent iteration limit reached');
        throw Object.assign(new Error('Agent iteration limit reached'), { code: 'ITERATION_LIMIT' });
      }
      deps.onActivity?.({ kind: 'model', phase: state.phase });
    },
    onTurn: turn => {
      state.modelCalls += 1;
      state.inputTokens += turn.usage.inputTokens;
      state.outputTokens += turn.usage.outputTokens;
      state.cachedTokens += turn.usage.cachedTokens ?? 0;
      const normalized = normalizeFinishReason(turn.finishReason);
      state.finishReasons.push(turn.toolCalls.length && (normalized === 'stop' || normalized === 'unknown') ? 'tool_calls' : normalized === 'unknown' ? 'stop' : normalized);
      if (state.phase === 'repairing' && state.repairEpoch && !state.repairEpoch.closed) state.repairEpoch.modelTurns += 1;
      deps.onActivity?.({ kind: 'model_done' });
      if (state.inputTokens + state.outputTokens > state.manifest.tokenBudget) halt(state, 'TOKEN_BUDGET_EXCEEDED', 'Agent token budget exhausted');
    },
    timeoutMs: () => Math.max(1_000, state.manifest.timeoutMs - (Date.now() - state.startedAt)),
    maxTokens: state.outputDecision.effectiveOutputTokens,
  }, [piModel]));
  const model = modelRuntime.getModel(DEPLAI_PI_PROVIDER, piModel.id) ?? piModel;
  const allowlist = piToolAllowlist(state.manifest);
  const { session } = await pi.coding.createAgentSession({
    cwd: state.root,
    agentDir: state.agentDir,
    modelRuntime,
    model,
    thinkingLevel: 'off',
    noTools: 'builtin',
    tools: allowlist,
    customTools: piTools(state, pi, allowlist, deps, emit),
    resourceLoader: await piResourceLoader(pi, state.manifest.skills, envelope.text),
    sessionManager: pi.coding.SessionManager.inMemory(state.root),
    settingsManager: pi.coding.SettingsManager.inMemory({ compaction: { enabled: false }, retry: PI_TRANSPORT_RETRY }),
  });
  const active = session.getActiveToolNames();
  const unexpected = active.filter(name => !allowlist.includes(name));
  if (unexpected.length) {
    session.dispose();
    throw Object.assign(new Error(`Pi activated tools outside the Deplai allowlist: ${unexpected.join(', ')}`), { code: 'AGENT_TOOL_POLICY' });
  }
  state.activeTools = active;
  session.subscribe(event => bridgeEvent(state, event, deps, emit));
  return session;
}

function piTools(state: PiState, pi: PiModules, allowlist: string[], deps: SpecialistRuntimeDeps, emit: (state: PiState, event: AgentEvent) => void): ToolDefinition[] {
  const text = (value: string, terminate = false) => ({ content: [{ type: 'text' as const, text: value }], details: {}, ...(terminate ? { terminate: true } : {}) });
  const define = (name: string, description: string, parameters: Record<string, unknown>, execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<{ type: 'text'; text: string }>; details: object; terminate?: boolean }>): ToolDefinition => ({
    name,
    label: name,
    description,
    parameters: pi.typebox.Type.Unsafe<Record<string, unknown>>(parameters),
    executionMode: 'sequential',
    execute: async (_id: string, params: unknown, signal: AbortSignal | undefined) => execute((params ?? {}) as Record<string, unknown>, signal),
  } as unknown as ToolDefinition);
  const work = allowlist.filter((name): name is AgentToolName => name in TOOL_SCHEMAS).map(name => {
    const schema = TOOL_SCHEMAS[name];
    return define(name, schema.description ?? name, schema.parameters as Record<string, unknown>, async (args, signal) => text(await runWorkTool(state, name, args, signal, deps, emit)));
  });
  const verify = define(PI_VERIFY_TOOL, 'Run this task\'s required Deplai verification and return the result. Does not modify files and does not finish the task.', { type: 'object', properties: {} }, async () => {
    if (!countTool(state)) return text(budgetDenial());
    emit(state, { type: 'TOOL_STARTED', sessionId: state.id, tool: PI_VERIFY_TOOL, risk: 'READ' });
    const missing = await missingArtifacts(state);
    const result = missing.length ? `Verification:\n${ARTIFACT_VERIFICATION_BLOCKED}\n${artifactNudge(state, missing)}` : (await runVerification(state, 'manual')).message;
    emit(state, { type: 'TOOL_COMPLETED', sessionId: state.id, tool: PI_VERIFY_TOOL, risk: 'READ', status: 'ok' });
    return text(result);
  });
  const complete = define(PI_COMPLETE_TOOL, 'Signal that the task is finished. Deplai then runs the authoritative verification; this signal never marks the task verified.', {
    type: 'object',
    properties: { summary: { type: 'string' }, verificationEvidence: { type: 'array', items: { type: 'string' } } },
    required: ['summary'],
  }, async args => {
    state.completionToolCalls += 1;
    state.completionSummary = typeof args.summary === 'string' ? args.summary.slice(0, 2_000) : '';
    return text('Completion signal received. Deplai will run the required verification; a failure returns here for repair.', true);
  });
  const report = define(PI_REPORT_TOOL, 'Report that the current failing verifier is wrong. Quote its output exactly. Stops repair without changing generated files.', {
    type: 'object',
    properties: { runner: { type: 'string' }, evidence: { type: 'string' }, reason: { type: 'string' } },
    required: ['runner', 'evidence', 'reason'],
  }, async args => {
    const verdict = checkVerifierReport(state, args);
    if (!verdict.ok) return text(JSON.stringify({ ok: false, code: 'REPORT_REJECTED', message: verdict.message }));
    state.verifierReport = verdict.message;
    return text(verdict.message, true);
  });
  return [...work, verify, complete, report];
}

function countTool(state: PiState): boolean {
  if (state.toolCalls >= state.manifest.toolBudget) {
    halt(state, 'TOOL_CALL_LIMIT_EXCEEDED', 'Agent tool budget exhausted');
    return false;
  }
  state.toolCalls += 1;
  return true;
}

function budgetDenial(): string {
  return JSON.stringify({ ok: false, code: 'TOOL_CALL_LIMIT_EXCEEDED', message: 'Agent tool budget exhausted' });
}

async function runWorkTool(state: PiState, name: AgentToolName, args: Record<string, unknown>, signal: AbortSignal | undefined, deps: SpecialistRuntimeDeps, emit: (state: PiState, event: AgentEvent) => void): Promise<string> {
  if (!countTool(state)) return budgetDenial();
  const target = typeof args.path === 'string' ? args.path : null;
  deps.onActivity?.({ kind: 'tool', tool: name, target: target ? projectRelativePath(target) : null });
  const combined = signal ? AbortSignal.any([state.abort.signal, signal]) : state.abort.signal;
  try {
    const result = await executeTool(state.manifest, state.root, state.baseline, name, args, combined, () => state.runtimeStatus);
    emit(state, { type: 'TOOL_STARTED', sessionId: state.id, tool: name, risk: result.risk });
    if ((name === 'read' || name === 'grep') && target) state.filesRead.add(target);
    if (result.test) state.ledger.tests_run = [...state.ledger.tests_run, result.test].slice(-20);
    if (result.changed) {
      state.generation += 1;
      state.filesChanged.add(result.changed);
      state.ledger.files_changed = [...state.filesChanged];
      state.ledger.implementation_state = [...state.filesChanged].join(', ').slice(0, 2_000);
      if (state.repairEpoch && !state.repairEpoch.closed) {
        state.repairEpoch.dirty = true;
        if (!state.repairEpoch.filesChanged.includes(result.changed)) state.repairEpoch.filesChanged.push(result.changed);
      }
      emit(state, { type: 'FILE_CHANGED', sessionId: state.id, path: result.changed });
      deps.onActivity?.({ kind: 'file', target: projectRelativePath(result.changed) });
    }
    emit(state, { type: 'TOOL_COMPLETED', sessionId: state.id, tool: name, risk: result.risk, status: 'ok' });
    return result.text;
  } catch (error) {
    if (state.abort.signal.aborted) throw error;
    const policy = error instanceof AgentPolicyError;
    emit(state, { type: 'TOOL_COMPLETED', sessionId: state.id, tool: name, risk: policy ? error.risk : 'READ', status: policy ? 'DENIED_BY_POLICY' : 'ok' });
    if (policy) {
      const code = error.risk === 'WRITE' ? 'WRITE_DENIED' : error.risk === 'DESTRUCTIVE' || error.risk === 'EXTERNAL' ? 'COMMAND_FAILED' : 'READ_DENIED';
      return JSON.stringify({ ok: false, code, message: `DENIED_BY_POLICY ${error.message}` });
    }
    if (error instanceof ToolResultError) return JSON.stringify({ ok: false, code: error.code, message: error.message });
    return JSON.stringify({ ok: false, code: 'COMMAND_FAILED', message: error instanceof Error && error.message ? error.message : 'Tool failed' });
  }
}

/** Pi events to Deplai traces. Only visible text and tool/file activity cross; thinking never does. */
function bridgeEvent(state: PiState, event: PiEvent, deps: SpecialistRuntimeDeps, emit: (state: PiState, event: AgentEvent) => void): void {
  const value = event as { type: string; assistantMessageEvent?: { type: string; delta?: string }; message?: { role?: string }; attempt?: number; maxAttempts?: number };
  if (value.type === 'message_update' && value.assistantMessageEvent?.type === 'text_delta' && value.assistantMessageEvent.delta) {
    emit(state, { type: 'MESSAGE_DELTA', sessionId: state.id, text: value.assistantMessageEvent.delta });
    return;
  }
  if (value.type === 'auto_retry_start') {
    deps.onActivity?.({ kind: 'retry', attempt: (value.attempt ?? 1) + 1, attemptLimit: (value.maxAttempts ?? 1) + 1 });
    return;
  }
  if (value.type === 'message_end' && value.message?.role === 'assistant') {
    const message = value.message as AssistantMessage;
    state.lastStopReason = message.stopReason;
    if (message.stopReason === 'length') state.lengthTruncations += 1;
    state.lastModelError = message.stopReason === 'error' ? (message.errorMessage || 'Model provider failed').slice(0, 500) : '';
  }
}

async function runPrompt(state: PiState, text: string): Promise<void> {
  if (!state.agent || state.stop) return;
  const steer = state.steerQueue.splice(0);
  state.lastStopReason = '';
  state.lastModelError = '';
  await state.agent.prompt(steer.length ? `${steer.join('\n')}\n\n${text}` : text);
  await state.agent.waitForIdle();
}

/** Budgets, timeouts, and cancellation set the stop from callbacks outside the task loop. */
function stopOf(state: PiState): Stop | null {
  return state.stop;
}

function halt(state: PiState, code: string, message: string): void {
  state.stop ??= { status: 'failed', code, message };
  void state.agent?.abort().catch(() => undefined);
}

async function runVerification(state: PiState, source: 'automatic' | 'manual'): Promise<{ passed: boolean; message: string }> {
  enterPhase(state, 'verifying');
  if (source === 'automatic') state.automaticVerificationCount += 1;
  else state.manualVerificationCount += 1;
  state.turnFirstVerification ??= state.modelCalls;
  const generation = worktreeRevision(state.generation);
  state.staleInvalidations += syncVerificationFreshness(state.verification, generation);
  if (source === 'manual') for (const record of state.verification) if (record.state === 'failed') record.state = 'pending';
  let unavailable: string | null = null;
  if (state.verification.some(record => record.state === 'pending')) state.verificationRunCount += 1;
  const runId = `verification-run-${state.verificationRunCount}`;
  for (const record of state.verification) {
    if (record.state !== 'pending') continue;
    state.notify?.({ kind: 'verification', verification: 'running' });
    const startedMs = Date.now();
    beginVerificationRun(record);
    let result;
    try {
      result = await runAllowlistedVerification(state.root, record.command, state.abort.signal);
    } catch (error) {
      if (state.abort.signal.aborted) throw error;
      result = { disposition: 'unavailable' as const, ok: false, exitCode: null, summary: error instanceof Error ? error.message : 'Verification command failed to start', failureClass: undefined };
    }
    if (result.failureClass === 'infrastructure') {
      finishVerificationRun(record, { ok: false, exitCode: result.exitCode, summary: result.summary }, generation, startedMs);
      state.verificationFailures += 1;
      throw Object.assign(new Error(result.summary || 'Verification infrastructure failed'), { code: 'VERIFICATION_INFRASTRUCTURE_FAILURE' });
    }
    if (result.disposition === 'unavailable') {
      if (record.skipAllowed) {
        finishVerificationSkip(record, isBrowserVerificationCommand(record.command) ? BROWSER_VERIFICATION_SKIP_REASON : UNAVAILABLE_VERIFICATION_SKIP_REASON, generation);
        state.ledger.tests_run = [...state.ledger.tests_run, { command: record.command.join(' '), status: 'skipped' }].slice(-20);
        continue;
      }
      finishVerificationRun(record, { ok: false, exitCode: null, summary: result.summary }, generation, startedMs);
      unavailable = result.summary || 'Required verification could not run';
      break;
    }
    finishVerificationRun(record, result, generation, startedMs);
    state.notify?.({ kind: 'verification', verification: result.ok ? 'passed' : 'failed' });
    state.ledger.tests_run = [...state.ledger.tests_run, { command: record.command.join(' '), status: result.ok ? 'passed' : 'failed' }].slice(-20);
  }
  const persistence = state.completion?.persistence === 'postgres' ? await findProductionPersistenceFallback(state.root, state.manifest.writePaths) : null;
  const artifacts = await artifactChecklist(state);
  const failedRecords = state.verification.filter(record => record.state === 'failed');
  state.ledger.verification_failures = failedRecords.map(record => `${record.command.join(' ')} failed`).slice(-20);
  const failed = failedRecords.length > 0 || Boolean(persistence) || Boolean(unavailable);
  const share = Math.max(400, Math.floor((FAILURE_MESSAGE_LIMIT - 200) / Math.max(1, failedRecords.length)));
  const summary = [persistence, unavailable, ...failedRecords.map(record => `${record.command.join(' ')}:\n${failureDigest(record.summary ?? 'failed', share)}`)]
    .filter((item): item is string => Boolean(item)).join('\n');
  if (failed) {
    state.verificationFailures += 1;
    openRepairEpoch(state, summary, runId);
    enterPhase(state, 'repairing');
    return {
      passed: false,
      message: `${verificationFailedMessage({ command: failedRecords[0]?.command ?? state.verification[0]?.command ?? ['verification'], summary, artifacts, revision: generation, runId })}\ncode: VERIFICATION_FAILED`,
    };
  }
  state.verificationPasses += 1;
  if (state.repairEpoch) state.repairEpoch.closed = true;
  enterPhase(state, 'finalizing');
  return {
    passed: true,
    message: `${verificationPassedMessage({ artifacts, acceptance: state.completion?.acceptanceCriteria ?? state.ledger.acceptance, commands: state.verification.map(record => ({ command: record.command, state: record.state })), runId, revision: generation })}\ncode: VERIFICATION_PASSED`,
  };
}

function checkVerifierReport(state: PiState, args: Record<string, unknown>): { ok: boolean; message: string } {
  const read = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const runner = read(args.runner).slice(0, 120);
  const evidence = read(args.evidence);
  const reason = read(args.reason);
  if (!runner || !reason || evidence.length < 8 || evidence.length > 1_000 || reason.length > 1_000) {
    return { ok: false, message: 'report_verification_issue needs the failing runner, an exact quote of its output, and a reason.' };
  }
  const record = state.verification.find(item => item.state === 'failed' && (runnerLabel(item.command) === runner || item.command.join(' ') === runner || item.command[0] === runner));
  if (!record) return { ok: false, message: `report_verification_issue named ${runner}, which is not a currently failing verifier.` };
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  if (!normalize(record.summary ?? '').includes(normalize(evidence))) {
    return { ok: false, message: `report_verification_issue evidence is not a quote of the current ${runnerLabel(record.command)} output.` };
  }
  return { ok: true, message: `Verifier issue reported for ${runnerLabel(record.command)}: ${reason.slice(0, 400)} Evidence: "${evidence.slice(0, 400)}". Generated files were not changed.` };
}

async function preservedWork(state: PiState): Promise<string> {
  const checklist = await artifactChecklist(state);
  const present = checklist.filter(item => item.exists).map(item => item.path);
  const missing = checklist.filter(item => !item.exists).map(item => item.path);
  if (!checklist.length) return `The existing application source is present. Repair the reported failure with a material edit inside the write boundary. Previous failure: ${state.resumeFailure || 'see the task objective'}.`;
  if (present.length) state.generation = Math.max(state.generation, 1);
  if (missing.length) {
    return preservedImplementationMessage({ present, missing, verification: 'not run', failures: [], previousFailure: state.resumeFailure, remaining: 'Create the missing artifacts. Do not rebuild files that already exist.' });
  }
  const outcome = await runVerification(state, 'automatic');
  const failures = state.verification.filter(record => record.state === 'failed').map(record => `${record.command.join(' ')}: ${failureDigest(record.summary ?? '', 400)}`);
  return preservedImplementationMessage({
    present,
    missing,
    verification: outcome.passed ? 'passed' : 'failed',
    failures,
    previousFailure: state.resumeFailure,
    remaining: outcome.passed ? 'Stop or call complete_task. Do not rebuild the implementation.' : 'Repair the verified failure. Do not rebuild unrelated code.',
  });
}

function artifactNudge(state: PiState, missing: string[]): string {
  return missingArtifactGuidance({
    missing,
    verificationPlan: state.completion?.verificationPlan ?? state.ledger.verification_plan,
    commands: state.verification.map(record => record.command),
    acceptance: state.completion?.acceptanceCriteria ?? state.ledger.acceptance,
    contracts: state.completion?.contracts ?? state.ledger.contracts,
  });
}

async function artifactChecklist(state: PiState): Promise<Array<{ path: string; exists: boolean }>> {
  const items: Array<{ path: string; exists: boolean }> = [];
  for (const relative of state.completion?.expectedArtifacts ?? []) items.push({ path: relative, exists: await artifactExists(state.root, relative) });
  return items;
}

async function missingArtifacts(state: PiState): Promise<string[]> {
  return (await artifactChecklist(state)).filter(item => !item.exists).map(item => item.path);
}

async function artifactExists(root: string, relative: string): Promise<boolean> {
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\')) return false;
  try {
    return (await stat(path.join(root, ...relative.split('/')))).isFile();
  } catch {
    return false;
  }
}

function noteArtifactSetComplete(state: PiState): void {
  if (!state.completion?.expectedArtifacts.length) return;
  state.turnFirstArtifactComplete ??= state.modelCalls;
  state.artifactSetCompleteAtTurn ??= state.modelCalls;
  state.artifactSetCompleteGeneration ??= state.generation;
}

function openRepairEpoch(state: PiState, summary: string, runId: string): void {
  const fingerprint = createHash('sha256').update(summary).digest('hex').slice(0, 16);
  if (state.repairEpoch && !state.repairEpoch.closed && state.repairEpoch.failureFingerprint === fingerprint) return;
  if (state.repairEpoch) state.repairEpoch.closed = true;
  const epoch: RepairEpoch = { id: `repair-${state.repairEpochs.length + 1}`, sourceVerificationId: runId, failureFingerprint: fingerprint, modelTurns: 0, filesChanged: [], dirty: false, closed: false };
  state.repairEpochs.push(epoch);
  state.repairEpoch = epoch;
}

function enterPhase(state: PiState, phase: AgentExecutionPhase): void {
  state.phase = phase;
  if (state.phaseTransitions.at(-1) !== phase) state.phaseTransitions.push(phase);
  state.ledger.specialist_phase = phase;
  state.notify?.({ kind: 'phase', phase });
}

function finish(state: PiState, emit: (state: PiState, event: AgentEvent) => void, status: 'completed' | 'failed' | 'cancelled', code: string, text: string): AgentRunResult {
  state.status = status;
  if (status === 'completed' && state.phaseTransitions.at(-1) !== 'completed') state.phaseTransitions.push('completed');
  emit(state, status === 'completed' ? { type: 'AGENT_COMPLETED', sessionId: state.id, text } : status === 'cancelled' ? { type: 'AGENT_CANCELLED', sessionId: state.id } : { type: 'AGENT_FAILED', sessionId: state.id, code });
  const totalTokens = state.inputTokens + state.outputTokens;
  const budget: AgentBudgetTrace = {
    requestedOutputTokens: state.outputDecision.requestedOutputTokens,
    providerMaxOutputTokens: state.outputDecision.providerMaxOutputTokens,
    internalMaxOutputTokens: state.outputDecision.internalMaxOutputTokens,
    effectiveOutputTokens: state.outputDecision.effectiveOutputTokens,
    capSource: state.outputDecision.capSource,
    maxIterations: state.manifest.maxIterations,
    iterationsUsed: state.modelCalls,
    toolBudget: state.manifest.toolBudget,
    toolCallsUsed: state.toolCalls,
    taskTokenBudget: state.manifest.tokenBudget,
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    totalTokens,
    remainingTokens: Math.max(0, state.manifest.tokenBudget - totalTokens),
    timeoutMs: state.manifest.timeoutMs,
    durationMs: Math.max(0, Date.now() - state.startedAt),
    finishReasonsSeen: [...state.finishReasons],
    lengthTruncations: state.lengthTruncations,
    completionToolCalls: state.completionToolCalls,
    completionRejections: 0,
  };
  return {
    status,
    text,
    code: status === 'completed' ? undefined : code,
    verification: verificationTrace(state.verification),
    completionRejectionReasons: [],
    staleInvalidations: state.staleInvalidations,
    repeatedActionFingerprints: [],
    progressObservations: [],
    compactions: [],
    lifecycle: {
      phaseTransitions: [...state.phaseTransitions],
      automaticVerificationCount: state.automaticVerificationCount,
      manualVerificationCount: state.manualVerificationCount,
      verificationFailures: state.verificationFailures,
      verificationPasses: state.verificationPasses,
      duplicateReadSuppressions: 0,
      duplicateGrepSuppressions: 0,
      compactionCount: 0,
      workingSetSize: state.filesChanged.size,
      turnFirstArtifactComplete: state.turnFirstArtifactComplete,
      turnFirstVerification: state.turnFirstVerification,
      turnCompletion: state.turnCompletion,
      repairEpochs: state.repairEpochs.map(epoch => ({ ...epoch, filesChanged: [...epoch.filesChanged] })),
      verificationRunCount: state.verificationRunCount,
      expectedArtifacts: [...(state.completion?.expectedArtifacts ?? [])],
      missingArtifactsByTurn: state.missingArtifactsByTurn.map(item => ({ turn: item.turn, missing: [...item.missing] })),
      artifactSetCompleteAtTurn: state.artifactSetCompleteAtTurn,
      artifactSetCompleteGeneration: state.artifactSetCompleteGeneration,
      implementationDecisionCount: 0,
      implementationNoEditTurns: 0,
      implementationIssueReports: [],
    },
    usage: {
      modelCalls: state.modelCalls,
      inputTokens: state.inputTokens,
      outputTokens: state.outputTokens,
      cachedTokens: state.cachedTokens,
      toolCalls: state.toolCalls,
      filesRead: [...state.filesRead],
      filesChanged: [...state.filesChanged],
    },
    budget,
  };
}

function ledgerFor(manifest: AgentManifest, objective: string, project?: ProjectIntelligence, completion?: CompletionRequirements): CompactState {
  return {
    schema_version: 1,
    objective,
    architectural_decisions: project?.desiredArchitecture ? [project.desiredArchitecture] : [],
    user_constraints: project?.userConstraints ? [...project.userConstraints] : [],
    files_changed: [],
    tests_run: [],
    unresolved_errors: [],
    active_revision: manifest.revision,
    runtime_status: project?.runtimeManifest || 'not observed',
    next_step: objective,
    acceptance: project?.acceptance ? [...project.acceptance] : [],
    active_skills: [...manifest.skills],
    build_constraints: project?.userConstraints ? [...project.userConstraints] : [],
    implementation_state: project?.recentChanges?.length ? project.recentChanges.join('; ') : 'no edits yet',
    verification_failures: [],
    expected_artifacts: [...(completion?.expectedArtifacts ?? [])],
    verification_plan: [...(completion?.verificationPlan ?? [])],
    contracts: [...(completion?.contracts ?? [])],
    completion_protocol: 'stop or complete_task; Deplai verifies',
    specialist_phase: 'implementing',
    working_set: '',
  };
}

function linkExternalAbort(signal: AbortSignal | undefined, abort: AbortController) {
  if (!signal) return;
  const stop = () => { if (!abort.signal.aborted) abort.abort(); };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
}
