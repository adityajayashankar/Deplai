import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentModel } from '../agent-model';
import { wrapUntrusted } from '../agent-os/context/assembler';
import { createGatewayPiProvider, gatewayPiModel, DEPLAI_PI_PROVIDER } from '../pi-gateway-provider';
import { piResourceLoader } from '../pi-resources';
import { runCommand, type CommandOptions } from '../workspace-tools/command';
import { WORKSPACE_TOOL_DEFINITIONS, WorkspaceTools } from '../workspace-tools/index';
import type { WorkerCheckResult, WorkerJob, WorkerOutbound, WorkerResult } from './protocol';

/**
 * One coding task inside the sandboxed worker: a Pi AgentSession with Deplai's multi-file
 * workspace tools, followed by the task checks, followed by bounded in-session repair.
 * Pi drives turns; Deplai owns the tool allowlist, budgets, checks and the terminal result.
 */

export const COMPLETE_TOOL = 'complete_task';
export const REPORT_TOOL = 'report_verification_issue';
const MAX_LENGTH_CONTINUATIONS = 3;
const MAX_IDLE_REPAIRS = 2;
const READ_ONLY_TOOLS = new Set(['project_tree', 'search_files', 'read_files']);
export const READ_NUDGE = 8;
export const READ_LIMIT = 16;
const PI_TRANSPORT_RETRY = { enabled: true, maxRetries: 2, baseDelayMs: 1_000 };

type PiModules = {
  ai: typeof import('@earendil-works/pi-ai');
  coding: typeof import('@earendil-works/pi-coding-agent');
  typebox: typeof import('typebox');
};

export type CodingSessionOptions = {
  job: WorkerJob;
  root: string;
  model: AgentModel;
  emit: (message: WorkerOutbound) => void;
  signal: AbortSignal;
  /** Environment and executable resolution for run_command and checks. */
  command: Pick<CommandOptions, 'env' | 'resolveExecutable'>;
  loadPi?: () => Promise<PiModules>;
};

type Stop = { status: 'failed' | 'cancelled'; code: string; message: string };

type SessionState = {
  stop: Stop | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  completionSummary: string;
  verifierReport: string;
  lastStopReason: string;
  lastModelError: string;
  generation: number;
  /** Consecutive read-only tool calls since the last file change. */
  readStreak: number;
};

export async function defaultLoadPi(): Promise<PiModules> {
  const [ai, coding, typebox] = await Promise.all([import('@earendil-works/pi-ai'), import('@earendil-works/pi-coding-agent'), import('typebox')]);
  return { ai, coding, typebox };
}

export function isWorkerWritable(job: Pick<WorkerJob, 'writePaths' | 'protectedPaths'>, relative: string): boolean {
  if (job.protectedPaths.some(item => item.endsWith('/') ? relative.startsWith(item) : relative === item)) return false;
  return job.writePaths.some(prefix => prefix.endsWith('/') ? relative.startsWith(prefix) : relative === prefix);
}

