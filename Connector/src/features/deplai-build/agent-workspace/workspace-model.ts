import type {
  ClarificationRecord,
  ConversationStatus,
  ConversationWorkspace,
  ExecutionPhase,
  ExecutionRecord,
  ExecutionTaskSnapshot,
  ExecutionTraceRecord,
  MessageRecord,
  TaskActivityStatus,
} from '@/lib/deplai-build/conversation-types';
import type { VerificationTrace } from '@/lib/deplai-build/verification-state';
import type { AgentRuntimeView } from '@/lib/deplai-build/runtime-view';
import type { ExecutionRevisionView } from '@/lib/deplai-build/revision-view';
import type { GateCheck, RuntimeGateEvidence } from '@/lib/deplai-build/runtime-gate-evidence';
import { previewMountDecision } from '@/lib/deplai-build/preview-frame';

/**
 * UI projection of server records. Nothing here is persisted or treated as a
 * source of truth; every value is derived from the conversation workspace or
 * the runtime observation returned by the Connector.
 */

export type StatusKind = 'running' | 'success' | 'warning' | 'failed' | 'pending' | 'queued' | 'blocked' | 'cancelled' | 'stale';
export type StatusView = { kind: StatusKind; label: string };

// ---------------------------------------------------------------- labels

const TASK_AREA: Record<string, string> = {
  'task-database': 'Database',
  'task-backend': 'Backend',
  'task-auth': 'Authentication',
  'task-frontend': 'Frontend',
  'task-integration': 'Integration',
  'task-preview': 'Preview runtime',
  'task-preview-runtime': 'Preview runtime',
  'task-browser': 'Browser checks',
  'task-test': 'Tests',
};

const SPECIALIST_AREA: Record<string, string> = {
  'database-architect': 'Database',
  'backend-engineer': 'Backend',
  'auth-rbac-engineer': 'Authentication',
  'frontend-engineer': 'Frontend',
  'test-engineer': 'Tests',
  'browser-qa': 'Browser checks',
  'visual-qa': 'Visual review',
  'debug-repair': 'Repair',
  'runtime-engineer': 'Preview runtime',
  'queue-worker-engineer': 'Workers',
  'storage-engineer': 'Storage',
};

export type LogCategory = 'agent' | 'database' | 'backend' | 'auth' | 'frontend' | 'runtime';

export function taskArea(task: { id: string; specialist?: string | null; title?: string | null }): string {
  return TASK_AREA[task.id] || (task.specialist ? SPECIALIST_AREA[task.specialist] : undefined) || humanize(task.title || task.id.replace(/^task-/, ''));
}

export function areaCategory(task: { id?: string | null; specialist?: string | null } | null | undefined): LogCategory {
  const key = `${task?.id ?? ''} ${task?.specialist ?? ''}`;
  if (/database/.test(key)) return 'database';
  if (/auth/.test(key)) return 'auth';
  if (/frontend|visual/.test(key)) return 'frontend';
  if (/backend|integration|test-engineer|task-test/.test(key)) return 'backend';
  if (/preview|runtime|browser/.test(key)) return 'runtime';
  return 'agent';
}

export function conversationState(status: ConversationStatus): StatusView {
  switch (status) {
    case 'preparing': return { kind: 'running', label: 'Understanding' };
    case 'asking': return { kind: 'warning', label: 'Needs answers' };
    case 'writing': return { kind: 'running', label: 'Building' };
    case 'done': return { kind: 'success', label: 'Ready' };
    case 'blocked': return { kind: 'failed', label: 'Stopped' };
    case 'paused': return { kind: 'blocked', label: 'Paused' };
    default: return { kind: 'pending', label: 'Idle' };
  }
}

export function executionState(execution: ExecutionRecord | null): StatusView {
  if (!execution) return { kind: 'pending', label: 'Not started' };
  if (execution.status === 'running') return { kind: 'running', label: 'Building' };
  if (execution.status === 'ready') return { kind: 'success', label: 'Ready' };
  if (execution.status === 'paused') return { kind: 'blocked', label: 'Paused' };
  if (stoppedByUser(execution)) return { kind: 'cancelled', label: 'Stopped' };
  if (execution.status === 'blocked') return { kind: 'blocked', label: 'Blocked' };
  return { kind: 'failed', label: 'Failed' };
}

function stoppedByUser(execution: ExecutionRecord) {
  return (execution.progress?.failure?.code ?? execution.diagnostics?.failure?.code) === 'STOPPED';
}

// ---------------------------------------------------------------- executions

