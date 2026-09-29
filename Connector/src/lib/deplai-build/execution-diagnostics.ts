import { AgentTaskFailure, type TaskAgentTrace } from './task-executor';
import { isSecretPath } from './agent-tools';
import { conversationEvent } from './conversation-log';
import type { ExecutionDiagnostics, ExecutionFailureRecord, ExecutionProgress, ExecutionTraceRecord } from './conversation-types';
import type { RecordedExecution } from './conversation-service';
import { boundedVerificationSummary, type VerificationTrace } from './verification-state';

export type ExecutionIdentity = {
  userId: string;
  conversationId: string;
  clarificationId: string;
  executionId: string;
  spec: Record<string, unknown>;
  summary: string;
  decisions: Array<{ question: string; answer: string }>;
  events: string[];
};

/** In-memory checkpoint. `temporaryWorktree` is not stored. */
export type ExecutionCheckpoint = ExecutionIdentity & {
  status: 'running' | 'blocked' | 'failed' | 'paused';
  failure: ExecutionFailureRecord | null;
  traces: TaskAgentTrace[];
  diagnosticsIncomplete: boolean;
  temporaryWorktree: string | null;
  progress?: ExecutionProgress | null;
};

const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|secret|password|token|authorization|credential)\b\s*[:=]\s*\S+/gi;

export function runningCheckpoint(identity: ExecutionIdentity): ExecutionCheckpoint {
  return { ...identity, status: 'running', failure: null, traces: [], diagnosticsIncomplete: false, temporaryWorktree: null };
}

export function terminalCheckpoint(identity: ExecutionIdentity, error: unknown, traces: TaskAgentTrace[], temporaryWorktree: string | null, diagnosticsIncomplete = false): ExecutionCheckpoint {
  const terminal = describeExecutionFailure(error, traces);
  return {
    ...identity,
    status: terminal.status,
    failure: terminal.failure,
    traces: diagnosticsIncomplete ? [] : traces,
    diagnosticsIncomplete,
    temporaryWorktree,
  };
}

export function describeExecutionFailure(error: unknown, traces: TaskAgentTrace[]): { status: 'blocked' | 'failed' | 'paused'; failure: ExecutionFailureRecord } {
  const info = namedError(error);
  const trace = [...traces].reverse().find((item) => item.status === 'failed' || item.status === 'blocked') ?? null;
  const message = info.message.slice(0, 2000);
  const taskId = trace?.taskId || taskIdOf(message);
  const specialist = trace?.specialist ?? null;
  const failedAt = new Date().toISOString();
  if (info.status === 'paused' || info.name === 'BuildPaused') {
    return { status: 'paused', failure: { code: 'BUILD_PAUSED', message, taskId, specialist, failedAt } };
  }
  if (info.name === 'AgentTaskFailure') {
    return {
      status: trace?.status === 'blocked' ? 'blocked' : 'failed',
      failure: { code: info.code || trace?.code || 'AGENT_FAILED', message, taskId, specialist, failedAt },
    };
  }
  const code = trace?.code || info.code || 'BUILD_BLOCKED';
  const status = trace?.status === 'failed' ? 'failed' : 'blocked';
  return { status, failure: { code, message, taskId, specialist, failedAt } };
}

export function sanitizeDiagnostics(failure: ExecutionFailureRecord | null, traces: TaskAgentTrace[], diagnosticsIncomplete: boolean): ExecutionDiagnostics {
  const agentTraces = traces.slice(0, 24).map(sanitizeTrace);
  const verificationRuns = agentTraces.flatMap((trace) => trace.verificationRuns).slice(0, 64);
  return {
    failure: failure ? {
      code: failure.code.slice(0, 80),
      message: redact(failure.message, 2000),
      taskId: failure.taskId ? failure.taskId.slice(0, 80) : null,
      specialist: failure.specialist ? failure.specialist.slice(0, 80) : null,
      failedAt: failure.failedAt,
    } : null,
    agentTraces,
    verificationRuns,
    durableArtifacts: [],
    temporaryWorktreeDiscarded: true,
    diagnosticsIncomplete,
  };
}

