import type { FixSeed } from './build-pipeline';
import type { ExecutionRecord, ExecutionTraceRecord } from './conversation-types';
import { ConversationRequestError } from './conversation-types';
import type { RevisionStore } from './revision-store';
import { parseGateEvidence, RUNTIME_GATE_ARTIFACT, type RuntimeGateEvidence } from './runtime-gate-evidence';
import type { CarriedTask } from './task-executor';

const FAILURE_LIMIT = 6000;

/**
 * Builds the seed for "Ask Deplai to fix" from durable records only: the parent's head revision,
 * its sanitized diagnostics and its stored runtime-gate evidence. Nothing comes from the browser.
 */
export async function composeFixSeed(store: RevisionStore, userId: string, parent: ExecutionRecord): Promise<FixSeed> {
  if (parent.userId !== userId) throw new ConversationRequestError(409, 'This build cannot be fixed.');
  const head = (await store.heads([parent.id]))[parent.id];
  if (!head) throw new ConversationRequestError(409, 'This build has no stored source revision, so it cannot be fixed in place. Retry it instead.');
  const gate = parseGateEvidence(await store.readArtifact(userId, parent.id, RUNTIME_GATE_ARTIFACT));
  const traces = parent.diagnostics?.agentTraces ?? [];
  const failedTaskId = implementationFailure(parent, traces, gate);
  return {
    parentExecutionId: parent.id,
    projectId: head.projectId,
    seedRevisionId: head.revisionId,
    carriedTasks: carriedTasks(traces, failedTaskId),
    failedTaskId,
    failure: failureContext(parent, traces, gate, head.revisionId, failedTaskId),
  };
}

/** The failed implementation task, or null when every task passed and a later gate failed. */
function implementationFailure(parent: ExecutionRecord, traces: ExecutionTraceRecord[], gate: RuntimeGateEvidence | null): string | null {
  if (gate?.status === 'failed') return null;
  const taskId = parent.diagnostics?.failure?.taskId ?? parent.progress?.failure?.taskId ?? null;
  if (!taskId || taskId.startsWith('task-repair')) return null;
  const last = [...traces].reverse().find(trace => trace.taskId === taskId);
  return last && last.status !== 'completed' ? taskId : null;
}

function carriedTasks(traces: ExecutionTraceRecord[], failedTaskId: string | null): CarriedTask[] {
  const latest = new Map<string, ExecutionTraceRecord>();
  for (const trace of traces) {
    if (trace.taskId.startsWith('task-repair')) continue;
    latest.set(trace.taskId, trace);
  }
  return [...latest.values()]
    .filter(trace => trace.taskId !== failedTaskId && trace.status === 'completed' && trace.verification === 'PASS')
    .map(trace => ({
      taskId: trace.taskId,
      specialist: trace.specialist,
      sourceRevisionId: trace.sourceRevisionId ?? null,
      verificationRuns: trace.verificationRuns,
    }));
}

function failureContext(parent: ExecutionRecord, traces: ExecutionTraceRecord[], gate: RuntimeGateEvidence | null, revisionId: string, failedTaskId: string | null): string {
  const failure = parent.diagnostics?.failure ?? null;
  const lines = [
    `Previous build ${parent.id} failed; this build starts from its source revision ${revisionId}.`,
    `Failure code: ${gate?.failure?.code ?? failure?.code ?? parent.progress?.failure?.code ?? 'UNKNOWN'}`,
  ];
  const message = gate?.failure?.message ?? failure?.message ?? parent.note;
  if (message) lines.push(`Failure: ${message}`);
  if (failedTaskId) {
    const trace = [...traces].reverse().find(item => item.taskId === failedTaskId);
    lines.push(`Failed task: ${failedTaskId}${trace ? ` (${trace.specialist})` : ''}`);
    const verifier = trace ? [...trace.verificationRuns].reverse().find(run => run.state === 'failed') : null;
    if (verifier) lines.push(`Failing verifier: ${verifier.command.join(' ')} exited ${verifier.exitCode ?? 'without a code'}. ${verifier.summary ?? ''}`.trim());
    if (trace?.completionRejectionReasons.length) lines.push(`Completion rejected: ${trace.completionRejectionReasons.slice(-3).join('; ')}`);
  }
  if (gate) {
    if (gate.failure?.service) lines.push(`Failing service: ${gate.failure.service}`);
    if (gate.migration && !gate.migration.passed) lines.push(`Migration: ${gate.migration.summary}`);
    if (gate.health) lines.push(`Health: database ${gate.health.database ? 'up' : 'down'}, backend ${gate.health.backend ? 'up' : 'down'}, frontend ${gate.health.frontend ? 'up' : 'down'}`);
    if (gate.openApi && !gate.openApi.passed) lines.push(`OpenAPI divergence: ${gate.openApi.divergence.slice(0, 12).join('; ')}`);
    if (gate.schemaFuzz && !gate.schemaFuzz.passed) lines.push(`API robustness: ${gate.schemaFuzz.summary}`);
    const browser = gate.browser?.steps.filter(step => step.status === 'failed') ?? [];
    if (browser.length) lines.push(`Browser failures: ${browser.slice(0, 8).map(step => `${step.id}: ${step.detail}`).join('; ')}`);
    if (gate.accessibility && !gate.accessibility.passed) lines.push(`Accessibility: ${gate.accessibility.detail}`);
    const security = gate.security?.checks.filter(check => check.status === 'failed') ?? [];
    if (security.length) lines.push(`Security: ${security.map(check => `${check.id}: ${check.detail}`).join('; ')}`);
    if (gate.critics?.blockers.length) lines.push(`Review blockers: ${gate.critics.blockers.slice(0, 12).join('; ')}`);
    const tail = gate.failure?.service === 'api' ? gate.logs.api : gate.failure?.service === 'web' ? gate.logs.web : gate.failure?.service === 'postgres' ? gate.logs.postgres : [];
    if (tail.length) lines.push(`Last ${Math.min(tail.length, 20)} log lines:\n${tail.slice(-20).join('\n')}`);
  }
  return lines.join('\n').slice(0, FAILURE_LIMIT);
}