export function sortedExecutions(workspace: Pick<ConversationWorkspace, 'executions'>): ExecutionRecord[] {
  return [...workspace.executions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function buildNumber(workspace: Pick<ConversationWorkspace, 'executions'>, executionId: string): number {
  return sortedExecutions(workspace).findIndex((item) => item.id === executionId) + 1;
}

/** The build's durable head revision, falling back to the identity carried in its runtime preview URL hash. */
export function revisionOf(execution: ExecutionRecord | null, workspace?: Pick<ConversationWorkspace, 'revisions'> | null): string | null {
  if (!execution) return null;
  const head = workspace?.revisions?.[execution.id]?.headRevisionId;
  if (head) return head;
  if (!execution.previewUrl) return null;
  const hash = execution.previewUrl.split('#')[1] ?? '';
  const revision = new URLSearchParams(hash).get('revision');
  return revision && /^[A-Za-z0-9._-]{1,80}$/.test(revision) ? revision : null;
}

export function shortId(value: string, length = 8) {
  return value.replace(/-/g, '').slice(0, length);
}

function traceFor(execution: ExecutionRecord, taskId: string): ExecutionTraceRecord | null {
  const traces = execution.diagnostics?.agentTraces ?? [];
  return [...traces].reverse().find((item) => item.taskId === taskId) ?? null;
}

/** A finished execution's durable trace outranks its progress snapshot, which can stop mid-task. */
function settledTask(execution: ExecutionRecord, task: ExecutionTaskSnapshot): ExecutionTaskSnapshot {
  if (task.status === 'completed' || task.status === 'failed' || task.status === 'blocked') return task;
  const trace = traceFor(execution, task.id);
  return trace ? { ...task, status: trace.status, activity: null } : task;
}

function executionTasks(execution: ExecutionRecord): ExecutionTaskSnapshot[] {
  const tasks = execution.progress?.tasks ?? [];
  if (tasks.length) return execution.status === 'running' ? tasks : tasks.map((task) => settledTask(execution, task));
  return (execution.diagnostics?.agentTraces ?? []).map((trace) => ({
    id: trace.taskId,
    title: taskArea({ id: trace.taskId, specialist: trace.specialist }),
    specialist: trace.specialist,
    status: trace.status === 'completed' ? 'completed' : trace.status === 'blocked' ? 'blocked' : 'failed',
    activity: null,
    target: null,
    startedAt: null,
  }));
}

// ---------------------------------------------------------------- checks

export type TestCounts = { passed: number; failed: number; errors: number; skipped: number };
export type CheckRow = {
  id: string;
  label: string;
  command: string;
  state: VerificationTrace['state'];
  kind: StatusKind;
  exitCode: number | null;
  summary: string;
  counts: TestCounts | null;
  durationMs: number | null;
  startedAt: string | null;
  skipReason: string | null;
};

export function checkLabel(command: readonly string[]): string {
  const text = command.join(' ');
  if (/\bpy_compile\b/.test(text)) return 'Python compile';
  if (/\bpytest\b/.test(text)) return 'pytest';
  if (/^openapi-check\b/.test(text)) return 'OpenAPI contract';
  if (/^postgres-api\b/.test(text)) return 'Database/API integration check';
  if (/^postgres-schema\b/.test(text)) return 'PostgreSQL schema';
  if (/\bnode\b.*--test\b/.test(text)) return 'Node tests';
  if (/\btsc\b/.test(text)) return 'TypeScript';
  if (/\b(next|npm run|pnpm|yarn)\b.*\bbuild\b/.test(text)) return 'Production build';
  if (/\beslint\b|\blint\b/.test(text)) return 'Lint';
  if (/\bruff\b/.test(text)) return 'Ruff';
  if (/\bmypy\b/.test(text)) return 'Type check';
  if (/\b(playwright|browser)\b/.test(text)) return 'Browser check';
  return command.slice(0, 2).join(' ') || 'Check';
}

export function testCounts(summary: string | undefined | null): TestCounts | null {
  if (!summary) return null;
  const pick = (pattern: RegExp) => {
    const match = summary.match(pattern);
    return match ? Number(match[1]) : null;
  };
  const passed = pick(/(\d+) passed/) ?? pick(/ℹ pass (\d+)/);
  const failed = pick(/(\d+) failed/) ?? pick(/ℹ fail (\d+)/);
  const errors = pick(/(\d+) errors?\b/);
  const skipped = pick(/(\d+) skipped/) ?? pick(/ℹ skipped (\d+)/);
  if (passed == null && failed == null && errors == null) return null;
  return { passed: passed ?? 0, failed: failed ?? 0, errors: errors ?? 0, skipped: skipped ?? 0 };
}

function checkKind(state: VerificationTrace['state'], terminal: boolean): StatusKind {
  if (state === 'passed') return 'success';
  if (state === 'failed') return 'failed';
  if (state === 'running') return terminal ? 'cancelled' : 'running';
  if (state === 'skipped') return 'warning';
  return 'pending';
}

export function checkRows(runs: readonly VerificationTrace[], owner: string, terminal: boolean): CheckRow[] {
  return runs.map((run, index) => ({
    id: `${owner}:${run.id}:${index}`,
    label: checkLabel(run.command),
    command: run.command.join(' '),
    state: run.state,
    kind: checkKind(run.state, terminal),
    exitCode: run.exitCode ?? null,
    summary: run.summary ?? '',
    counts: testCounts(run.summary),
    durationMs: run.durationMs ?? null,
    startedAt: run.startedAt ?? null,
    skipReason: run.skipReason ?? null,
  }));
}

export type RepairEpochView = { id: string; sourceVerificationId: string; modelTurns: number; filesChanged: string[]; closed: boolean };

export type CheckGroup = {
  id: string;
  title: string;
  taskId: string | null;
  kind: StatusKind;
  rows: CheckRow[];
  note: string | null;
  /** Revision these checks verified; checks never describe a different revision's source. */
  revisionId?: string | null;
  carriedFrom?: string | null;
  epochs?: RepairEpochView[];
};

const QUALITY_LABEL: Record<string, string> = {
  runtime: 'Runtime health',
  intent: 'Matches the request',
  coverage: 'Requirements covered',
  visual: 'Visual review',
  identity: 'Preview belongs to this build',
  behavior: 'Browser behavior',
  code: 'Code review',
  responsive: 'Responsive layout',
  accessibility: 'Accessibility',
  security: 'Security scan',
};

function repairNote(trace: ExecutionTraceRecord): string {
  const changed = trace.filesChanged.length ? ` · changed ${trace.filesChanged.join(', ')}` : '';
  return `Repair ${trace.status}${changed}.${trace.status === 'completed' ? ' The runtime checks below re-verified the result.' : ''}`;
}

export function checkGroups(execution: ExecutionRecord | null, runtime: AgentRuntimeView | null, gate: RuntimeGateEvidence | null = null): CheckGroup[] {
  if (!execution) return [];
  const terminal = execution.status !== 'running';
  const groups: CheckGroup[] = [];
  const ownGate = gate && gate.executionId === execution.id ? gate : null;
  for (const task of executionTasks(execution)) {
    const trace = traceFor(execution, task.id);
    if (!trace && ownGate && task.id === 'task-preview-runtime') continue;
    const rows = trace ? checkRows(trace.verificationRuns, task.id, terminal) : [];
    const area = taskArea(task);
    const carried = trace?.carriedFrom ?? null;
    const trigger = (ownGate?.repairTriggers ?? []).find((item) => item.taskId === task.id) ?? null;
    const note = carried
      ? 'Reused unchanged from the failed build this fix started from; its checks ran against that build\'s revision.'
      : trigger ? `Started by ${trigger.source} findings: ${trigger.findings.slice(0, 600)}`
      : rows.length ? null : task.status === 'queued' ? (terminal ? 'Not reached in this build.' : 'Waiting for earlier tasks.') : trace ? (task.id.startsWith('task-repair') ? repairNote(trace) : 'No verification was recorded for this task.') : 'Verification details are recorded when the task finishes.';
    const epochs = (trace?.lifecycle?.repairEpochs ?? []).map((epoch) => ({ id: epoch.id, sourceVerificationId: epoch.sourceVerificationId, modelTurns: epoch.modelTurns, filesChanged: epoch.filesChanged, closed: epoch.closed }));
    groups.push({ id: task.id, title: `${area} verification`, taskId: task.id, kind: groupKind(rows, task, terminal), rows, note, revisionId: trace?.sourceRevisionId ?? null, carriedFrom: carried, epochs });
  }
  for (const trace of execution.diagnostics?.agentTraces ?? []) {
    if (!trace.taskId.startsWith('task-repair') || groups.some((group) => group.id === trace.taskId)) continue;
    const rows = checkRows(trace.verificationRuns, trace.taskId, terminal);
    const kind: StatusKind = trace.status === 'completed' ? (rows.some((row) => row.kind === 'failed') ? 'warning' : 'success') : 'failed';
    const trigger = (ownGate?.repairTriggers ?? []).find((item) => item.taskId === trace.taskId) ?? null;
    groups.push({ id: trace.taskId, title: 'Repair', taskId: trace.taskId, kind, rows, note: trigger ? `Started by ${trigger.source} findings: ${trigger.findings.slice(0, 600)}` : rows.length ? null : repairNote(trace), revisionId: trace.sourceRevisionId ?? null });
  }
  if (gate && gate.executionId === execution.id) {
    groups.push(...gateGroups(gate));
  } else if (runtime) {
    const rows: CheckRow[] = [
      runtimeRow('migration', 'Database schema applied', runtime.migrationPassed, runtime),
      ...runtime.services.map((service) => ({
        id: `runtime:${service.id}`,
        label: `${humanize(service.id)} health`,
        command: `${service.id} health`,
        state: (service.status === 'healthy' ? 'passed' : service.status === 'failed' || service.status === 'unhealthy' ? 'failed' : service.status === 'starting' ? 'running' : 'pending') as VerificationTrace['state'],
        kind: service.status === 'healthy' ? 'success' as const : service.status === 'failed' || service.status === 'unhealthy' ? 'failed' as const : service.status === 'starting' ? 'running' as const : 'pending' as const,
        exitCode: null,
        summary: service.checkedAt ? `Checked ${service.checkedAt}` : '',
        counts: null,
        durationMs: null,
        startedAt: service.checkedAt,
        skipReason: null,
      })),
      runtimeRow('browser', 'Browser acceptance', runtime.browserPassed, runtime),
      runtimeRow('screens', 'Desktop and mobile screenshots', runtime.desktopScreenshot && runtime.mobileScreenshot, runtime),
    ];
    groups.push({ id: 'runtime', title: 'Preview runtime', taskId: null, kind: groupKind(rows, null, terminal), rows, note: null });
  }
  if (execution.quality && Object.keys(execution.quality).length) {
    const rows: CheckRow[] = Object.entries(execution.quality).map(([key, passed]) => ({
      id: `quality:${key}`,
      label: QUALITY_LABEL[key] || humanize(key),
      command: key,
      state: passed ? 'passed' : 'failed',
      kind: passed ? 'success' : 'failed',
      exitCode: null,
      summary: '',
      counts: null,
      durationMs: null,
      startedAt: null,
      skipReason: null,
    }));
    groups.push({ id: 'quality', title: 'Ready gate', taskId: null, kind: groupKind(rows, null, terminal), rows, note: null });
  }
  return groups;
}

function evidenceRow(id: string, label: string, passed: boolean, summary = ''): CheckRow {
  const state: VerificationTrace['state'] = passed ? 'passed' : 'failed';
  return { id, label, command: label, state, kind: passed ? 'success' : 'failed', exitCode: null, summary, counts: null, durationMs: null, startedAt: null, skipReason: null };
}

function gateCheckRow(prefix: string, check: GateCheck): CheckRow {
  const state: VerificationTrace['state'] = check.status === 'passed' ? 'passed' : check.status === 'skipped' ? 'skipped' : 'failed';
  return { id: `${prefix}:${check.id}`, label: humanize(check.id), command: check.id, state, kind: checkKind(state, true), exitCode: null, summary: check.detail, counts: null, durationMs: null, startedAt: null, skipReason: null };
}

/** Groups only for the gates that actually ran for this build's revision. */
export function gateGroups(gate: RuntimeGateEvidence): CheckGroup[] {
  const groups: CheckGroup[] = [];
  const add = (id: string, title: string, rows: CheckRow[], note: string | null = null) => {
    if (rows.length) groups.push({ id: `gate:${id}`, title, taskId: null, kind: groupKind(rows, null, true), rows, note, revisionId: gate.revisionId });
  };
  const runtime: CheckRow[] = [];
  if (gate.migration) runtime.push(evidenceRow('gate:migration', 'Database schema applied', gate.migration.passed, gate.migration.summary));
  if (gate.health) {
    runtime.push(evidenceRow('gate:health:database', 'Database health', gate.health.database));
    runtime.push(evidenceRow('gate:health:backend', 'Backend health', gate.health.backend));
    runtime.push(evidenceRow('gate:health:frontend', 'Frontend health', gate.health.frontend));
  }
  if (gate.isolation) runtime.push(evidenceRow('gate:isolation', 'Runtime isolation', gate.isolation.passed, gate.isolation.reasons.join('\n')));
  if (gate.failure && !runtime.some((row) => row.kind === 'failed')) runtime.push(evidenceRow('gate:failure', gate.failure.code, false, gate.failure.message));
  add('runtime', 'Preview runtime', runtime);
  if (gate.openApi) add('openapi', 'API contract', [evidenceRow('gate:openapi', 'Running API matches OpenAPI contract', gate.openApi.passed, gate.openApi.divergence.join('\n'))]);
  if (gate.schemaFuzz) add('fuzz', 'API robustness', [evidenceRow('gate:fuzz', 'Schema-based API fuzzing', gate.schemaFuzz.passed, gate.schemaFuzz.summary)]);
  if (gate.browser) {
    add('browser', 'Browser', [
      ...gate.browser.steps.map((step) => gateCheckRow('gate:browser', step)),
      evidenceRow('gate:browser:desktop', 'Desktop screenshot', gate.browser.desktop),
      evidenceRow('gate:browser:mobile', 'Mobile screenshot', gate.browser.mobile),
      evidenceRow('gate:browser:console', 'No console errors', gate.browser.consoleErrors === 0, gate.browser.consoleErrors ? `${gate.browser.consoleErrors} console errors` : ''),
    ]);
  }
  if (gate.accessibility) add('a11y', 'Accessibility', [evidenceRow('gate:a11y', 'Accessibility audit', gate.accessibility.passed, gate.accessibility.detail)]);
  if (gate.security) add('security', 'Security', gate.security.checks.map((check) => gateCheckRow('gate:security', check)), 'Scans cover the generated application source only.');
  if (gate.critics) {
    add('critics', 'Review', [
      evidenceRow('gate:critic:product', 'Product critic', !gate.critics.product.length, gate.critics.product.join('\n')),
      evidenceRow('gate:critic:visual', 'Visual critic', !gate.critics.visual.length, gate.critics.visual.join('\n')),
      evidenceRow('gate:critic:code', 'Code critic', !gate.critics.code.length, gate.critics.code.join('\n')),
    ]);
  }
  return groups;
}

function runtimeRow(id: string, label: string, passed: boolean, runtime: AgentRuntimeView): CheckRow {
  const finished = runtime.status === 'failed' || runtime.status === 'stopped' || runtime.status === 'healthy';
  const state: VerificationTrace['state'] = passed ? 'passed' : runtime.status === 'failed' ? 'failed' : finished ? 'pending' : 'running';
  return { id: `runtime:${id}`, label, command: id, state, kind: checkKind(state, finished), exitCode: null, summary: '', counts: null, durationMs: null, startedAt: null, skipReason: null };
}

function groupKind(rows: CheckRow[], task: ExecutionTaskSnapshot | null, terminal: boolean): StatusKind {
  if (rows.some((row) => row.kind === 'failed')) return 'failed';
  if (rows.some((row) => row.kind === 'running')) return 'running';
  if (task) {
    const state = taskKind(task.status, terminal);
    if (state === 'failed' || state === 'blocked' || state === 'cancelled') return state;
  }
  if (rows.length && rows.every((row) => row.kind === 'success')) return 'success';
  if (rows.some((row) => row.kind === 'success')) return 'warning';
  return task ? taskKind(task.status, terminal) : 'pending';
}

export function checkTotals(groups: CheckGroup[]) {
  const rows = groups.flatMap((group) => group.rows);
  return {
    passed: rows.filter((row) => row.kind === 'success').length,
    failed: rows.filter((row) => row.kind === 'failed').length,
    running: rows.filter((row) => row.kind === 'running').length,
    total: rows.length,
  };
}

// ---------------------------------------------------------------- plan

export type PlanTask = {
  id: string;
  label: string;
  title: string;
  specialist: string;
  kind: StatusKind;
  stateLabel: string;
  target: string | null;
  modelTurns: number | null;
  filesChanged: string[];
  checks: { passed: number; failed: number; total: number };
  failedCheck: string | null;
};

export type PlanStage = { id: string; label: string; kind: StatusKind; stateLabel: string; tasks: PlanTask[] };

const PHASE_ORDER: ExecutionPhase[] = [
  'understanding', 'clarifying', 'planning', 'architecting', 'task_graph', 'implementing', 'verifying',
  'preview_starting', 'rendering', 'product_review', 'visual_review', 'code_review', 'repairing', 'final_verification', 'ready',
];

const STAGES: Array<{ id: string; label: string; phases: ExecutionPhase[]; optional?: boolean }> = [
  { id: 'understand', label: 'Understand', phases: ['understanding', 'clarifying'] },
  { id: 'plan', label: 'Plan', phases: ['planning'] },
  { id: 'architecture', label: 'Architecture', phases: ['architecting', 'task_graph'] },
  { id: 'build', label: 'Build', phases: ['implementing', 'verifying'] },
  { id: 'preview', label: 'Preview', phases: ['preview_starting', 'rendering'] },
  { id: 'review', label: 'Review', phases: ['product_review', 'visual_review', 'code_review'] },
  { id: 'repair', label: 'Repair', phases: ['repairing'], optional: true },
  { id: 'final', label: 'Final checks', phases: ['final_verification', 'ready'] },
];

const STAGE_OF_TASK: Record<string, string> = {
  'task-preview': 'preview',
  'task-preview-runtime': 'preview',
  'task-browser': 'review',
};

function phaseIndex(phase: ExecutionPhase) {
  return PHASE_ORDER.indexOf(phase);
}

/** Last phase the execution actually reached; terminal checkpoints resolve to where the build stopped. */
export function reachedPhase(execution: ExecutionRecord): ExecutionPhase | null {
  const progress = execution.progress;
  if (!progress) return execution.status === 'running' ? 'planning' : null;
  if (phaseIndex(progress.checkpoint) >= 0) return progress.checkpoint;
  const history = [...progress.history].reverse().find((item) => phaseIndex(item.checkpoint) >= 0);
  if (history) return history.checkpoint;
  const failedTask = progress.failure?.taskId;
  if (failedTask) return STAGE_OF_TASK[failedTask] === 'preview' ? 'preview_starting' : 'implementing';
  return null;
}

export function taskKind(status: TaskActivityStatus, terminal: boolean): StatusKind {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'failed';
  if (status === 'blocked') return 'blocked';
  if (status === 'queued') return terminal ? 'pending' : 'queued';
  return terminal ? 'cancelled' : 'running';
}

function taskStateLabel(kind: StatusKind, status: TaskActivityStatus): string {
  if (kind === 'running') return status === 'verifying' ? 'Verifying' : status === 'repairing' ? 'Repairing' : status === 'retrying' ? 'Retrying' : 'Running';
  return STATUS_LABEL[kind];
}

export const STATUS_LABEL: Record<StatusKind, string> = {
  running: 'Running',
  success: 'Completed',
  warning: 'Needs attention',
  failed: 'Failed',
  pending: 'Not reached',
  queued: 'Queued',
  blocked: 'Blocked',
  cancelled: 'Stopped',
  stale: 'Stale',
};

export function planTask(execution: ExecutionRecord, task: ExecutionTaskSnapshot): PlanTask {
  const terminal = execution.status !== 'running';
  let kind = taskKind(task.status, terminal);
  if (kind !== 'success' && stoppedByUser(execution) && (task.id === execution.progress?.failure?.taskId)) kind = 'cancelled';
  const trace = traceFor(execution, task.id);
  const rows = trace ? checkRows(trace.verificationRuns, task.id, terminal) : [];
  const failed = rows.find((row) => row.kind === 'failed');
  return {
    id: task.id,
    label: taskArea(task),
    title: task.title,
    specialist: task.specialist,
    kind,
    stateLabel: taskStateLabel(kind, task.status),
    target: task.target,
    modelTurns: trace ? trace.modelCalls : null,
    filesChanged: trace?.filesChanged ?? [],
    checks: { passed: rows.filter((row) => row.kind === 'success').length, failed: rows.filter((row) => row.kind === 'failed').length, total: rows.length },
    failedCheck: failed ? failed.label : null,
  };
}

export function buildPlan(execution: ExecutionRecord | null): PlanStage[] {
  if (!execution) return [];
  const terminal = execution.status !== 'running';
  const reached = reachedPhase(execution);
  const current = reached ? phaseIndex(reached) : -1;
  const sawRepair = reached === 'repairing' || Boolean(execution.progress?.history.some((item) => item.checkpoint === 'repairing'));
  const ready = execution.status === 'ready';
  const stopKind: StatusKind = execution.status === 'paused' ? 'blocked' : stoppedByUser(execution) ? 'cancelled' : execution.status === 'blocked' ? 'blocked' : 'failed';
  const tasks = executionTasks(execution).map((task) => planTask(execution, task));
  const stages: PlanStage[] = [];
  for (const stage of STAGES) {
    if (stage.optional && !sawRepair) continue;
    const indexes = stage.phases.map(phaseIndex);
    const min = Math.min(...indexes);
    const max = Math.max(...indexes);
    let kind: StatusKind;
    if (ready) kind = 'success';
    else if (current > max) kind = 'success';
    else if (current >= min) kind = terminal ? stopKind : 'running';
    else kind = terminal ? 'pending' : 'queued';
    const owned = tasks.filter((task) => (STAGE_OF_TASK[task.id] ?? 'build') === stage.id);
    if (owned.length && !ready) {
      if (owned.some((task) => task.kind === 'failed')) kind = 'failed';
      else if (owned.some((task) => task.kind === 'running')) kind = 'running';
      else if (kind === 'pending' && owned.some((task) => task.kind === 'success')) kind = terminal ? stopKind : 'running';
    }
    stages.push({ id: stage.id, label: stage.label, kind, stateLabel: STATUS_LABEL[kind], tasks: owned });
  }
  return stages;
}

export function activeArea(execution: ExecutionRecord | null): string | null {
  const task = execution?.progress?.activeTask;
  if (!task || execution?.status !== 'running') return null;
  return taskArea(task);
}

// ---------------------------------------------------------------- failure

export type FailureView = {
  code: string;
  title: string;
  summary: string;
  explanation: string;
  message: string;
  taskId: string | null;
  area: string | null;
  failedCheck: CheckRow | null;
  counts: TestCounts | null;
  lastActivity: string | null;
  modelTurns: number | null;
  stopped: boolean;
  paused: boolean;
};

const PREVIEW_COPY: Record<string, string> = {
  PREVIEW_MIGRATION_FAILED: 'The database schema could not be applied in the preview.',
  PREVIEW_BACKEND_START_FAILED: 'The backend did not start in the preview.',
  PREVIEW_BACKEND_UNHEALTHY: 'The backend started but failed its health check.',
  PREVIEW_FRONTEND_BUILD_FAILED: 'The frontend could not be built for the preview.',
  PREVIEW_FRONTEND_START_FAILED: 'The frontend did not start in the preview.',
  PREVIEW_FRONTEND_UNHEALTHY: 'The frontend started but failed its health check.',
  PREVIEW_RUNTIME_TIMEOUT: 'The preview runtime did not become healthy in time.',
  PREVIEW_IMAGE_PULL_FAILED: 'A preview runtime image could not be pulled.',
  PREVIEW_DATABASE_START_FAILED: 'The preview database did not start.',
  PREVIEW_NETWORK_FAILED: 'The preview network could not be created.',
  PREVIEW_ARTIFACTS_MISSING: 'The generated code is missing files the preview needs.',
  INFRASTRUCTURE_UNAVAILABLE: 'Build infrastructure was unavailable, so the preview could not start.',
  API_CONTRACT_DIVERGENCE: 'The running API did not match its OpenAPI contract.',
  QUALITY_GATE: 'The application ran, but did not pass the ready checks.',
};

export function failureExplanation(code: string, area: string | null): string {
  const subject = area ? area.toLowerCase() : 'build';
  switch (code) {
    case 'REPAIR_DECISION_REQUIRED': return `Deplai could not safely repair the ${subject} automatically.`;
    case 'IMPLEMENTATION_DECISION_REQUIRED': return `Deplai could not decide how to finish the ${subject} and stopped instead of guessing.`;
    case 'IMPLEMENTATION_BLOCKED': return `The ${subject} specialist reported a blocker it could not resolve.`;
    case 'AGENT_NON_PROGRESS': return `The ${subject} specialist repeated the same action without making progress.`;
    case 'ITERATION_LIMIT': return `The ${subject} specialist used all of its turns before finishing.`;
    case 'TOKEN_BUDGET_EXCEEDED': return `The ${subject} task exceeded its model token budget.`;
    case 'TOOL_CALL_LIMIT_EXCEEDED': return `The ${subject} task used all of its tool calls.`;
    case 'TIMEOUT': return `The ${subject} task ran past its time limit.`;
    case 'VERIFICATION_FAILED': return `${capitalize(subject)} verification failed and could not be repaired.`;
    case 'VERIFICATION_UNAVAILABLE': return 'A required verification command could not run in this environment.';
    case 'VERIFICATION_EVIDENCE_INVALID': return `The ${subject} verification evidence did not match the current files.`;
    case 'VERIFICATION_REQUIRED': return `The ${subject} task finished without running its required checks.`;
    case 'PROVIDER_UNAVAILABLE': return 'The model provider was unavailable. A retry later may succeed.';
    case 'CONTENT_FILTER': return 'The model provider filtered a response.';
    case 'MODEL_ERROR': return 'The model returned an error.';
    case 'MISSING_ARTIFACT':
    case 'NO_IMPLEMENTATION': return `The ${subject} task did not write the files it was required to produce.`;
    case 'MISSING_PREVIEW': return 'The build finished without producing a preview.';
    case 'STOPPED': return 'You stopped this build.';
    case 'RECOVERY_REQUIRED': return 'The build worker stopped responding. Retry to start it again.';
    case 'AGENT_CANCELLED': return 'The build was cancelled.';
    default: return PREVIEW_COPY[code] || 'The build stopped before it was ready.';
  }
}

export function failureView(execution: ExecutionRecord | null): FailureView | null {
  if (!execution || execution.status === 'running' || execution.status === 'ready') return null;
  const progressFailure = execution.progress?.failure ?? null;
  const diagnosticFailure = execution.diagnostics?.failure ?? null;
  const code = progressFailure?.code || diagnosticFailure?.code || (execution.status === 'paused' ? 'BUILD_PAUSED' : 'BUILD_BLOCKED');
  const taskId = progressFailure?.taskId ?? diagnosticFailure?.taskId ?? null;
  const task = taskId ? executionTasks(execution).find((item) => item.id === taskId) ?? { id: taskId, specialist: progressFailure?.specialist ?? diagnosticFailure?.specialist ?? '', title: taskId } : null;
  const area = task ? taskArea(task) : null;
  const trace = taskId ? traceFor(execution, taskId) : null;
  const rows = trace ? checkRows(trace.verificationRuns, taskId!, true) : [];
  const failedCheck = rows.find((row) => row.kind === 'failed') ?? null;
  const stopped = code === 'STOPPED';
  const paused = execution.status === 'paused';
  const explanation = failureExplanation(code, area);
  const title = stopped ? 'Build stopped' : paused ? 'Build paused' : area ? `${area} build stopped` : 'Build stopped';
  const summary = failedCheck
    ? `${failedCheck.label} failed during ${area ? area.toLowerCase() : 'build'} verification.`
    : explanation;
  return {
    code,
    title,
    summary,
    explanation,
    message: progressFailure?.message || diagnosticFailure?.message || execution.note || '',
    taskId,
    area,
    failedCheck,
    counts: failedCheck?.counts ?? null,
    lastActivity: progressFailure?.lastActivity ?? null,
    modelTurns: trace?.modelCalls ?? null,
    stopped,
    paused,
  };
}

/** The accepted specification a retry would rebuild, or null when the server would refuse. */
export function retryTarget(workspace: ConversationWorkspace): ClarificationRecord | null {
  const status = workspace.conversation.status;
  if (status !== 'blocked' && status !== 'paused') return null;
  const clarifications = [...workspace.clarifications].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const latest = clarifications.at(-1);
  if (!latest) return null;
  if (latest.status !== 'accepted' && latest.questions.length > 0) return null;
  const specified = workspace.messages.find((item) => item.kind === 'understanding' && item.refId === latest.id)?.sequence ?? 0;
  if (workspace.messages.some((item) => item.kind === 'request' && item.sequence > specified)) return null;
  return latest;
}

// ---------------------------------------------------------------- transcript

export type TranscriptItem =
  | { type: 'request'; id: string; message: MessageRecord }
  | { type: 'answers'; id: string; message: MessageRecord }
  | { type: 'questions'; id: string; clarificationId: string }
  | { type: 'execution'; id: string; executionId: string | null; retry: boolean; fix?: boolean; modify?: boolean; errors: MessageRecord[]; startedAt: string }
  | { type: 'notice'; id: string; message: MessageRecord }
  | { type: 'error'; id: string; message: MessageRecord };

/**
 * Orders the durable transcript. Each build milestone becomes one execution
 * block; the execution is the one created for that clarification after the
 * milestone and before the next milestone.
 */
export function transcriptItems(workspace: Pick<ConversationWorkspace, 'messages' | 'executions'>): TranscriptItem[] {
  const messages = [...workspace.messages].sort((a, b) => a.sequence - b.sequence);
  const milestones = messages.filter((item) => item.kind === 'milestone');
  const clarificationRefs = new Set(messages.filter((item) => item.kind === 'clarification' && item.refId).map((item) => item.refId));
  const executions = sortedExecutions(workspace);
  const claimed = new Set<string>();
  const windows = milestones.map((milestone, index) => {
    const next = milestones[index + 1];
    const execution = executions.find((item) => !claimed.has(item.id)
      && item.clarificationId === milestone.refId
      && item.createdAt >= milestone.createdAt
      && (!next || item.createdAt < next.createdAt)) ?? null;
    if (execution) claimed.add(execution.id);
    return { milestone, next, execution };
  });
  const absorbed = new Set<string>();
  const errorsFor = new Map<string, MessageRecord[]>();
  for (const window of windows) {
    const inWindow = messages.filter((item) => item.sequence > window.milestone.sequence && (!window.next || item.sequence < window.next.sequence));
    const errors: MessageRecord[] = [];
    for (const item of inWindow) {
      const ownRef = item.refId === window.execution?.id || item.refId === null || item.refId === window.milestone.refId;
      if ((item.kind === 'files' || item.kind === 'completion') && item.refId === window.execution?.id) absorbed.add(item.id);
      if (item.kind === 'error' && ownRef) {
        absorbed.add(item.id);
        errors.push(item);
      }
      if (item.kind === 'request' || item.kind === 'change') break;
    }
    errorsFor.set(window.milestone.id, errors);
  }
  const items: TranscriptItem[] = [];
  for (const message of messages) {
    if (absorbed.has(message.id)) continue;
    switch (message.kind) {
      case 'request':
      case 'change': items.push({ type: 'request', id: message.id, message }); break;
      case 'answers': items.push({ type: 'answers', id: message.id, message }); break;
      case 'understanding':
        if (message.refId && clarificationRefs.has(message.refId)) break;
        if (message.refId) items.push({ type: 'questions', id: message.id, clarificationId: message.refId });
        break;
      case 'clarification':
        if (message.refId) items.push({ type: 'questions', id: message.id, clarificationId: message.refId });
        break;
      case 'milestone': {
        const window = windows.find((item) => item.milestone.id === message.id);
        items.push({
          type: 'execution',
          id: message.id,
          executionId: window?.execution?.id ?? null,
          retry: /retrying/i.test(message.body),
          fix: /^fixing build/i.test(message.body),
          modify: /^changing build/i.test(message.body),
          errors: errorsFor.get(message.id) ?? [],
          startedAt: message.createdAt,
        });
        break;
      }
      case 'error': items.push({ type: 'error', id: message.id, message }); break;
      case 'notice': items.push({ type: 'notice', id: message.id, message }); break;
      default: break;
    }
  }
  const orphans = executions.filter((item) => !claimed.has(item.id));
  for (const execution of orphans) {
    items.push({ type: 'execution', id: `orphan:${execution.id}`, executionId: execution.id, retry: false, errors: [], startedAt: execution.createdAt });
  }
  return items;
}

// ---------------------------------------------------------------- files

/** A file listed for the selected revision. Contents are fetched on demand from the durable store. */
export type WorkspaceFile = { path: string; size: number | null; change: 'new' | 'changed' | 'unchanged' | null; generated: boolean };
export type FileSet = {
  files: WorkspaceFile[];
  /** Contents can be opened: the revision (or legacy copy) is durably stored. */
  retained: boolean;
  source: 'revision' | 'legacy' | 'manifest' | 'trace' | 'loading' | 'none';
  /** Revision whose contents are listed; `legacy` for pre-revision builds. */
  revisionId: string | null;
  baseline: string | null;
  error: string;
};

export type RevisionLoadState = { view: ExecutionRevisionView | null; load: 'idle' | 'loading' | 'ready' | 'error'; error: string };

export function executionFiles(workspace: ConversationWorkspace, execution: ExecutionRecord | null, revision: RevisionLoadState): FileSet {
  const empty = { files: [], retained: false, revisionId: null, baseline: null, error: '' };
  if (!execution) return { ...empty, source: 'none' };
  const view = revision.view?.executionId === execution.id ? revision.view : null;
  if (view && view.source !== 'none') {
    return {
      files: view.files.map((file) => ({ path: file.path, size: file.size, change: file.change, generated: file.generated })),
      retained: true,
      source: view.source,
      revisionId: view.source === 'legacy' ? 'legacy' : view.selected?.revisionId ?? null,
      baseline: view.baseline?.label ?? null,
      error: '',
    };
  }
  if (!view && revision.load === 'loading' && workspace.revisions?.[execution.id]) return { ...empty, source: 'loading' };
  const error = revision.load === 'error' ? revision.error : '';
  const manifest = workspace.messages.find((item) => item.kind === 'files' && item.refId === execution.id);
  if (manifest?.body) {
    return { ...empty, error, source: 'manifest', files: manifest.body.split('\n').filter(Boolean).map((path) => ({ path, size: null, change: null, generated: path.startsWith('.deplai/') })) };
  }
  const changed = [...new Set((execution.diagnostics?.agentTraces ?? []).flatMap((trace) => trace.filesChanged))];
  if (changed.length) return { ...empty, error, source: 'trace', files: changed.map((path) => ({ path, size: null, change: null, generated: false })) };
  return { ...empty, error, source: 'none' };
}

/** Durable file count for a build without loading its revision view. */
export function storedFileCount(workspace: Pick<ConversationWorkspace, 'revisions'>, execution: ExecutionRecord | null): number | null {
  return execution ? workspace.revisions?.[execution.id]?.fileCount ?? null : null;
}

export type FileNode = { name: string; path: string; children: FileNode[]; file: WorkspaceFile | null };

export function fileTree(files: WorkspaceFile[]): FileNode[] {
  const root: FileNode = { name: '', path: '', children: [], file: null };
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    parts.forEach((part, index) => {
      const path = parts.slice(0, index + 1).join('/');
      let child = node.children.find((item) => item.name === part);
      if (!child) {
        child = { name: part, path, children: [], file: null };
        node.children.push(child);
      }
      if (index === parts.length - 1) child.file = file;
      node = child;
    });
  }
  const sort = (nodes: FileNode[]): FileNode[] => nodes
    .map((node) => ({ ...node, children: sort(node.children) }))
    .sort((a, b) => Number(Boolean(a.file) && !a.children.length) - Number(Boolean(b.file) && !b.children.length) || a.name.localeCompare(b.name));
  return sort(root.children);
}

// ---------------------------------------------------------------- contracts

export type ApiEndpoint = { method: string; path: string; operationId: string; auth: boolean; parameters: string[]; body: boolean; responses: string[] };

export const API_CONTRACT_PATH = '.deplai/contracts/api.openapi.json';
export const DATABASE_CONTRACT_PATH = '.deplai/contracts/database.json';

export function apiEndpoints(raw: string | null | undefined): ApiEndpoint[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { paths?: Record<string, Record<string, { operationId?: string; security?: unknown; parameters?: Array<{ name?: string; in?: string }>; requestBody?: unknown; responses?: Record<string, unknown> }>> };
    const endpoints: ApiEndpoint[] = [];
    for (const [path, operations] of Object.entries(parsed.paths ?? {})) {
      for (const [method, operation] of Object.entries(operations ?? {})) {
        if (!/^(get|post|put|patch|delete)$/i.test(method) || !operation) continue;
        endpoints.push({
          method: method.toUpperCase(),
          path,
          operationId: typeof operation.operationId === 'string' ? operation.operationId : '',
          auth: Array.isArray(operation.security) ? operation.security.length > 0 : operation.security === true,
          parameters: (operation.parameters ?? []).map((item) => `${item.name ?? ''}${item.in ? ` (${item.in})` : ''}`).filter(Boolean),
          body: Boolean(operation.requestBody),
          responses: Object.keys(operation.responses ?? {}),
        });
      }
    }
    return endpoints;
  } catch {
    return null;
  }
}

