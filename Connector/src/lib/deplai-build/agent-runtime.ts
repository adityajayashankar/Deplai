import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { GovernanceError, ModelBudgetTracker, type KillSwitchController } from './governance';
import { AgentPolicyError, validateManifest, type AgentBudgetTrace, type AgentEvent, type AgentManifest, type AgentRunResult, type AgentToolName, type CompactionObservation, type ProgressObservation } from './agent-contract';
import { normalizeFinishReason, type AgentModel, type AgentModelMessage, type AgentToolCall } from './agent-model';
import { composeSystemPrompt, createHandoff, handoffInstruction, renderCompact, renderContext, selectContext, skillPromptReport, validateCompact, type AgentHandoff, type CompactState, type ProjectIntelligence, type PromptSectionReport, type SkillPromptReport, type SkillSelectionQuery } from './agent-context';
import { executeTool, openWorktree, runAllowlistedVerification, snapshotWorktree, ToolResultError, type RuntimeStatus } from './agent-tools';
import { beginVerificationRun, boundedVerificationSummary, buildVerificationRecords, finishVerificationRun, finishVerificationSkip, syncVerificationFreshness, verificationBlockReason, verificationFailureBody, verificationTrace, worktreeRevision, BROWSER_VERIFICATION_SKIP_REASON, UNAVAILABLE_VERIFICATION_SKIP_REASON, isBrowserVerificationCommand, type VerificationRecord, type VerificationSkipPolicy } from './verification-state';
import { resolveOutputBudget, type OutputBudgetDecision } from '../ai-platform/output-budget';
import { projectRelativePath, type RuntimeActivityEvent } from './execution-progress';
import type { ChatTool } from '../ai-platform/types';

export const LENGTH_CONTINUATION_MESSAGE = [
  'LENGTH_TRUNCATED',
  'Your previous response was cut off by the output limit.',
  'Continue the unfinished task.',
  'Do not repeat completed work.',
  'Use tools if more repository changes are required.',
  'Do not declare completion until verification is satisfied.',
].join('\n');

export const COMPLETION_NUDGE_MESSAGE = [
  'Task has not been explicitly completed.',
  'Continue work or call complete_task once acceptance and verification are satisfied.',
].join('\n');

export const NON_PROGRESS_POLICY = { warnAt: 3, recoverAt: 6, stopAt: 8 };

export const NON_PROGRESS_WARNING = [
  'NON_PROGRESS_DETECTED',
  'You have repeated the same operation without changing task state.',
  'Choose a different recovery strategy.',
].join('\n');

export const NON_PROGRESS_READ_WARNING = [
  'NON_PROGRESS_WARNING',
  'You have repeatedly inspected the same unchanged artifact.',
  'Either modify it, inspect a dependency, run verification, or attempt task completion.',
].join('\n');

export const NON_PROGRESS_RECOVERY = [
  'NON_PROGRESS_RECOVERY',
  'Repeated actions still have not advanced the task.',
  'Change strategy now: edit an artifact, run verification, or call complete_task.',
].join('\n');

export type CompletionRequirements = {
  expectedArtifacts: string[];
  acceptanceCriteria: string[];
  verificationCommands: string[];
  verificationArgv?: string[][];
  verificationSkipPolicy?: VerificationSkipPolicy;
};

export interface AgentRuntime {
  readonly runtimeKind: 'pi-agent' | 'stub';
  createSession(manifest: AgentManifest, project?: ProjectIntelligence): Promise<string>;
  executeTask(sessionId: string, instruction: string): Promise<AgentRunResult>;
  steer(sessionId: string, text: string): Promise<void>;
  followUp(sessionId: string, text: string): Promise<AgentRunResult>;
  cancel(sessionId: string): Promise<void>;
  subscribe(sessionId: string, listener: (event: AgentEvent) => void): () => void;
  compact(sessionId: string): Promise<CompactState>;
  fork(sessionId: string): Promise<string>;
  destroy(sessionId: string): Promise<void>;
  handoff(sessionId: string): Promise<AgentHandoff>;
}

type Session = {
  id: string;
  manifest: AgentManifest;
  project?: ProjectIntelligence;
  root: string;
  baseline: Map<string, string>;
  messages: AgentModelMessage[];
  ledger: CompactState;
  listeners: Set<(event: AgentEvent) => void>;
  abort: AbortController;
  budget: ModelBudgetTracker;
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'destroyed';
  steerQueue: string[];
  compactionBytes: number;
  runtimeStatus: RuntimeStatus;
  outputTokenBudget: number;
  outputDecision: OutputBudgetDecision;
  completion?: CompletionRequirements;
  verification: VerificationRecord[];
  worktreeGeneration: number;
  completionRejectionReasons: string[];
  staleInvalidations: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  filesRead: string[];
  promptSections: PromptSectionReport[];
  iterationsUsed: number;
  finishReasons: string[];
  lengthTruncations: number;
  completionToolCalls: number;
  completionRejections: number;
  startedAt: number;
  progressCounts: Map<string, number>;
  repeatedActionFingerprints: string[];
  progressObservations: ProgressObservation[];
  compactions: CompactionObservation[];
  cachedTokens: number;
  notify?: (event: RuntimeActivityEvent) => void;
};