export function bindExecutionRecorder(service: { recordExecution(input: RecordedExecution): Promise<unknown> }) {
  return async (checkpoint: ExecutionCheckpoint) => {
    await service.recordExecution({
      userId: checkpoint.userId,
      conversationId: checkpoint.conversationId,
      clarificationId: checkpoint.clarificationId,
      executionId: checkpoint.executionId,
      spec: checkpoint.spec,
      summary: checkpoint.summary,
      decisions: checkpoint.decisions,
      events: checkpoint.events,
      status: checkpoint.status,
      diagnostics: checkpoint.status === 'running' ? null : sanitizeDiagnostics(checkpoint.failure, checkpoint.traces, checkpoint.diagnosticsIncomplete),
      progress: checkpoint.progress ?? null,
    });
  };
}

export function logDiagnosticsPersistFailure(executionId: string, conversationId: string) {
  conversationEvent('execution.diagnostics.persist_failed', { executionId, conversationId });
}

function sanitizeTrace(trace: TaskAgentTrace): ExecutionTraceRecord {
  const verificationRuns = (trace.verificationRuns ?? []).slice(0, 16).map(sanitizeVerification);
  return {
    taskId: trace.taskId.slice(0, 80),
    specialist: trace.specialist.slice(0, 80),
    model: trace.model.slice(0, 120),
    runtime: trace.runtime === 'pi' ? 'pi' : 'legacy',
    sourceRevisionId: trace.sourceRevisionId && /^[a-f0-9]{64}$/.test(trace.sourceRevisionId) ? trace.sourceRevisionId : null,
    carriedFrom: trace.carriedFrom && /^[0-9a-f-]{36}$/i.test(trace.carriedFrom) ? trace.carriedFrom.toLowerCase() : null,
    modelCalls: trace.modelCalls,
    iterationsUsed: trace.iterationsUsed,
    maxIterations: trace.maxIterations,
    finishReasons: trace.finishReasonsSeen.slice(0, 24).map((item) => item.slice(0, 40)),
    toolCallsUsed: trace.toolCallsUsed,
    toolBudget: trace.toolBudget,
    inputTokens: trace.inputTokens,
    outputTokens: trace.outputTokens,
    cachedTokens: trace.cachedTokens,
    compactionEvents: trace.compactionEvents,
    retryCount: trace.retryCount,
    totalTokens: trace.totalTokens,
    requestedOutputTokens: trace.requestedOutputTokens,
    effectiveOutputTokens: trace.effectiveOutputTokens,
    capSource: trace.capSource.slice(0, 40),
    skillInjections: trace.skillInjections.slice(0, 8).map((item) => ({
      id: item.id.slice(0, 80),
      version: item.version,
      included: item.included.slice(0, 24).map((slug) => slug.slice(0, 80)),
      omitted: item.omitted.slice(0, 24).map((slug) => slug.slice(0, 80)),
      chars: item.chars,
    })),
    filesRead: safePaths(trace.filesRead),
    filesChanged: safePaths(trace.filesChanged),
    verification: trace.verification,
    verificationRuns,
    completionToolCalls: trace.completionToolCalls,
    completionRejections: trace.completionRejections,
    completionRejectionReasons: trace.completionRejectionReasons.slice(0, 20).map((item) => redact(item, 240)),
    repeatedActionFingerprints: trace.repeatedActionFingerprints.slice(0, 20).map((item) => redact(item, 180)),
    toolObservations: (trace.toolObservations ?? []).slice(-40).map((item) => ({
      turn: item.turn,
      tool: item.tool.slice(0, 40),
      target: item.target ? safePaths([item.target])[0] ?? null : null,
      result: redact(item.result, 80),
    })),
    durationMs: trace.durationMs,
    status: trace.status,
    code: trace.code?.slice(0, 80),
    classifiedComplexity: trace.classifiedComplexity,
    resolvedMaxIterations: trace.resolvedMaxIterations,
    resolvedToolBudget: trace.resolvedToolBudget,
    resolvedTimeoutMs: trace.resolvedTimeoutMs,
    resolvedTokenBudget: trace.resolvedTokenBudget,
    resolvedOutputTokenBudget: trace.resolvedOutputTokenBudget,
    policySource: trace.policySource,
    lifecycle: trace.lifecycle ? {
      phaseTransitions: trace.lifecycle.phaseTransitions.slice(0, 16).map(item => item.slice(0, 40)),
      automaticVerificationCount: trace.lifecycle.automaticVerificationCount,
      manualVerificationCount: trace.lifecycle.manualVerificationCount,
      verificationFailures: trace.lifecycle.verificationFailures,
      verificationPasses: trace.lifecycle.verificationPasses,
      duplicateReadSuppressions: trace.lifecycle.duplicateReadSuppressions,
      duplicateGrepSuppressions: trace.lifecycle.duplicateGrepSuppressions,
      compactionCount: trace.lifecycle.compactionCount,
      workingSetSize: trace.lifecycle.workingSetSize,
      turnFirstArtifactComplete: trace.lifecycle.turnFirstArtifactComplete,
      turnFirstVerification: trace.lifecycle.turnFirstVerification,
      turnCompletion: trace.lifecycle.turnCompletion,
      repairEpochs: (trace.lifecycle.repairEpochs ?? []).slice(0, 8).map(epoch => ({
        id: epoch.id.slice(0, 40),
        sourceVerificationId: epoch.sourceVerificationId.slice(0, 40),
        modelTurns: epoch.modelTurns,
        filesChanged: epoch.filesChanged.slice(0, 12).map(item => item.slice(0, 120)),
        dirty: epoch.dirty,
        closed: epoch.closed,
      })),
      verificationRunCount: trace.lifecycle.verificationRunCount ?? 0,
      expectedArtifacts: (trace.lifecycle.expectedArtifacts ?? []).slice(0, 16).map(item => item.slice(0, 180)),
      missingArtifactsByTurn: (trace.lifecycle.missingArtifactsByTurn ?? []).slice(0, 24).map(item => ({
        turn: item.turn,
        missing: item.missing.slice(0, 16).map(path => path.slice(0, 180)),
      })),
      artifactSetCompleteAtTurn: trace.lifecycle.artifactSetCompleteAtTurn ?? null,
      artifactSetCompleteGeneration: trace.lifecycle.artifactSetCompleteGeneration ?? null,
      implementationDecisionCount: trace.lifecycle.implementationDecisionCount ?? 0,
      implementationNoEditTurns: trace.lifecycle.implementationNoEditTurns ?? 0,
      implementationIssueReports: (trace.lifecycle.implementationIssueReports ?? []).slice(0, 8).map(item => ({
        artifact: item.artifact.slice(0, 180),
        classification: item.classification.slice(0, 80),
      })),
    } : undefined,
  };
}