export type DatabaseTable = {
  name: string;
  columns: Array<{ name: string; type: string; nullable: boolean; primaryKey: boolean; unique: boolean; references: string | null; enumValues: string[]; defaultValue: string | null; generation: string | null }>;
  checks: string[];
  indexes: string[];
};

export function databaseTables(raw: string | null | undefined): { engine: string | null; tables: DatabaseTable[] } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { engine?: unknown; tables?: Array<{ name?: unknown; columns?: Array<Record<string, unknown>>; checks?: unknown[]; indexes?: unknown[] }> };
    const tables = (parsed.tables ?? []).filter((table) => typeof table.name === 'string').map((table) => ({
      name: table.name as string,
      columns: (table.columns ?? []).filter((column) => typeof column.name === 'string').map((column) => ({
        name: column.name as string,
        type: typeof column.type === 'string' ? column.type : '',
        nullable: column.nullable === true,
        primaryKey: column.primaryKey === true,
        unique: column.unique === true,
        references: typeof column.references === 'string' ? column.references : null,
        enumValues: Array.isArray(column.enumValues) ? column.enumValues.filter((item): item is string => typeof item === 'string') : [],
        defaultValue: typeof column.default === 'string' ? column.default : null,
        generation: typeof column.generation === 'string' ? column.generation : null,
      })),
      checks: (table.checks ?? []).filter((item): item is string => typeof item === 'string'),
      indexes: (table.indexes ?? []).filter((item): item is string => typeof item === 'string'),
    }));
    return { engine: typeof parsed.engine === 'string' ? parsed.engine : null, tables };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- logs