const EMPTY_PROJECT: ProjectIntelligence = { repositoryMap: {}, currentArchitecture: '', desiredArchitecture: '', userConstraints: [], runtimeManifest: '', apiMap: [], dbSchemaSummary: '', symbolSummaries: [], recentChanges: [], task: '', acceptance: [], logs: [], fileBodies: {} };

export function createStubAgentRuntime(): AgentRuntime {
  const sessions = new Map<string, { manifest: AgentManifest; listeners: Set<(event: AgentEvent) => void>; status: Session['status']; ledger: CompactState }>();
  const emit = (session: { listeners: Set<(event: AgentEvent) => void> }, event: AgentEvent) => { for (const listener of session.listeners) listener(event); };
  const requireSession = (id: string) => {
    const session = sessions.get(id);
    if (!session || session.status === 'destroyed') throw new Error('Agent session is not active');
    return session;
  };
  return {
    runtimeKind: 'stub',
    async createSession(manifest) {
      const valid = validateManifest(manifest);
      const id = randomUUID();
      sessions.set(id, { manifest: valid, listeners: new Set(), status: 'idle', ledger: ledgerFrom(valid, valid.taskId) });
      return id;
    },
    async executeTask(sessionId, instruction) {
      const session = requireSession(sessionId);
      session.status = 'running';
      emit(session, { type: 'AGENT_STARTED', sessionId, taskId: session.manifest.taskId });
      emit(session, { type: 'MESSAGE_DELTA', sessionId, text: 'Stub runtime acknowledged the task without a provider call.' });
      session.ledger.objective = instruction;
      session.ledger.next_step = instruction;
      session.status = 'completed';
      emit(session, { type: 'AGENT_COMPLETED', sessionId, text: 'acknowledged' });
      return { status: 'completed', text: 'acknowledged' };
    },
    async steer(sessionId, text) {
      const session = requireSession(sessionId);
      if (!text || text.length > 4000) throw new Error('Invalid steer message');
      session.ledger.next_step = text;
    },
    async followUp(sessionId, text) { return this.executeTask(sessionId, text); },
    async cancel(sessionId) {
      const session = requireSession(sessionId);
      session.status = 'cancelled';
      emit(session, { type: 'AGENT_CANCELLED', sessionId });
    },
    subscribe(sessionId, listener) {
      const session = requireSession(sessionId);
      session.listeners.add(listener);
      return () => session.listeners.delete(listener);
    },
    async compact(sessionId) { return validateCompact(requireSession(sessionId).ledger); },
    async fork(sessionId) {
      const session = requireSession(sessionId);
      const id = randomUUID();
      sessions.set(id, { manifest: { ...session.manifest, taskId: `${session.manifest.taskId}-fork`.slice(0, 80) }, listeners: new Set(), status: 'idle', ledger: { ...session.ledger, files_changed: [...session.ledger.files_changed], tests_run: [...session.ledger.tests_run] } });
      return id;
    },
    async destroy(sessionId) {
      const session = requireSession(sessionId);
      session.status = 'destroyed';
    },
    async handoff(sessionId) {
      const session = requireSession(sessionId);
      return createHandoff({ sessionId, role: session.manifest.role, skills: session.manifest.skills, readPaths: session.manifest.readPaths, writePaths: session.manifest.writePaths, compact: session.ledger });
    },
  };
}