function sanitizeVerification(record: VerificationTrace): VerificationTrace {
  return {
    id: record.id.slice(0, 80),
    command: record.command.slice(0, 8).map((part) => redact(part, 80)),
    state: record.state,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    exitCode: record.exitCode,
    summary: record.summary ? redact(boundedVerificationSummary(record.summary), 500) : record.summary,
    skipReason: record.skipReason ? redact(record.skipReason, 240) : record.skipReason,
    revision: record.revision?.slice(0, 80),
    rerunCount: record.rerunCount,
  };
}

function safePaths(paths: string[]): string[] {
  return paths.filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 180 && !item.includes('..') && !isSecretPath(item)).slice(0, 40);
}

function redact(value: string, limit: number): string {
  return value.replace(SECRET_ASSIGNMENT, '[redacted]').slice(0, limit);
}

function taskIdOf(message: string): string | null {
  return /\b(task-[a-z0-9-]+)\b/i.exec(message)?.[1] ?? null;
}

function namedError(error: unknown): { name: string; message: string; code?: string; status?: string } {
  if (!(error instanceof Error)) return { name: '', message: 'The build failed.' };
  const extra = error as Error & { code?: unknown; status?: unknown };
  return {
    name: error instanceof AgentTaskFailure ? 'AgentTaskFailure' : error.name,
    message: error.message || 'The build failed.',
    code: typeof extra.code === 'string' ? extra.code : undefined,
    status: typeof extra.status === 'string' ? extra.status : undefined,
  };
}