export type LogLevel = 'info' | 'success' | 'warn' | 'error';
export type LogEntry = { id: string; at: string; category: LogCategory; level: LogLevel; source: string; text: string };

export function executionLog(workspace: ConversationWorkspace, execution: ExecutionRecord | null, runtime: AgentRuntimeView | null, gate: RuntimeGateEvidence | null = null): LogEntry[] {
  if (!execution) return [];
  const entries: Array<LogEntry & { order: number }> = [];
  let order = 0;
  const push = (entry: LogEntry) => entries.push({ ...entry, order: order++ });
  const tasks = executionTasks(execution);
  const taskOf = (taskId: string | null) => (taskId ? tasks.find((item) => item.id === taskId) ?? { id: taskId, specialist: '' } : null);

  for (const message of workspace.messages) {
    const owned = message.refId === execution.id || (message.kind === 'milestone' && message.refId === execution.clarificationId && message.createdAt <= execution.createdAt);
    if (!owned || message.kind === 'files') continue;
    push({ id: `message:${message.id}`, at: message.createdAt, category: 'agent', level: message.kind === 'error' ? 'error' : message.kind === 'completion' ? 'success' : 'info', source: 'Deplai', text: message.body.split('\n')[0].slice(0, 400) });
  }
  for (const mark of execution.progress?.history ?? []) {
    const task = taskOf(mark.taskId);
    const level: LogLevel = mark.checkpoint === 'failed' || mark.checkpoint === 'blocked' ? 'error' : mark.checkpoint === 'paused' ? 'warn' : mark.checkpoint === 'ready' ? 'success' : 'info';
    push({ id: `mark:${mark.eventId}`, at: mark.at, category: task ? areaCategory(task) : 'agent', level, source: task ? taskArea(task) : 'Pipeline', text: mark.label });
  }
  for (const trace of execution.diagnostics?.agentTraces ?? []) {
    const task = taskOf(trace.taskId) ?? { id: trace.taskId, specialist: trace.specialist };
    const category = areaCategory(task);
    const area = taskArea({ ...task, specialist: trace.specialist });
    const started = tasks.find((item) => item.id === trace.taskId)?.startedAt ?? execution.createdAt;
    for (const run of trace.verificationRuns) {
      if (run.state === 'pending') continue;
      const counts = testCounts(run.summary);
      const tally = counts ? ` · ${counts.passed} passed${counts.failed ? `, ${counts.failed} failed` : ''}${counts.errors ? `, ${counts.errors} errors` : ''}` : '';
      push({
        id: `check:${trace.taskId}:${run.id}:${run.command.join(' ')}`,
        at: run.startedAt ?? started ?? execution.updatedAt,
        category,
        level: run.state === 'passed' ? 'success' : run.state === 'failed' ? 'error' : run.state === 'skipped' ? 'warn' : 'info',
        source: area,
        text: `${checkLabel(run.command)} ${run.state}${run.exitCode != null ? ` (exit ${run.exitCode})` : ''}${tally}${run.summary && run.state === 'failed' ? ` — ${run.summary.slice(-400)}` : ''}`,
      });
    }
    const finished = started ? new Date(Date.parse(started) + trace.durationMs).toISOString() : execution.updatedAt;
    if (trace.filesChanged.length) {
      push({ id: `files:${trace.taskId}`, at: finished, category, level: 'info', source: area, text: `Changed ${trace.filesChanged.length} file${trace.filesChanged.length === 1 ? '' : 's'}: ${trace.filesChanged.join(', ')}` });
    }
    push({
      id: `trace:${trace.taskId}`,
      at: finished,
      category,
      level: trace.status === 'completed' ? 'success' : 'error',
      source: area,
      text: `${area} ${trace.status}${trace.code ? ` (${trace.code})` : ''} · ${trace.modelCalls} model turns · ${trace.toolCallsUsed} tool calls · ${formatMs(trace.durationMs)}`,
    });
  }
  const live = runtime && runtime.executionId === execution.id ? runtime : null;
  const stored = !live && gate && gate.executionId === execution.id ? gate : null;
  const source = live ?? stored;
  if (source) {
    const failure = live ? live.failure : stored!.failure;
    const last = source.stages.at(-1)?.at ?? (live ? live.startedAt : stored!.recordedAt);
    for (const stage of source.stages) push({ id: `stage:${stage.stage}:${stage.at}`, at: stage.at, category: 'runtime', level: 'info', source: 'Runtime', text: stage.stage });
    if (failure) push({ id: `runtime-failure:${failure.code}`, at: last, category: 'runtime', level: 'error', source: 'Runtime', text: `${failure.code}: ${failure.message}` });
    for (const stream of ['router', 'postgres', 'api', 'web'] as const) {
      source.logs[stream].forEach((line, index) => push({
        id: `runtime:${stream}:${index}:${line.length}`,
        at: last,
        category: 'runtime',
        level: /\b(error|failed|traceback|exception)\b/i.test(line) ? 'error' : /\bwarn(ing)?\b/i.test(line) ? 'warn' : 'info',
        source: RUNTIME_STREAM_LABEL[stream],
        text: line,
      }));
    }
  }
  return entries
    .sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order)
    .map(({ id, at, category, level, source, text }) => ({ id, at, category, level, source, text }));
}