export function createPiAgentRuntime(deps: { model: AgentModel; killSwitch?: KillSwitchController; sessionLimit?: number; compactionBytes?: number; outputTokenBudget?: number; providerMaxOutputTokens?: number | null; completion?: CompletionRequirements; onPrompt?: (meta: { sections: PromptSectionReport[]; skills?: SkillPromptReport }) => void; onActivity?: (event: RuntimeActivityEvent) => void; runtimeStatus?: (manifest: AgentManifest) => RuntimeStatus; signal?: AbortSignal }): AgentRuntime {
  const sessions = new Map<string, Session>();
  const limit = deps.sessionLimit ?? 4;
  const emit = (session: Session, event: AgentEvent) => { for (const listener of session.listeners) listener(event); };
  const requireSession = (id: string) => {
    const session = sessions.get(id);
    if (!session || session.status === 'destroyed') throw new Error('Agent session is not active');
    return session;
  };
  const runtime: AgentRuntime = {
    runtimeKind: 'pi-agent',
    async createSession(manifest, project) {
      const active = [...sessions.values()].filter(session => session.status !== 'destroyed').length;
      if (active >= limit) throw new GovernanceError('CONCURRENT_AGENTS_EXCEEDED', 'Agent session limit reached');
      const valid = validateManifest(manifest);
      const root = await openWorktree(valid.worktreeRoot);
      const id = randomUUID();
      const session: Session = {
        id, manifest: { ...valid, worktreeRoot: root }, project, root, baseline: await snapshotWorktree(root), messages: [],
        ledger: ledgerFrom(valid, project?.task || valid.taskId, project), listeners: new Set(), abort: new AbortController(),
        budget: new ModelBudgetTracker({ taskId: valid.taskId, maxTokens: valid.tokenBudget, maxToolCalls: valid.toolBudget }),
        status: 'idle', steerQueue: [], compactionBytes: deps.compactionBytes ?? 24_000,
        runtimeStatus: deps.runtimeStatus?.(valid) ?? { revision: valid.revision, services: [] },
        outputTokenBudget: deps.outputTokenBudget ?? 4096,
        outputDecision: resolveOutputBudget({
          taskRequested: deps.outputTokenBudget,
          providerMax: deps.providerMaxOutputTokens,
          unknownProviderPolicy: 'defer',
        }),
        completion: deps.completion,
        verification: buildVerificationRecords(deps.completion),
        worktreeGeneration: 0,
        completionRejectionReasons: [],
        staleInvalidations: 0,
        modelCalls: 0, inputTokens: 0, outputTokens: 0, toolCallCount: 0, filesRead: [], promptSections: [],
        iterationsUsed: 0, finishReasons: [], lengthTruncations: 0, completionToolCalls: 0, completionRejections: 0, startedAt: Date.now(),
        progressCounts: new Map(), repeatedActionFingerprints: [], progressObservations: [], compactions: [], cachedTokens: 0,
        notify: deps.onActivity,
      };
      sessions.set(id, session);
      deps.killSwitch?.registerTask(valid.scope, id, session.abort);
      return id;
    },
    async executeTask(sessionId, instruction) {
      const session = requireSession(sessionId);
      if (session.status === 'running') throw new Error('Agent session is already running');
      session.status = 'running';
      session.abort = new AbortController();
      linkExternalAbort(deps.signal, session.abort);
      deps.killSwitch?.registerTask(session.manifest.scope, sessionId, session.abort);
      session.ledger.objective ||= instruction;
      session.ledger.next_step = instruction;
      const context = renderContext(selectContext({ ...EMPTY_PROJECT, ...session.project, task: instruction }, session.manifest.readPaths));
      session.messages.push({ role: 'user', content: instruction });
      emit(session, { type: 'AGENT_STARTED', sessionId, taskId: session.manifest.taskId });
      const started = Date.now();
      session.startedAt = started;
      try {
        // One iteration is one model turn. Tool calls in that turn use the tool
        // budget and do not each become another iteration.
        for (let iteration = 0; iteration < session.manifest.maxIterations; iteration += 1) {
          if (session.abort.signal.aborted || deps.killSwitch?.isTaskCancelled(sessionId)) return finish(session, 'cancelled', 'AGENT_CANCELLED', 'cancelled');
          if (Date.now() - started > session.manifest.timeoutMs) return finish(session, 'failed', 'TIMEOUT', 'Agent timed out');
          while (session.steerQueue.length) session.messages.push({ role: 'user', content: session.steerQueue.shift()! });
          if (JSON.stringify(session.messages).length > session.compactionBytes) {
            const before = JSON.stringify(session.messages).length;
            session.messages = [{ role: 'user', content: renderCompact(session.ledger) }];
            session.compactions.push({ turn: session.iterationsUsed, before, after: session.messages[0]?.content.length ?? 0, ledgerVersion: session.ledger.files_changed.length });
          }
          session.budget.assertWithinBudget();
          const remaining = Math.max(1, session.manifest.timeoutMs - (Date.now() - started));
          let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; session.abort.abort(); }, remaining);
          let turn;
          try {
            const skillQuery = skillQueryFor(session);
            const skillReport = session.manifest.skills.length ? await skillPromptReport(session.manifest.skills, 20_000, skillQuery) : undefined;
            const prompt = composeSystemPrompt({
              role: session.manifest.role,
              tools: session.manifest.allowedTools,
              readPaths: session.manifest.readPaths,
              writePaths: session.manifest.writePaths,
              task: session.ledger.objective,
              acceptance: session.ledger.acceptance,
              constraints: session.ledger.build_constraints.length ? session.ledger.build_constraints : session.ledger.user_constraints,
              architecture: session.project?.desiredArchitecture || session.ledger.architectural_decisions.join('\n'),
              skills: skillReport?.text ?? '',
              verification: session.project?.verificationCommands ?? [],
              repositoryContext: context,
              history: session.ledger.implementation_state,
            });
            session.promptSections = prompt.sections;
            deps.onPrompt?.({ sections: prompt.sections, skills: skillReport });
            session.notify?.({ kind: 'model' });
            turn = await deps.model.complete({
              model: session.manifest.model,
              messages: [{ role: 'system', content: prompt.text }, ...session.messages],
              signal: session.abort.signal,
              timeoutMs: remaining,
              maxTokens: session.outputDecision.effectiveOutputTokens,
              tools: toolDefinitions(session.manifest.allowedTools),
              onDelta: text => emit(session, { type: 'MESSAGE_DELTA', sessionId, text }),
              onAttempt: (attempt, limit) => { if (attempt > 1) session.notify?.({ kind: 'retry', attempt, attemptLimit: limit }); },
            });
            session.notify?.({ kind: 'model_done' });
          } catch (error) {
            if (timedOut) return finish(session, 'failed', 'TIMEOUT', 'Agent timed out');
            throw error;
          } finally { clearTimeout(timer); }
          if (timedOut) return finish(session, 'failed', 'TIMEOUT', 'Agent timed out');
          session.iterationsUsed += 1;
          session.modelCalls += 1;
          session.inputTokens += turn.usage.inputTokens;
          session.outputTokens += turn.usage.outputTokens;
          session.cachedTokens += turn.usage.cachedTokens ?? 0;
          session.toolCallCount += turn.toolCalls.length;
          session.budget.recordInvocation({ model: session.manifest.model, input_tokens: turn.usage.inputTokens, output_tokens: turn.usage.outputTokens, cached_tokens: turn.usage.cachedTokens, latency_ms: 0, task_id: session.manifest.taskId, tool_call_count: turn.toolCalls.length, timestamp: Date.now() });
          const normalized = normalizeFinishReason(turn.finishReason);
          const observedReason = (normalized === 'stop' || normalized === 'unknown') && turn.toolCalls.length
            ? 'tool_calls'
            : normalized === 'unknown' ? 'stop' : normalized;
          session.finishReasons.push(observedReason);
          if (session.budget.totalTokens > session.manifest.tokenBudget) return finish(session, 'failed', 'TOKEN_BUDGET_EXCEEDED', 'Agent token budget exhausted');
          if (turn.toolCalls.length && session.budget.totalToolCalls > session.manifest.toolBudget) return finish(session, 'failed', 'TOOL_CALL_LIMIT_EXCEEDED', 'Agent tool budget exhausted');
          if (observedReason === 'content_filter') return finish(session, 'failed', 'CONTENT_FILTER', 'Model output was stopped by a content filter');
          if (observedReason === 'error') return finish(session, 'failed', 'MODEL_ERROR', turn.text || 'Model provider failed');
          const truncated = observedReason === 'length';
          if (truncated) session.lengthTruncations += 1;
          if (turn.text) session.messages.push({ role: 'assistant', content: turn.text });
          const workCalls = turn.toolCalls.filter(call => call.name !== 'complete_task');
          const completionCalls = truncated ? [] : turn.toolCalls.filter(call => call.name === 'complete_task');
          for (const call of workCalls) {
            const progress = await runToolCall(session, call, emit);
            if (progress === 'stop') return finish(session, 'failed', 'AGENT_NON_PROGRESS', 'Repeated the same action without changing the task.');
          }
          if (truncated) {
            for (const call of turn.toolCalls.filter(call => call.name === 'complete_task')) {
              session.completionToolCalls += 1;
              session.completionRejections += 1;
              session.completionRejectionReasons.push('truncated_completion');
              session.messages.push({
                role: 'tool',
                content: JSON.stringify({ ok: false, code: 'COMPLETION_REJECTED', message: 'The completion call was cut off by the output limit. Continue the task and call complete_task again after the work is finished.' }),
                toolCallId: call.id,
              });
            }
            session.messages.push({ role: 'user', content: LENGTH_CONTINUATION_MESSAGE });
            continue;
          }
          let completionSummary: string | null = null;
          for (const call of completionCalls) {
            session.completionToolCalls += 1;
            emit(session, { type: 'TOOL_STARTED', sessionId, tool: call.name, risk: 'READ' });
            const verdict = await evaluateCompletion(session, call.arguments);
            if (verdict.ok) {
              completionSummary = verdict.summary;
              emit(session, { type: 'TOOL_COMPLETED', sessionId, tool: call.name, risk: 'READ', status: 'ok' });
            } else {
              session.completionRejections += 1;
              session.completionRejectionReasons.push(verdict.reason);
              session.messages.push({ role: 'tool', content: JSON.stringify(verdict.body), toolCallId: call.id });
              emit(session, { type: 'TOOL_COMPLETED', sessionId, tool: call.name, risk: 'READ', status: 'ok' });
              const progress = applyProgress(session, call.name, call.arguments, verdict.reason, session.worktreeGeneration, false);
              if (progress === 'stop') return finish(session, 'failed', 'AGENT_NON_PROGRESS', 'Repeated the same action without changing the task.');
              if (verdict.terminal) return finish(session, 'failed', verdict.code, verdict.message);
            }
          }
          if (completionSummary) return finish(session, 'completed', 'AGENT_COMPLETED', completionSummary);
          if (!workCalls.length && !completionCalls.length) session.messages.push({ role: 'user', content: COMPLETION_NUDGE_MESSAGE });
        }
        return finish(session, 'failed', 'ITERATION_LIMIT', 'Agent iteration limit reached');
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'CANCELLED' || session.abort.signal.aborted) return finish(session, 'cancelled', 'AGENT_CANCELLED', 'cancelled');
        const failure = error instanceof GovernanceError ? error.code : code || 'MODEL_ERROR';
        const message = error instanceof Error && error.message ? error.message : failure;
        return finish(session, 'failed', failure, message.slice(0, 500));
      }
    },
    async steer(sessionId, text) {
      const session = requireSession(sessionId);
      if (typeof text !== 'string' || !text || text.length > 4000) throw new Error('Invalid steer message');
      session.steerQueue.push(text);
      session.ledger.user_constraints = [...session.ledger.user_constraints, text].slice(-12);
      session.ledger.build_constraints = [...session.ledger.build_constraints, text].slice(-12);
    },
    async followUp(sessionId, text) {
      const session = requireSession(sessionId);
      if (session.status === 'running') throw new Error('Agent session is already running');
      return runtime.executeTask(sessionId, text);
    },
    async cancel(sessionId) {
      const session = requireSession(sessionId);
      session.abort.abort();
      deps.killSwitch?.cancelAgentTask(session.manifest.scope.owner_user_id, session.manifest.scope, sessionId);
      if (session.status === 'running') return;
      session.status = 'cancelled';
      emit(session, { type: 'AGENT_CANCELLED', sessionId });
    },
    subscribe(sessionId, listener) {
      const session = requireSession(sessionId);
      session.listeners.add(listener);
      return () => session.listeners.delete(listener);
    },
    async compact(sessionId) {
      const session = requireSession(sessionId);
      const compact = validateCompact(session.ledger);
      session.messages = [{ role: 'user', content: renderCompact(compact) }];
      return compact;
    },
    async fork(sessionId) {
      const session = requireSession(sessionId);
      const compact = await runtime.compact(sessionId);
      const forkedManifest = { ...session.manifest, taskId: `${session.manifest.taskId}-fork`.slice(0, 80) };
      const id = await runtime.createSession(forkedManifest, session.project);
      const child = requireSession(id);
      child.ledger = { ...compact, files_changed: [...compact.files_changed], tests_run: [...compact.tests_run], architectural_decisions: [...compact.architectural_decisions], user_constraints: [...compact.user_constraints], unresolved_errors: [...compact.unresolved_errors], acceptance: [...compact.acceptance], active_skills: [...compact.active_skills], build_constraints: [...compact.build_constraints], verification_failures: [...compact.verification_failures] };
      child.messages = [{ role: 'user', content: handoffInstruction(createHandoff({ sessionId, role: session.manifest.role, skills: session.manifest.skills, readPaths: session.manifest.readPaths, writePaths: session.manifest.writePaths, compact })) }];
      child.baseline = new Map(session.baseline);
      return id;
    },
    async destroy(sessionId) {
      const session = requireSession(sessionId);
      session.abort.abort();
      session.status = 'destroyed';
    },
    async handoff(sessionId) {
      const session = requireSession(sessionId);
      return createHandoff({ sessionId, role: session.manifest.role, skills: session.manifest.skills, readPaths: session.manifest.readPaths, writePaths: session.manifest.writePaths, compact: await runtime.compact(sessionId) });
    },
  };
  return runtime;
}