export async function runCodingSession(options: CodingSessionOptions): Promise<WorkerResult> {
  const { job, root, emit } = options;
  const started = Date.now();
  const state: SessionState = { stop: null, modelCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, completionSummary: '', verifierReport: '', lastStopReason: '', lastModelError: '', generation: 0, readStreak: 0 };
  const abort = new AbortController();
  const halt = (stop: Stop) => {
    state.stop ??= stop;
    abort.abort();
    void session?.abort().catch(() => undefined);
  };
  options.signal.addEventListener('abort', () => halt({ status: 'cancelled', code: 'WORKER_CANCELLED', message: 'The coding task was cancelled.' }), { once: true });
  const timer = setTimeout(() => halt({ status: 'failed', code: 'TASK_TIMEOUT', message: `The coding task exceeded ${Math.round(job.limits.timeoutMs / 1000)}s.` }), job.limits.timeoutMs);

  const tools = new WorkspaceTools({
    policy: { root, canWrite: relative => isWorkerWritable(job, relative) },
    command: { allowlist: job.commandAllowlist, timeoutMs: 600_000, ...options.command },
    toolBudget: job.limits.toolBudget,
    onEvent: event => {
      if (event.changedPaths.length) state.generation += 1;
      emit({ t: 'event', kind: 'tool', ...event });
    },
  });
  const checks: WorkerCheckResult[] = [];
  let session: AgentSession | null = null;
  let agentDir: string | null = null;
  let repairRounds = 0;
  const finish = (status: WorkerResult['status'], code: string, summary: string): WorkerResult => ({
    status,
    code,
    summary: summary.slice(0, 4_000),
    changedPaths: tools.changedPaths,
    checks,
    usage: { modelCalls: state.modelCalls, inputTokens: state.inputTokens, outputTokens: state.outputTokens, cachedTokens: state.cachedTokens, toolCalls: job.limits.toolBudget - tools.budgetRemaining },
    repairRounds,
    durationMs: Date.now() - started,
  });

  try {
    const pi = await (options.loadPi ?? defaultLoadPi)();
    agentDir = await mkdtemp(path.join(os.tmpdir(), 'deplai-worker-pi-'));
    const piModel = gatewayPiModel(job.model, job.limits.maxOutputTokens);
    const modelRuntime = await pi.coding.ModelRuntime.create({
      authPath: path.join(agentDir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: path.join(agentDir, 'models-store.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(createGatewayPiProvider(pi.ai, options.model, {
      beforeRequest: () => {
        if (state.stop) throw Object.assign(new Error(state.stop.message), { code: state.stop.code });
        if (state.modelCalls >= job.limits.maxTurns) {
          halt({ status: 'failed', code: 'TURN_LIMIT', message: `The task used its ${job.limits.maxTurns} model turns.` });
          throw Object.assign(new Error('turn limit'), { code: 'TURN_LIMIT' });
        }
      },
      onTurn: turn => {
        state.modelCalls += 1;
        state.inputTokens += turn.usage.inputTokens;
        state.outputTokens += turn.usage.outputTokens;
        state.cachedTokens += turn.usage.cachedTokens ?? 0;
        emit({ t: 'event', kind: 'model', call: state.modelCalls, inputTokens: turn.usage.inputTokens, outputTokens: turn.usage.outputTokens });
      },
      timeoutMs: () => Math.max(5_000, job.limits.timeoutMs - (Date.now() - started)),
      maxTokens: job.limits.maxOutputTokens,
    }, [piModel]));
    const model = modelRuntime.getModel(DEPLAI_PI_PROVIDER, piModel.id) ?? piModel;
    const allowlist = [...WORKSPACE_TOOL_DEFINITIONS.map(item => item.name), COMPLETE_TOOL, REPORT_TOOL];
    const created = await pi.coding.createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: 'off',
      noTools: 'builtin',
      tools: allowlist,
      customTools: piTools(pi, tools, state, abort.signal, halt),
      resourceLoader: await piResourceLoader(pi, [], job.system),
      sessionManager: pi.coding.SessionManager.inMemory(root),
      settingsManager: pi.coding.SettingsManager.inMemory({ compaction: { enabled: false }, retry: PI_TRANSPORT_RETRY }),
    });
    session = created.session;
    const unexpected = session.getActiveToolNames().filter(name => !allowlist.includes(name));
    if (unexpected.length) return finish('failed', 'TOOL_POLICY', `Pi activated tools outside the Deplai allowlist: ${unexpected.join(', ')}`);
    session.subscribe(event => bridge(event, state, emit));

    const prompt = async (text: string) => {
      if (!session || state.stop) return;
      state.lastStopReason = '';
      state.lastModelError = '';
      await session.prompt(text);
      await session.waitForIdle();
    };

    emit({ t: 'event', kind: 'phase', phase: 'implementing' });
    await prompt(job.user);
    let continuations = 0;
    let idleRepairs = 0;
    for (;;) {
      if (state.stop) return finish(state.stop.status, state.stop.code, state.stop.message);
      if (state.lastModelError) return finish('failed', 'MODEL_ERROR', state.lastModelError);
      if (state.verifierReport) return finish('failed', 'CHECK_DISPUTED', state.verifierReport);
      if (state.lastStopReason === 'length' && continuations < MAX_LENGTH_CONTINUATIONS) {
        continuations += 1;
        await prompt('LENGTH_TRUNCATED\nYour previous response was cut off by the output limit. Continue the unfinished task without repeating completed work.');
        continue;
      }
      emit({ t: 'event', kind: 'phase', phase: 'verifying' });
      const failed = await runChecks(job, root, options, checks, emit, abort.signal);
      if (state.stop) continue;
      if (!failed) {
        emit({ t: 'event', kind: 'phase', phase: 'completed' });
        return finish('completed', 'TASK_COMPLETED', state.completionSummary || 'Task checks passed.');
      }
      if (repairRounds >= job.limits.maxRepairRounds) return finish('failed', 'CHECKS_FAILED', `${failed.command} still fails after ${repairRounds} repair rounds.\n${failed.output.slice(-2_000)}`);
      repairRounds += 1;
      emit({ t: 'event', kind: 'phase', phase: 'repairing' });
      const before = state.generation;
      await prompt(checkFailureMessage(failed, repairRounds, job.limits.maxRepairRounds));
      if (state.generation === before && !state.verifierReport && !state.stop) {
        idleRepairs += 1;
        if (idleRepairs >= MAX_IDLE_REPAIRS) return finish('failed', 'REPAIR_NO_PROGRESS', `Repair turns changed no files. Last failure: ${failed.command}`);
      } else idleRepairs = 0;
    }
  } catch (error) {
    if (state.stop) return finish(state.stop.status, state.stop.code, state.stop.message);
    const code = (error as { code?: string }).code ?? 'WORKER_ERROR';
    return finish('failed', code, error instanceof Error ? error.message.slice(0, 1_000) : 'Coding session failed');
  } finally {
    clearTimeout(timer);
    try { session?.dispose(); } catch { /* best effort */ }
    if (agentDir) await rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runChecks(job: WorkerJob, root: string, options: CodingSessionOptions, results: WorkerCheckResult[], emit: CodingSessionOptions['emit'], signal: AbortSignal): Promise<WorkerCheckResult | null> {
  for (const check of job.checks) {
    const outcome = await runCommand(check.argv.join(' '), { cwd: root, allowlist: [check.argv], timeoutMs: check.timeoutMs, signal, ...options.command })
      .catch(error => ({ command: check.argv.join(' '), exitCode: null, ok: false, durationMs: 0, output: error instanceof Error ? error.message : 'check failed to start', timedOut: false }));
    const result: WorkerCheckResult = { id: check.id, command: outcome.command, ok: outcome.ok, exitCode: outcome.exitCode, durationMs: outcome.durationMs, output: outcome.output, timedOut: outcome.timedOut };
    results.push(result);
    emit({ t: 'event', kind: 'check', result });
    if (!result.ok) return result;
  }
  return null;
}

export function checkFailureMessage(failed: WorkerCheckResult, round: number, max: number): string {
  return [
    `CHECK FAILED (repair round ${round} of ${max}): ${failed.command} ${failed.timedOut ? 'timed out' : `exited ${failed.exitCode}`}.`,
    'Fix the root cause in source with a material edit inside your write boundary. Do not weaken types, delete required features or edit protected files.',
    'When the fix is done, call complete_task; Deplai reruns every check.',
    '',
    wrapUntrusted('check-output', failed.output.slice(-8_000)),
  ].join('\n');
}

function piTools(pi: PiModules, tools: WorkspaceTools, state: SessionState, signal: AbortSignal, halt: (stop: Stop) => void): ToolDefinition[] {
  const text = (value: string, terminate = false) => ({ content: [{ type: 'text' as const, text: value }], details: {}, ...(terminate ? { terminate: true } : {}) });
  const define = (name: string, description: string, parameters: Record<string, unknown>, execute: (args: Record<string, unknown>, toolSignal?: AbortSignal) => Promise<ReturnType<typeof text>>): ToolDefinition => ({
    name,
    label: name,
    description,
    parameters: pi.typebox.Type.Unsafe<Record<string, unknown>>(parameters),
    executionMode: 'sequential',
    execute: async (_id: string, params: unknown, toolSignal: AbortSignal | undefined) => execute((params ?? {}) as Record<string, unknown>, toolSignal),
  } as unknown as ToolDefinition);
  const work = WORKSPACE_TOOL_DEFINITIONS.map(item => define(item.name, item.description, item.parameters, async (args, toolSignal) => {
    const combined = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
    const outcome = await tools.execute(item.name, args, combined);
    if (outcome.changeset?.files.length) state.readStreak = 0;
    else if (READ_ONLY_TOOLS.has(item.name)) state.readStreak += 1;
    if (state.readStreak >= READ_LIMIT) {
      halt({ status: 'failed', code: 'READ_LOOP', message: `The task made ${READ_LIMIT} read-only tool calls in a row without changing a file.` });
      return text(outcome.text, true);
    }
    if (state.readStreak === READ_NUDGE) {
      return text(`${outcome.text}\n\nREAD_BUDGET: ${READ_NUDGE} read-only calls in a row without an edit. You have enough context: make the change now with apply_patch or write_files, or call complete_task if nothing needs to change. After ${READ_LIMIT} the task stops.`);
    }
    return text(outcome.text);
  }));
  const complete = define(COMPLETE_TOOL, 'Signal that the task objective is implemented. Deplai then runs the task checks; a failure returns here for repair.', {
    type: 'object',
    properties: { summary: { type: 'string', description: 'Short factual summary of what changed.' } },
    required: ['summary'],
    additionalProperties: false,
  }, async args => {
    state.completionSummary = typeof args.summary === 'string' ? args.summary.slice(0, 2_000) : '';
    return text('Completion signal received. Deplai will now run the task checks.', true);
  });
  const report = define(REPORT_TOOL, 'Report that a Deplai check itself is wrong. Quote its output exactly. Ends the task without changing files.', {
    type: 'object',
    properties: { check: { type: 'string' }, evidence: { type: 'string' }, reason: { type: 'string' } },
    required: ['check', 'evidence', 'reason'],
    additionalProperties: false,
  }, async args => {
    const evidence = typeof args.evidence === 'string' ? args.evidence.trim() : '';
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    if (evidence.length < 8 || !reason) return text(JSON.stringify({ ok: false, code: 'REPORT_REJECTED', message: 'Quote the check output exactly and give a reason.' }));
    state.verifierReport = `Check disputed (${String(args.check ?? '').slice(0, 80)}): ${reason.slice(0, 400)} Evidence: "${evidence.slice(0, 400)}"`;
    return text(state.verifierReport, true);
  });
  return [...work, complete, report];
}

type PiEvent = Parameters<Parameters<AgentSession['subscribe']>[0]>[0];

function bridge(event: PiEvent, state: SessionState, emit: CodingSessionOptions['emit']): void {
  const value = event as { type: string; message?: { role?: string } };
  if (value.type === 'message_end' && value.message?.role === 'assistant') {
    const message = value.message as AssistantMessage;
    state.lastStopReason = message.stopReason;
    state.lastModelError = message.stopReason === 'error' ? (message.errorMessage || 'Model provider failed').slice(0, 500) : '';
    const visible = message.content.filter(part => part.type === 'text').map(part => (part as { text: string }).text).join('\n').trim();
    if (visible) emit({ t: 'event', kind: 'message', text: visible.slice(0, 1_000) });
  }
}