const RUNTIME_STREAM_LABEL = { router: 'Router', postgres: 'PostgreSQL', api: 'API', web: 'Web' } as const;

// ---------------------------------------------------------------- preview

export type PreviewView = {
  kind: StatusKind;
  label: string;
  detail: string;
  src: string | null;
  runtimeObserved: boolean;
  document: boolean;
  /** Revision the preview is serving, when the runtime reports one. */
  revisionId: string | null;
};

const shortRevision = (revision: string | null) => revision ? revision.slice(0, 7) : null;

/**
 * Mounts only a preview that belongs to this build. A finished build's runtime must also
 * serve the build's own revision; the latest preview is never substituted for another build.
 */
export function previewView(execution: ExecutionRecord | null, runtime: AgentRuntimeView | null, revisionId: string | null = null): PreviewView {
  const base = { runtimeObserved: false, document: false, revisionId: null };
  if (!execution) return { ...base, kind: 'pending', label: 'No preview yet', detail: 'A preview opens after a build passes its checks.', src: null };
  const observed = Boolean(runtime && runtime.executionId === execution.id);
  const served = observed ? runtime!.revisionId ?? null : null;
  const decision = execution.previewUrl ? previewMountDecision({ previewUrl: execution.previewUrl, executionId: execution.id }) : null;
  const document = Boolean(execution.previewUrl && !/^https?:\/\//i.test(execution.previewUrl));
  const expected = shortRevision(revisionId);
  const none = `No active preview for ${expected ? `revision ${expected}` : 'this build'}.`;
  if (decision?.mount) {
    if (document) return { ...base, kind: 'success', label: 'Live', detail: 'Document preview served by DeplAI for this build.', src: decision.src, document: true };
    const mismatch = observed && execution.status !== 'running' && revisionId && served && served !== revisionId;
    if (mismatch) return { ...base, kind: 'warning', label: 'Different revision', detail: `The running preview serves revision ${shortRevision(served)}, not this build's revision ${expected}. ${none}`, src: null, runtimeObserved: true, revisionId: served };
    if (observed && runtime!.status === 'healthy') return { ...base, kind: 'success', label: 'Healthy', detail: `The preview runtime for this build is healthy${served ? ` and serving revision ${shortRevision(served)}` : ''}.`, src: decision.src, runtimeObserved: true, revisionId: served };
    if (observed && runtime!.status === 'failed') return { ...base, kind: 'failed', label: 'Failed', detail: runtime!.failure ? failureExplanation(runtime!.failure.code, null) : 'The preview runtime failed.', src: null, runtimeObserved: true, revisionId: served };
    if (observed && runtime!.status === 'stopped') return { ...base, kind: 'cancelled', label: 'Stopped', detail: `The preview runtime for this build has stopped. ${none} Retry the build to start a new preview.`, src: null, runtimeObserved: true, revisionId: served };
    if (observed) return { ...base, kind: 'running', label: 'Starting', detail: 'The preview runtime is starting.', src: null, runtimeObserved: true, revisionId: served };
    return { ...base, kind: 'stale', label: 'Not running', detail: `${none} This Connector process has no running preview for this build, for example after a restart. Retry the build to start one.`, src: null };
  }
  if (execution.previewUrl && decision && !decision.mount) {
    return { ...base, kind: 'warning', label: 'Unavailable', detail: decision.reason, src: null, runtimeObserved: observed };
  }
  if (observed) {
    if (runtime!.status === 'failed') return { ...base, kind: 'failed', label: 'Failed', detail: runtime!.failure ? failureExplanation(runtime!.failure.code, null) : 'The preview runtime failed.', src: null, runtimeObserved: true, revisionId: served };
    if (runtime!.status === 'stopped') return { ...base, kind: 'cancelled', label: 'Stopped', detail: `The preview runtime stopped before this build was ready. ${none}`, src: null, runtimeObserved: true, revisionId: served };
    return { ...base, kind: 'running', label: 'Starting', detail: runtime!.stages.at(-1)?.stage ?? 'The preview runtime is starting.', src: null, runtimeObserved: true, revisionId: served };
  }
  if (execution.status === 'running') return { ...base, kind: 'queued', label: 'Not started', detail: 'The preview starts after the build passes its checks.', src: null };
  return { ...base, kind: 'pending', label: 'No preview', detail: execution.status === 'ready' ? `This build did not deliver a preview URL. ${none}` : `This build stopped without a running preview. ${none}`, src: null };
}

// ---------------------------------------------------------------- composer

export type AgentMode = 'build' | 'modify' | 'debug';
export type ContextChip = { id: string; kind: 'failure' | 'task' | 'file' | 'revision'; label: string; text: string };

export const REQUEST_LIMIT = 2000;

/**
 * The backend accepts one product request per turn and builds from that text
 * alone, so Modify and Debug carry the original request forward explicitly.
 */
export function composeRequest(mode: AgentMode, text: string, context: ContextChip[], originalRequest: string): string {
  const note = text.trim();
  const lines = context.map((chip) => `- ${chip.text}`).join('\n');
  const tail = lines ? `\n\nContext:\n${lines}` : '';
  if (mode === 'build' || !originalRequest.trim()) return `${note}${tail}`.slice(0, REQUEST_LIMIT);
  const lead = mode === 'modify' ? 'Change requested:' : 'Fix the previous build failure.';
  const change = `\n\n${lead}${note ? ` ${note}` : ''}${tail}`;
  const room = Math.max(0, REQUEST_LIMIT - change.length);
  const base = originalRequest.trim().length > room ? `${originalRequest.trim().slice(0, Math.max(0, room - 1))}…` : originalRequest.trim();
  return `${base}${change}`.slice(0, REQUEST_LIMIT);
}

/** A change request applied in place to a finished build: the change and its context only. */
export function composeChange(text: string, context: ContextChip[]): string {
  const lines = context.map((chip) => `- ${chip.text}`).join('\n');
  return `${text.trim()}${lines ? `\n\nContext:\n${lines}` : ''}`.slice(0, REQUEST_LIMIT);
}

/** Mirrors the server's modifyOf rules: the newest finished build with a stored revision, while nothing is running. */
export function modifyTarget(workspace: Pick<ConversationWorkspace, 'conversation' | 'executions' | 'revisions'>): ExecutionRecord | null {
  const status = workspace.conversation.status;
  if (status !== 'done' && status !== 'blocked' && status !== 'paused') return null;
  return sortedExecutions(workspace).filter((item) => item.status === 'ready' && workspace.revisions?.[item.id]?.source === 'revision').at(-1) ?? null;
}

export function latestRequest(workspace: Pick<ConversationWorkspace, 'clarifications'>): string {
  const accepted = [...workspace.clarifications].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  return accepted?.requestText ?? '';
}

export function failureChip(failure: FailureView, execution: ExecutionRecord, number: number): ContextChip {
  const check = failure.failedCheck;
  const counts = failure.counts ? ` (${failure.counts.passed} passed, ${failure.counts.failed} failed, ${failure.counts.errors} errors)` : '';
  const evidence = check?.summary ? ` Last output: ${check.summary.slice(-300)}` : '';
  return {
    id: `failure:${execution.id}`,
    kind: 'failure',
    label: `${failure.area ?? 'Build'} failure${check ? ` · ${check.label}` : ''}`,
    text: `Build ${number} ${failure.area ? `${failure.area.toLowerCase()} ` : ''}stopped with ${failure.code}. ${failure.summary}${check ? ` ${check.label}${counts}.` : ''}${evidence}`.slice(0, 700),
  };
}

// ---------------------------------------------------------------- helpers

export function humanize(value: string) {
  const text = value.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? capitalize(text) : value;
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function formatMs(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export function formatClock(iso: string | null | undefined) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return '';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function dayGroup(iso: string, now = Date.now()): 'Today' | 'Yesterday' | 'Earlier' {
  const then = new Date(iso);
  const today = new Date(now);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).valueOf();
  const value = then.valueOf();
  if (!Number.isFinite(value)) return 'Earlier';
  if (value >= start) return 'Today';
  if (value >= start - 86_400_000) return 'Yesterday';
  return 'Earlier';
}