export async function resumeFromHandoff(runtime: AgentRuntime, manifest: AgentManifest, handoff: AgentHandoff): Promise<AgentRunResult> {
  if (handoff.schema_version !== 1 || handoff.revision !== manifest.revision) throw new Error('Handoff does not match the session revision');
  if (handoff.read_paths.some(path => !manifest.readPaths.includes(path)) || handoff.write_paths.some(path => !manifest.writePaths.includes(path))) throw new Error('Handoff cannot widen agent permissions');
  const skills = manifest.skills.length ? [...manifest.skills] : [...handoff.skills];
  const id = await runtime.createSession({ ...manifest, skills });
  return runtime.executeTask(id, handoffInstruction(handoff, skills));
}

export function assertProductionRuntime(runtime: AgentRuntime): void {
  if (runtime.runtimeKind !== 'pi-agent') throw new Error('Production builds cannot use the stub agent runtime');
}

function linkExternalAbort(signal: AbortSignal | undefined, abort: AbortController) {
  if (!signal) return;
  const stop = () => { if (!abort.signal.aborted) abort.abort(); };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
}

export function createProductionAgentRuntime(deps: { model?: AgentModel | null; killSwitch?: KillSwitchController; sessionLimit?: number; compactionBytes?: number; outputTokenBudget?: number; providerMaxOutputTokens?: number | null; completion?: CompletionRequirements; onPrompt?: (meta: { sections: PromptSectionReport[]; skills?: SkillPromptReport }) => void; onActivity?: (event: RuntimeActivityEvent) => void; runtimeStatus?: (manifest: AgentManifest) => RuntimeStatus; signal?: AbortSignal }): AgentRuntime {
  if (!deps.model) throw new Error('Production build requires the skill-capable agent runtime');
  const runtime = createPiAgentRuntime({ ...deps, model: deps.model });
  assertProductionRuntime(runtime);
  return runtime;
}

function finish(session: Session, status: 'completed' | 'failed' | 'cancelled', code: string, text: string): AgentRunResult {
  session.status = status;
  session.ledger.next_step = status === 'completed' ? 'await next instruction' : session.ledger.next_step;
  const event: AgentEvent = status === 'completed' ? { type: 'AGENT_COMPLETED', sessionId: session.id, text } : status === 'cancelled' ? { type: 'AGENT_CANCELLED', sessionId: session.id } : { type: 'AGENT_FAILED', sessionId: session.id, code };
  for (const listener of session.listeners) listener(event);
  const totalTokens = session.inputTokens + session.outputTokens;
  const budget: AgentBudgetTrace = {
    requestedOutputTokens: session.outputDecision.requestedOutputTokens,
    providerMaxOutputTokens: session.outputDecision.providerMaxOutputTokens,
    internalMaxOutputTokens: session.outputDecision.internalMaxOutputTokens,
    effectiveOutputTokens: session.outputDecision.effectiveOutputTokens,
    capSource: session.outputDecision.capSource,
    maxIterations: session.manifest.maxIterations,
    iterationsUsed: session.iterationsUsed,
    toolBudget: session.manifest.toolBudget,
    toolCallsUsed: session.toolCallCount,
    taskTokenBudget: session.manifest.tokenBudget,
    inputTokens: session.inputTokens,
    outputTokens: session.outputTokens,
    totalTokens,
    remainingTokens: Math.max(0, session.manifest.tokenBudget - totalTokens),
    timeoutMs: session.manifest.timeoutMs,
    durationMs: Math.max(0, Date.now() - session.startedAt),
    finishReasonsSeen: [...session.finishReasons],
    lengthTruncations: session.lengthTruncations,
    completionToolCalls: session.completionToolCalls,
    completionRejections: session.completionRejections,
  };
  return {
    status,
    text,
    code: status === 'completed' ? undefined : code,
    verification: verificationTrace(session.verification),
    completionRejectionReasons: [...session.completionRejectionReasons],
    staleInvalidations: session.staleInvalidations,
    repeatedActionFingerprints: [...session.repeatedActionFingerprints],
    progressObservations: session.progressObservations.slice(-40),
    compactions: [...session.compactions],
    usage: {
      modelCalls: session.modelCalls,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      cachedTokens: session.cachedTokens,
      toolCalls: session.toolCallCount,
      filesRead: [...session.filesRead],
      filesChanged: [...session.ledger.files_changed],
    },
    budget,
  };
}

function skillQueryFor(session: Session): SkillSelectionQuery {
  const architecture = [session.project?.currentArchitecture, session.project?.desiredArchitecture].filter((item): item is string => Boolean(item));
  return {
    objective: session.ledger.objective,
    specialist: session.manifest.role,
    architecture: [...new Set(architecture)].join('\n'),
    failure: [...session.ledger.verification_failures, ...session.ledger.unresolved_errors].join('\n'),
    acceptance: session.ledger.acceptance,
  };
}

function ledgerFrom(manifest: AgentManifest, objective: string, project?: ProjectIntelligence): CompactState {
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
  };
}

function toolDefinitions(tools: readonly AgentToolName[]): ChatTool[] {
  const schemas: Record<AgentToolName, ChatTool> = {
    read: { name: 'read', description: 'Read a text file inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    grep: { name: 'grep', description: 'Search file contents inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' }, query: { type: 'string' } }, required: ['query'] } },
    find: { name: 'find', description: 'Find file names inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' }, query: { type: 'string' } }, required: ['query'] } },
    list: { name: 'list', description: 'List a directory inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    edit: { name: 'edit', description: 'Replace one exact text span inside the write boundary.', parameters: { type: 'object', properties: { path: { type: 'string' }, old: { type: 'string' }, replacement: { type: 'string' } }, required: ['path', 'old', 'replacement'] } },
    write: { name: 'write', description: 'Write a text file inside the write boundary. Missing parent directories inside that boundary are created.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    git_diff: { name: 'git_diff', description: 'Show the worktree diff against the task baseline.', parameters: { type: 'object', properties: {} } },
    shell: { name: 'shell', description: 'Run node --test on one file inside the read boundary.', parameters: { type: 'object', properties: { argv: { type: 'array', items: { type: 'string' } } }, required: ['argv'] } },
    runtime_status: { name: 'runtime_status', description: 'Read the observed runtime revision and service states.', parameters: { type: 'object', properties: {} } },
  };
  const completion: ChatTool = {
    name: 'complete_task',
    description: 'Signal that this task is finished. Does not modify files. The runtime accepts it only when required artifacts exist and required verification has actually run and passed. Pending verification is not a pass.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        verificationEvidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['summary', 'verificationEvidence'],
    },
  };
  return [...tools.map(tool => schemas[tool]), completion];
}

async function runToolCall(session: Session, call: AgentToolCall, emit: (session: Session, event: AgentEvent) => void): Promise<ProgressDecision> {
  const target = toolTarget(call.arguments);
  session.notify?.({ kind: 'tool', tool: call.name, target });
  emit(session, { type: 'TOOL_STARTED', sessionId: session.id, tool: call.name, risk: call.name === 'shell' ? 'DESTRUCTIVE' : 'READ' });
  const generation = session.worktreeGeneration;
  try {
    const result = await executeTool(session.manifest, session.root, session.baseline, call.name, call.arguments, session.abort.signal, () => session.runtimeStatus);
    if (result.changed) {
      session.ledger.files_changed = [...new Set([...session.ledger.files_changed, result.changed])];
      session.ledger.implementation_state = session.ledger.files_changed.join(', ');
      session.worktreeGeneration += 1;
      session.staleInvalidations += syncVerificationFreshness(session.verification, worktreeRevision(session.worktreeGeneration));
      emit(session, { type: 'FILE_CHANGED', sessionId: session.id, path: result.changed });
      session.notify?.({ kind: 'file', tool: call.name, target: result.changed });
    }
    if ((call.name === 'read' || call.name === 'grep' || call.name === 'find' || call.name === 'list') && typeof call.arguments.path === 'string' && call.arguments.path) {
      session.filesRead = [...new Set([...session.filesRead, call.arguments.path])];
    }
    if (result.test) {
      session.ledger.tests_run = [...session.ledger.tests_run, result.test].slice(-20);
      const failure = `${result.test.command} failed`;
      if (result.test.status === 'failed') {
        session.ledger.unresolved_errors = [...session.ledger.unresolved_errors, failure].slice(-20);
      } else {
        session.ledger.unresolved_errors = session.ledger.unresolved_errors.filter(item => item !== failure);
      }
      session.ledger.verification_failures = [...session.ledger.unresolved_errors];
    }
    if (call.name === 'runtime_status') session.ledger.runtime_status = result.text.slice(0, 500);
    session.messages.push({ role: 'tool', content: result.text, toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: result.risk, status: 'ok' });
    return applyProgress(session, call.name, call.arguments, 'ok', generation, Boolean(result.changed));
  } catch (error) {
    if (session.abort.signal.aborted) throw error;
    const policy = error instanceof AgentPolicyError;
    const content = recoverableToolResult(error);
    session.messages.push({ role: 'tool', content, toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: policy ? error.risk : 'READ', status: policy ? 'DENIED_BY_POLICY' : 'ok' });
    return applyProgress(session, call.name, call.arguments, resultCodeFrom(content), generation, false);
  }
}

type ProgressDecision = 'continue' | 'warn' | 'recover' | 'stop';

function applyProgress(session: Session, tool: string, args: Record<string, unknown>, resultCode: string, generation: number, changed: boolean): ProgressDecision {
  const decision = observeProgress(session, tool, args, resultCode, generation, changed);
  const successfulRead = isSuccessfulRead(tool, resultCode, changed);
  if (decision === 'warn') session.messages.push({ role: 'user', content: successfulRead ? NON_PROGRESS_READ_WARNING : NON_PROGRESS_WARNING });
  if (decision === 'recover') session.messages.push({ role: 'user', content: NON_PROGRESS_RECOVERY });
  return decision;
}

function observeProgress(session: Session, tool: string, args: Record<string, unknown>, resultCode: string, generation: number, changed: boolean): ProgressDecision {
  const fingerprint = actionFingerprint(tool, args, resultCode, generation, changed, verificationSignature(session));
  const count = (session.progressCounts.get(fingerprint) ?? 0) + 1;
  session.progressCounts.set(fingerprint, count);
  if (count >= NON_PROGRESS_POLICY.warnAt && !session.repeatedActionFingerprints.includes(fingerprint)) session.repeatedActionFingerprints.push(fingerprint);
  session.progressObservations.push({
    turn: session.iterationsUsed,
    tool,
    target: toolTarget(args),
    result: resultCode.slice(0, 80),
    worktreeGeneration: generation,
    verificationState: verificationSignature(session).slice(0, 200),
    compacted: session.compactions.length > 0,
    toolResultChars: resultCode.length,
  });
  if (session.progressObservations.length > 80) session.progressObservations.splice(0, session.progressObservations.length - 80);
  if (changed) return 'continue';
  if (count >= NON_PROGRESS_POLICY.stopAt) return 'stop';
  if (count === NON_PROGRESS_POLICY.recoverAt) return 'recover';
  if (count === NON_PROGRESS_POLICY.warnAt) return 'warn';
  return 'continue';
}

function isSuccessfulRead(tool: string, resultCode: string, changed: boolean): boolean {
  return !changed && resultCode === 'ok' && (tool === 'read' || tool === 'grep' || tool === 'find' || tool === 'list');
}

function actionFingerprint(tool: string, args: Record<string, unknown>, resultCode: string, generation: number, changed: boolean, verification: string): string {
  return [tool, hashText(JSON.stringify(normalizeArgs(args))), resultCode, String(generation), changed ? 'changed' : 'unchanged', hashText(verification)].join('|');
}

function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    const value = args[key];
    normalized[key] = typeof value === 'string' && value.length > 160 ? `hash:${hashText(value)}` : value;
  }
  return normalized;
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function verificationSignature(session: Session): string {
  return session.verification.map(record => `${record.command.join(' ')}:${record.state}:${record.revision ?? ''}`).join(';');
}

function resultCodeFrom(text: string): string {
  try {
    const parsed = JSON.parse(text) as { code?: unknown };
    return typeof parsed.code === 'string' ? parsed.code : 'COMMAND_FAILED';
  } catch {
    return 'COMMAND_FAILED';
  }
}

function toolTarget(args: Record<string, unknown>): string | null {
  const raw = typeof args.path === 'string' ? args.path : typeof args.file === 'string' ? args.file : null;
  return projectRelativePath(raw);
}

function recoverableToolResult(error: unknown): string {
  if (error instanceof AgentPolicyError) {
    const code = error.risk === 'WRITE' ? 'WRITE_DENIED' : error.risk === 'DESTRUCTIVE' || error.risk === 'EXTERNAL' ? 'COMMAND_FAILED' : 'READ_DENIED';
    return JSON.stringify({ ok: false, code, message: `DENIED_BY_POLICY ${error.message}` });
  }
  if (error instanceof ToolResultError) return JSON.stringify({ ok: false, code: error.code, message: error.message });
  const message = error instanceof Error && error.message ? error.message : 'Tool failed';
  return JSON.stringify({ ok: false, code: 'COMMAND_FAILED', message });
}

type CompletionVerdict =
  | { ok: true; summary: string }
  | { ok: false; code: string; reason: string; message: string; terminal?: boolean; body: Record<string, unknown> };

function rejectCompletion(code: string, reason: string, message: string, body?: Record<string, unknown>, terminal = false): CompletionVerdict {
  return { ok: false, code, reason, message, terminal, body: body ?? { ok: false, code, message } };
}

async function evaluateCompletion(session: Session, args: Record<string, unknown>): Promise<CompletionVerdict> {
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  const rawEvidence = Array.isArray(args.verificationEvidence) ? args.verificationEvidence : Array.isArray(args.verification) ? args.verification : [];
  const evidence = rawEvidence.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  if (!summary || summary.length > 2_000) return rejectCompletion('COMPLETION_REJECTED', 'invalid_completion', 'complete_task requires a summary of the finished work');
  if (!evidence.length) return rejectCompletion('COMPLETION_REJECTED', 'invalid_completion', 'complete_task requires verification evidence');
  const missing: string[] = [];
  for (const relative of session.completion?.expectedArtifacts ?? []) {
    if (!(await artifactExists(session.root, relative))) missing.push(relative);
  }
  if (missing.length) return rejectCompletion('COMPLETION_REJECTED', 'missing_artifact', `${missing.join(', ')} does not exist`);
  const generation = worktreeRevision(session.worktreeGeneration);
  session.staleInvalidations += syncVerificationFreshness(session.verification, generation);
  const unavailable = await runPendingVerification(session, generation);
  syncLedgerVerification(session);
  if (unavailable) {
    const record = session.verification.find(item => item.state === 'failed' && item.exitCode == null);
    return rejectCompletion('VERIFICATION_UNAVAILABLE', 'verification_unavailable', unavailable, {
      ok: false,
      code: 'VERIFICATION_UNAVAILABLE',
      message: unavailable,
      verification: {
        command: record?.command ?? [],
        exitCode: null,
        summary: boundedVerificationSummary(record?.summary || unavailable),
      },
    }, true);
  }
  const blocked = verificationBlockReason(session.verification, generation);
  if (blocked === 'failed') return rejectCompletion('VERIFICATION_FAILED', 'failed_verification', 'Required verification failed', verificationFailureBody(session.verification));
  if (blocked === 'pending' || blocked === 'running') return rejectCompletion('COMPLETION_REJECTED', 'pending_verification', 'Required verification has not run');
  if (blocked === 'stale') return rejectCompletion('COMPLETION_REJECTED', 'stale_verification', 'Required verification is stale and must run again');
  if (blocked === 'skipped') return rejectCompletion('VERIFICATION_UNAVAILABLE', 'verification_unavailable', 'Required verification was skipped without an allowed reason', undefined, true);
  if (session.ledger.unresolved_errors.length) {
    return rejectCompletion('COMPLETION_REJECTED', 'failed_verification', `verification is still failing: ${session.ledger.unresolved_errors.slice(0, 5).join('; ')}`);
  }
  return { ok: true, summary };
}

async function runPendingVerification(session: Session, generation: string): Promise<string | null> {
  for (const record of session.verification) {
    if (record.state !== 'pending') continue;
    session.notify?.({ kind: 'verification', verification: 'running' });
    const startedMs = Date.now();
    beginVerificationRun(record);
    let result;
    try {
      result = await runAllowlistedVerification(session.root, record.command, session.abort.signal);
    } catch (error) {
      if (session.abort.signal.aborted) throw error;
      result = { disposition: 'unavailable' as const, ok: false, exitCode: null, summary: error instanceof Error ? error.message : 'Verification command failed to start' };
    }
    if (result.disposition === 'unavailable') {
      if (record.skipAllowed) {
        const reason = isBrowserVerificationCommand(record.command) ? BROWSER_VERIFICATION_SKIP_REASON : UNAVAILABLE_VERIFICATION_SKIP_REASON;
        finishVerificationSkip(record, reason, generation);
        session.ledger.tests_run = [...session.ledger.tests_run, { command: record.command.join(' '), status: 'skipped' }].slice(-20);
        continue;
      }
      finishVerificationRun(record, { ok: false, exitCode: null, summary: result.summary }, generation, startedMs);
      return result.summary || 'Required verification could not run';
    }
    finishVerificationRun(record, result, generation, startedMs);
    session.notify?.({ kind: 'verification', verification: result.ok ? 'passed' : 'failed' });
    session.ledger.tests_run = [...session.ledger.tests_run, { command: record.command.join(' '), status: result.ok ? 'passed' : 'failed' }].slice(-20);
  }
  return null;
}

function syncLedgerVerification(session: Session): void {
  const failed = session.verification.filter(record => record.state === 'failed').map(record => `${record.command.join(' ')} failed`);
  session.ledger.verification_failures = [...failed, ...session.ledger.unresolved_errors].slice(-20);
}

async function artifactExists(root: string, relative: string): Promise<boolean> {
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\')) return false;
  try {
    const info = await stat(path.join(root, ...relative.split('/')));
    return info.isFile();
  } catch {
    return false;
  }
}
