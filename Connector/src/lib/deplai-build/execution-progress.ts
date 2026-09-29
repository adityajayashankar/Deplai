import {
  ACTIVITY_KINDS,
  EXECUTION_PHASES,
  TASK_ACTIVITY_STATUSES,
  type ActivityKind,
  type ConversationWorkspace,
  type ExecutionPhase,
  type ExecutionProgress,
  type ExecutionProgressMark,
  type ExecutionTaskSnapshot,
  type TaskActivityStatus,
} from './conversation-types';

/** One place for liveness numbers. Heartbeat is worker life; progress is a real state change. */
export const RUNTIME_STAGE_LABELS = [
  'Preparing preview environment',
  'Pulling runtime image',
  'Starting PostgreSQL',
  'Applying database schema',
  'Starting FastAPI',
  'Waiting for API health',
  'Starting Next.js',
  'Waiting for frontend',
  'Preview ready',
  'Running browser checks',
] as const;
export type RuntimeStageLabel = typeof RUNTIME_STAGE_LABELS[number];

export function isRuntimeStage(value: string): value is RuntimeStageLabel {
  return (RUNTIME_STAGE_LABELS as readonly string[]).includes(value);
}

export function runtimeStageNotice(stage: RuntimeStageLabel): ActivityNotice {
  const browser = stage === 'Running browser checks';
  const ready = stage === 'Preview ready';
  return {
    checkpoint: browser ? 'rendering' : 'preview_starting',
    status: 'running',
    activity: browser ? 'capturing_screenshot' : ready ? 'waiting_for_preview' : 'starting_preview',
    taskTitle: stage,
    taskId: browser ? 'task-browser' : 'task-preview-runtime',
    specialist: browser ? 'browser-qa' : 'runtime-engineer',
    taskStatus: 'running',
  };
}

export const EXECUTION_LIVENESS = {
  heartbeatIntervalMs: 12_000,
  warningAfterMs: 30_000,
  staleAfterMs: 75_000,
  leaseMs: 90_000,
  historyLimit: 16,
  taskLimit: 24,
} as const;

export type ProgressSignal =
  | {
    kind: 'heartbeat';
    at: string;
    executionId: string;
    conversationId: string;
    workerId: string;
    leaseMs: number;
  }
  | {
    kind: 'progress';
    sequence: number;
    at: string;
    executionId: string;
    conversationId: string;
    specId: string;
    specVersion: number;
    workerId: string;
    checkpoint: ExecutionPhase;
    status: ExecutionProgress['status'];
    activity: ActivityKind | null;
    target: string | null;
    taskId: string | null;
    specialist: string | null;
    taskTitle: string | null;
    taskStatus: TaskActivityStatus | null;
    tasks: Array<Pick<ExecutionTaskSnapshot, 'id' | 'title' | 'specialist' | 'status'>> | null;
    attempt: number | null;
    attemptLimit: number | null;
    findingCount: number | null;
    failure: ExecutionProgress['failure'];
  };

export type ActivityNotice = {
  checkpoint?: ExecutionPhase;
  status?: ExecutionProgress['status'];
  activity?: ActivityKind | null;
  target?: string | null;
  taskId?: string | null;
  specialist?: string | null;
  taskTitle?: string | null;
  taskStatus?: TaskActivityStatus | null;
  tasks?: Array<Pick<ExecutionTaskSnapshot, 'id' | 'title' | 'specialist' | 'status'>> | null;
  attempt?: number | null;
  attemptLimit?: number | null;
  findingCount?: number | null;
  failure?: ExecutionProgress['failure'];
};

export type RuntimeActivityEvent = {
  kind: 'model' | 'model_done' | 'retry' | 'tool' | 'file' | 'verification' | 'phase';
  tool?: string;
  target?: string | null;
  attempt?: number;
  attemptLimit?: number;
  verification?: 'running' | 'passed' | 'failed';
  phase?: 'implementing' | 'verifying' | 'repairing' | 'finalizing';
};

export type Liveness = 'alive' | 'delayed' | 'stale' | 'terminal' | 'idle';

export type TimelineState = 'done' | 'current' | 'queued' | 'failed' | 'blocked';

export type TimelineItem = {
  id: string;
  label: string;
  state: TimelineState;
  depth: 0 | 1;
};

export type ExecutionPresentation = {
  tone: 'progress' | 'waiting' | 'warning' | 'stale' | 'blocked' | 'failed' | 'paused' | 'ready' | 'idle';
  liveness: Liveness;
  eyebrow: string;
  headline: string;
  detail: string | null;
  elapsedLabel: string | null;
  activityLabel: string | null;
  heartbeatLabel: string | null;
  spinner: boolean;
  composerPlaceholder: string;
  inputEnabled: boolean;
  timeline: TimelineItem[];
  failure: {
    code: string;
    specialist: string | null;
    lastActivity: string | null;
    modelTurns: number | null;
  } | null;
  checkpoint: ExecutionPhase | null;
  executionId: string | null;
  showBlock: boolean;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  lastProgressAt: string | null;
};

const TERMINAL_STATUS = new Set<ExecutionProgress['status']>(['ready', 'blocked', 'paused', 'failed']);
const PHASE_ORDER: ExecutionPhase[] = [
  'understanding', 'clarifying', 'planning', 'architecting', 'task_graph', 'implementing', 'verifying',
  'preview_starting', 'rendering', 'product_review', 'visual_review', 'code_review', 'repairing', 'final_verification', 'ready',
];

const SPECIALIST_LABEL: Record<string, string> = {
  'database-architect': 'Database architect',
  'backend-engineer': 'Backend specialist',
  'frontend-engineer': 'Frontend specialist',
  'auth-rbac-engineer': 'Authentication specialist',
  'test-engineer': 'Test specialist',
  'browser-qa': 'Browser review',
  'visual-qa': 'Visual review',
  'debug-repair': 'Repair specialist',
  'queue-worker-engineer': 'Queue specialist',
  'storage-engineer': 'Storage specialist',
  'runtime-engineer': 'Runtime specialist',
};

export function projectRelativePath(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') return null;
  const normalized = value.replace(/\\/g, '/').trim();
  if (!normalized || normalized.length > 180 || normalized.includes('\0') || normalized.split('/').includes('..')) return null;
  const relative = /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('/')
    ? normalized.match(/(?:^|\/)((?:apps|src|database|packages|services|prisma)\/[A-Za-z0-9._/-]+)$/)?.[1] ?? ''
    : normalized.replace(/^\.\//, '');
  if (!relative || !/^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(relative)) return null;
  if (/(^|\/)\.env(?:\.|$)/i.test(relative) || /secret|credential/i.test(relative)) return null;
  return relative;
}

export function seedExecutionProgress(input: {
  executionId: string;
  conversationId: string;
  specId: string;
  specVersion: number;
  at: string;
  workerId: string;
  leaseMs?: number;
}): ExecutionProgress {
  const leaseMs = input.leaseMs ?? EXECUTION_LIVENESS.leaseMs;
  return {
    executionId: input.executionId,
    conversationId: input.conversationId,
    specId: input.specId,
    specVersion: input.specVersion,
    sequence: 1,
    status: 'running',
    checkpoint: 'planning',
    startedAt: input.at,
    lastHeartbeatAt: input.at,
    lastProgressAt: input.at,
    activityAt: input.at,
    workerId: input.workerId,
    leaseExpiresAt: new Date(Date.parse(input.at) + leaseMs).toISOString(),
    activeTask: null,
    tasks: [],
    activity: 'preparing',
    activityTarget: null,
    attempt: null,
    attemptLimit: null,
    findingCount: null,
    failure: null,
    history: [mark(1, input.executionId, 'planning', 'Planning application', input.at, null)],
  };
}

export function reduceProgress(current: ExecutionProgress | null, signal: ProgressSignal): { progress: ExecutionProgress | null; changed: boolean } {
  if (signal.kind === 'heartbeat') {
    if (!current) return { progress: null, changed: false };
    if (current.executionId !== signal.executionId || current.conversationId !== signal.conversationId) return { progress: current, changed: false };
    if (TERMINAL_STATUS.has(current.status)) return { progress: current, changed: false };
    if (Date.parse(signal.at) < Date.parse(current.lastHeartbeatAt)) return { progress: current, changed: false };
    const leaseMs = Number.isFinite(signal.leaseMs) && signal.leaseMs > 0 ? signal.leaseMs : EXECUTION_LIVENESS.leaseMs;
    return {
      changed: true,
      progress: {
        ...current,
        workerId: signal.workerId.slice(0, 80),
        lastHeartbeatAt: signal.at,
        leaseExpiresAt: new Date(Date.parse(signal.at) + leaseMs).toISOString(),
      },
    };
  }
  if (!Number.isInteger(signal.sequence) || signal.sequence < 1) return { progress: current, changed: false };
  if (current && (current.executionId !== signal.executionId || current.conversationId !== signal.conversationId)) return { progress: current, changed: false };
  if (current && (current.specId !== signal.specId || current.specVersion !== signal.specVersion)) return { progress: current, changed: false };
  if (current && signal.sequence <= current.sequence) return { progress: current, changed: false };
  if (current && TERMINAL_STATUS.has(current.status)) return { progress: current, changed: false };
  const next = applyProgress(current, signal);
  return { progress: next, changed: true };
}

export function closeProgress(
  current: ExecutionProgress | null,
  input: {
    executionId: string;
    conversationId: string;
    specId: string;
    specVersion: number;
    status: 'ready' | 'blocked' | 'paused' | 'failed';
    at: string;
    failure?: ExecutionProgress['failure'];
    workerId?: string | null;
  },
): ExecutionProgress {
  if (current && TERMINAL_STATUS.has(current.status)) return current;
  const base = current ?? seedExecutionProgress({
    executionId: input.executionId,
    conversationId: input.conversationId,
    specId: input.specId,
    specVersion: input.specVersion,
    at: input.at,
    workerId: input.workerId || 'local',
  });
  const checkpoint: ExecutionPhase = input.status === 'ready' ? 'ready' : input.status;
  const tasks = base.tasks.map((task) => {
    if (task.status === 'completed') return task;
    if (input.status === 'ready') return { ...task, status: 'completed' as const, activity: null };
    if (task.id === (input.failure?.taskId || base.activeTask?.id)) {
      return { ...task, status: input.status === 'paused' ? 'blocked' as const : input.status, activity: null };
    }
    return task.status === 'running' || task.status === 'verifying' || task.status === 'repairing' || task.status === 'retrying'
      ? { ...task, status: 'queued' as const, activity: null }
      : task;
  });
  const sequence = base.sequence + 1;
  return {
    ...base,
    sequence,
    status: input.status,
    checkpoint,
    lastProgressAt: input.at,
    activityAt: input.at,
    activity: null,
    activeTask: null,
    tasks,
    failure: input.status === 'ready' ? null : input.failure ?? base.failure,
    history: pushHistory(base.history, mark(sequence, base.executionId, checkpoint, checkpointLabel(checkpoint), input.at, input.failure?.taskId ?? null)),
  };
}

export function abandonStaleProgress(progress: ExecutionProgress, nowIso: string, owned: boolean): ExecutionProgress | null {
  if (progress.status !== 'running' || owned) return null;
  const lease = Date.parse(progress.leaseExpiresAt || '');
  const now = Date.parse(nowIso);
  if (!Number.isFinite(lease) || !Number.isFinite(now) || lease > now) return null;
  return closeProgress(progress, {
    executionId: progress.executionId,
    conversationId: progress.conversationId,
    specId: progress.specId,
    specVersion: progress.specVersion,
    status: 'paused',
    at: nowIso,
    workerId: progress.workerId,
    failure: {
      code: 'RECOVERY_REQUIRED',
      message: 'The build worker stopped sending heartbeats. The execution is paused until it is started again.',
      taskId: progress.activeTask?.id ?? progress.failure?.taskId ?? null,
      specialist: progress.activeTask?.specialist ?? progress.failure?.specialist ?? null,
      lastActivity: progress.activityTarget,
    },
  });
}

export function classifyLiveness(progress: Pick<ExecutionProgress, 'status' | 'lastHeartbeatAt'> | null, nowMs: number): Liveness {
  if (!progress) return 'idle';
  if (TERMINAL_STATUS.has(progress.status)) return 'terminal';
  const age = nowMs - Date.parse(progress.lastHeartbeatAt);
  if (!Number.isFinite(age)) return 'stale';
  if (age > EXECUTION_LIVENESS.staleAfterMs) return 'stale';
  if (age > EXECUTION_LIVENESS.warningAfterMs) return 'delayed';
  return 'alive';
}

export function noticeFromRuntime(task: { id: string; title: string; specialist: string }, event: RuntimeActivityEvent, repair = false): ActivityNotice {
  const phase = event.phase;
  const checkpoint: ExecutionPhase = phase === 'verifying' || phase === 'finalizing'
    ? 'verifying'
    : phase === 'repairing' || phase === 'implementing'
      ? 'implementing'
      : repair
        ? 'repairing'
        : event.kind === 'verification'
          ? 'verifying'
          : 'implementing';
  const taskStatus: ActivityNotice['taskStatus'] = phase === 'repairing'
    ? 'repairing'
    : phase === 'verifying' || phase === 'finalizing' || event.kind === 'verification'
      ? 'verifying'
      : 'running';
  const base: ActivityNotice = {
    checkpoint,
    taskId: task.id,
    specialist: task.specialist,
    taskTitle: task.title,
    taskStatus,
    activity: 'preparing',
    target: null,
  };
  if (event.kind === 'phase' && phase === 'repairing') return { ...base, activity: 'verification_failed' };
  if (event.kind === 'phase' && (phase === 'verifying' || phase === 'finalizing')) return { ...base, activity: phase === 'finalizing' ? 'verification_passed' : 'verification_running' };
  if (event.kind === 'phase') return { ...base, activity: 'preparing' };
  if (event.kind === 'model') return { ...base, activity: 'requesting_model' };
  if (event.kind === 'model_done') return { ...base, activity: 'model_responded' };
  if (event.kind === 'retry') return { ...base, activity: 'retrying', attempt: event.attempt ?? null, attemptLimit: event.attemptLimit ?? null };
  if (event.kind === 'verification') {
    const activity: ActivityKind = event.verification === 'passed' ? 'verification_passed' : event.verification === 'failed' ? 'verification_failed' : 'verification_running';
    return { ...base, activity, taskStatus: event.verification === 'failed' ? 'repairing' : 'verifying' };
  }
  const target = projectRelativePath(event.target);
  if (event.kind === 'file') return { ...base, activity: event.tool === 'write' ? 'writing_file' : 'editing_file', target };
  return { ...base, activity: activityForTool(event.tool), target };
}

export function activityForTool(tool: string | undefined): ActivityKind {
  if (tool === 'read' || tool === 'list') return 'reading_file';
  if (tool === 'grep' || tool === 'find') return 'searching_repository';
  if (tool === 'write') return 'writing_file';
  if (tool === 'edit') return 'editing_file';
  if (tool === 'shell') return 'running_command';
  return 'preparing';
}

export function parseExecutionProgress(value: unknown): ExecutionProgress | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Partial<ExecutionProgress>;
  if (typeof raw.executionId !== 'string' || typeof raw.conversationId !== 'string') return null;
  if (!EXECUTION_PHASES.includes(raw.checkpoint as ExecutionPhase)) return null;
  if (raw.status !== 'running' && raw.status !== 'ready' && raw.status !== 'blocked' && raw.status !== 'paused' && raw.status !== 'failed') return null;
  if (!Number.isInteger(raw.sequence) || (raw.sequence as number) < 1) return null;
  return {
    executionId: raw.executionId,
    conversationId: raw.conversationId,
    specId: typeof raw.specId === 'string' ? raw.specId : '',
    specVersion: Number.isInteger(raw.specVersion) ? raw.specVersion as number : 1,
    sequence: raw.sequence as number,
    status: raw.status,
    checkpoint: raw.checkpoint as ExecutionPhase,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : raw.lastProgressAt || new Date(0).toISOString(),
    lastHeartbeatAt: typeof raw.lastHeartbeatAt === 'string' ? raw.lastHeartbeatAt : raw.startedAt || new Date(0).toISOString(),
    lastProgressAt: typeof raw.lastProgressAt === 'string' ? raw.lastProgressAt : raw.startedAt || new Date(0).toISOString(),
    activityAt: typeof raw.activityAt === 'string' ? raw.activityAt : null,
    workerId: typeof raw.workerId === 'string' ? raw.workerId : null,
    leaseExpiresAt: typeof raw.leaseExpiresAt === 'string' ? raw.leaseExpiresAt : null,
    activeTask: parseTask(raw.activeTask),
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map(parseTask).filter((item): item is ExecutionTaskSnapshot => Boolean(item)).slice(0, EXECUTION_LIVENESS.taskLimit) : [],
    activity: ACTIVITY_KINDS.includes(raw.activity as ActivityKind) ? raw.activity as ActivityKind : null,
    activityTarget: projectRelativePath(raw.activityTarget),
    attempt: Number.isInteger(raw.attempt) ? raw.attempt as number : null,
    attemptLimit: Number.isInteger(raw.attemptLimit) ? raw.attemptLimit as number : null,
    findingCount: Number.isInteger(raw.findingCount) ? raw.findingCount as number : null,
    failure: parseFailure(raw.failure),
    history: Array.isArray(raw.history) ? raw.history.map(parseMark).filter((item): item is ExecutionProgressMark => Boolean(item)).slice(-EXECUTION_LIVENESS.historyLimit) : [],
  };
}

export function signalFromNotice(current: ExecutionProgress, notice: ActivityNotice, at: string, workerId: string): ProgressSignal {
  const checkpoint = notice.checkpoint ?? current.checkpoint;
  const status = notice.status ?? statusForCheckpoint(checkpoint);
  return {
    kind: 'progress',
    sequence: current.sequence + 1,
    at,
    executionId: current.executionId,
    conversationId: current.conversationId,
    specId: current.specId,
    specVersion: current.specVersion,
    workerId,
    checkpoint,
    status,
    activity: notice.activity === undefined ? current.activity : notice.activity,
    target: notice.target === undefined ? current.activityTarget : projectRelativePath(notice.target),
    taskId: notice.taskId ?? current.activeTask?.id ?? null,
    specialist: notice.specialist ?? current.activeTask?.specialist ?? null,
    taskTitle: notice.taskTitle ?? current.activeTask?.title ?? null,
    taskStatus: notice.taskStatus ?? null,
    tasks: notice.tasks ?? null,
    attempt: notice.attempt === undefined ? current.attempt : notice.attempt,
    attemptLimit: notice.attemptLimit === undefined ? current.attemptLimit : notice.attemptLimit,
    findingCount: notice.findingCount === undefined ? current.findingCount : notice.findingCount,
    failure: notice.failure === undefined ? null : notice.failure,
  };
}

export function deriveExecutionPresentation(workspace: ConversationWorkspace | null, nowMs = Date.now()): ExecutionPresentation {
  if (!workspace) return idlePresentation();
  const execution = [...workspace.executions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).at(-1) ?? null;
  const progress = execution?.progress ?? null;
  const waiting = workspace.conversation.status === 'asking'
    && workspace.clarifications.some((item) => item.status === 'open' && item.questions.length > 0);
  const failed = execution?.status === 'failed' || progress?.status === 'failed';
  const blocked = !failed && (execution?.status === 'blocked' || workspace.conversation.status === 'blocked' || progress?.status === 'blocked');
  const paused = !failed && !blocked && (execution?.status === 'paused' || workspace.conversation.status === 'paused' || progress?.status === 'paused');
  if (failed) return terminalPresentation(execution, 'failed');
  if (blocked) return terminalPresentation(execution, 'blocked');
  if (paused) return terminalPresentation(execution, 'paused');
  if (waiting) {
    return {
      ...basePresentation(),
      tone: 'waiting',
      liveness: 'idle',
      eyebrow: 'Waiting',
      headline: 'Waiting for your answers',
      detail: 'Answer the questions, then send them to start the build.',
      composerPlaceholder: 'Answer the questions above, then press send…',
      inputEnabled: true,
      timeline: [
        { id: 'understanding', label: 'Understanding', state: 'done', depth: 0 },
        { id: 'clarifying', label: 'Clarifying', state: 'current', depth: 0 },
      ],
      checkpoint: 'waiting_for_user',
      showBlock: true,
    };
  }
  if (workspace.conversation.status === 'done' || execution?.status === 'ready') return readyPresentation(execution);
  if (workspace.conversation.status === 'preparing') {
    return {
      ...basePresentation(),
      tone: 'progress',
      liveness: 'alive',
      eyebrow: 'Working',
      headline: 'Analyzing request',
      detail: 'Reading the product request.',
      spinner: true,
      composerPlaceholder: 'DeplAI is analyzing your request…',
      checkpoint: 'understanding',
      showBlock: true,
      timeline: [{ id: 'understanding', label: 'Understanding', state: 'current', depth: 0 }],
    };
  }
  if (workspace.conversation.status === 'writing' || execution?.status === 'running') return livePresentation(execution, nowMs);
  return idlePresentation();
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${seconds}s`;
}

export function formatAgo(ms: number): string {
  if (!Number.isFinite(ms) || ms < 5_000) return 'just now';
  return `${formatDuration(ms)} ago`;
}

export function clockLabels(input: { startedAt: string | null; lastProgressAt: string | null; lastHeartbeatAt: string | null; liveness: Liveness }, nowMs: number) {
  const elapsed = input.startedAt ? nowMs - Date.parse(input.startedAt) : NaN;
  const progressAge = input.lastProgressAt ? nowMs - Date.parse(input.lastProgressAt) : NaN;
  const heartbeatAge = input.lastHeartbeatAt ? nowMs - Date.parse(input.lastHeartbeatAt) : NaN;
  return {
    elapsedLabel: Number.isFinite(elapsed) && input.liveness !== 'idle' && input.liveness !== 'terminal' ? `${formatDuration(elapsed)} elapsed` : null,
    activityLabel: Number.isFinite(progressAge) && input.liveness !== 'terminal' ? `Last activity ${formatAgo(progressAge)}` : null,
    heartbeatLabel: input.liveness === 'stale' && Number.isFinite(heartbeatAge)
      ? `No worker heartbeat for ${formatDuration(heartbeatAge)}`
      : input.liveness === 'delayed' && Number.isFinite(heartbeatAge)
        ? `Worker heartbeat delayed ${formatDuration(heartbeatAge)}`
        : input.liveness === 'alive' ? 'Worker connected' : null,
  };
}

export function mergeAuthoritativeWorkspace<T extends ConversationWorkspace>(server: T, local: T | null): T {
  if (!local || local.conversation.id !== server.conversation.id) return server;
  const serverTerminal = server.conversation.status === 'done' || server.conversation.status === 'blocked' || server.conversation.status === 'paused';
  const localBusy = local.conversation.status === 'writing' || local.conversation.status === 'preparing';
  const serverRank = statusRank(server.conversation.status);
  const localRank = statusRank(local.conversation.status);
  const keepLocalStatus = !serverTerminal && localBusy && localRank > serverRank;
  const executions = server.executions.map((execution) => {
    const previous = local.executions.find((item) => item.id === execution.id);
    const previousSequence = previous?.progress?.sequence ?? -1;
    const nextSequence = execution.progress?.sequence ?? -1;
    if (previous?.progress && previousSequence > nextSequence) return { ...execution, progress: previous.progress };
    return execution;
  });
  const localOnly = local.executions.filter((execution) => !executions.some((item) => item.id === execution.id));
  return {
    ...server,
    conversation: keepLocalStatus ? { ...server.conversation, status: local.conversation.status } : server.conversation,
    messages: server.messages.length >= local.messages.length ? server.messages : local.messages,
    executions: [...executions, ...localOnly],
  };
}

function applyProgress(current: ExecutionProgress | null, signal: Extract<ProgressSignal, { kind: 'progress' }>): ExecutionProgress {
  const at = signal.at;
  const tasks = mergeTasks(current?.tasks ?? [], signal, at);
  const named = signal.taskId ? tasks.find((task) => task.id === signal.taskId) : null;
  const namedActive = named && (named.status === 'running' || named.status === 'verifying' || named.status === 'repairing' || named.status === 'retrying') ? named : null;
  const active = namedActive ?? tasks.find((task) => task.status === 'running' || task.status === 'verifying' || task.status === 'repairing' || task.status === 'retrying') ?? null;
  const checkpoint = signal.checkpoint;
  const status = TERMINAL_STATUS.has(signal.status) ? signal.status : 'running';
  const activity = signal.activity;
  const target = projectRelativePath(signal.target);
  const activityChanged = !current || current.activity !== activity || current.activityTarget !== target || current.checkpoint !== checkpoint;
  const history = current ? [...current.history] : [];
  const stageLabel = signal.taskTitle && isRuntimeStage(signal.taskTitle) ? signal.taskTitle : null;
  if (!current || current.checkpoint !== checkpoint) {
    history.push(mark(signal.sequence, signal.executionId, checkpoint, stageLabel ?? checkpointLabel(checkpoint), at, signal.taskId));
  } else if (stageLabel && history[history.length - 1]?.label !== stageLabel) {
    history.push(mark(signal.sequence, signal.executionId, checkpoint, stageLabel, at, signal.taskId));
  } else if (signal.taskStatus === 'completed' && signal.taskId) {
    const title = tasks.find((task) => task.id === signal.taskId)?.title || signal.taskTitle || signal.taskId;
    history.push(mark(signal.sequence, signal.executionId, checkpoint, title, at, signal.taskId));
  }
  return {
    executionId: signal.executionId,
    conversationId: signal.conversationId,
    specId: signal.specId,
    specVersion: signal.specVersion,
    sequence: signal.sequence,
    status,
    checkpoint,
    startedAt: current?.startedAt || at,
    lastHeartbeatAt: current?.lastHeartbeatAt || at,
    lastProgressAt: at,
    activityAt: activityChanged ? at : current?.activityAt || at,
    workerId: signal.workerId || current?.workerId || null,
    leaseExpiresAt: current?.leaseExpiresAt || null,
    activeTask: active,
    tasks,
    activity,
    activityTarget: target,
    attempt: signal.attempt,
    attemptLimit: signal.attemptLimit,
    findingCount: signal.findingCount,
    failure: status === 'running' ? null : signal.failure,
    history: history.slice(-EXECUTION_LIVENESS.historyLimit),
  };
}

function mergeTasks(existing: ExecutionTaskSnapshot[], signal: Extract<ProgressSignal, { kind: 'progress' }>, at: string): ExecutionTaskSnapshot[] {
  const listed = signal.tasks?.length
    ? signal.tasks.slice(0, EXECUTION_LIVENESS.taskLimit).map((task) => {
      const previous = existing.find((item) => item.id === task.id);
      const current = task.id === signal.taskId;
      return {
        id: task.id.slice(0, 80),
        title: (task.title || previous?.title || task.id).slice(0, 120),
        specialist: (task.specialist || previous?.specialist || '').slice(0, 80),
        status: previous?.status === 'completed' ? 'completed' : current && signal.taskStatus ? signal.taskStatus : task.status,
        activity: current ? signal.activity : previous?.activity ?? null,
        target: current ? projectRelativePath(signal.target) : previous?.target ?? null,
        startedAt: current ? previous?.startedAt || at : previous?.startedAt ?? null,
      };
    })
    : existing.map((task) => {
      if (task.status === 'completed') return task;
      return task.id === signal.taskId && signal.taskStatus
        ? { ...task, status: signal.taskStatus, activity: signal.activity, target: projectRelativePath(signal.target), startedAt: task.startedAt || at }
        : task;
    });
  if (!signal.tasks?.length && signal.taskId && !listed.some((task) => task.id === signal.taskId)) {
    listed.push({
      id: signal.taskId.slice(0, 80),
      title: (signal.taskTitle || signal.taskId).slice(0, 120),
      specialist: (signal.specialist || '').slice(0, 80),
      status: signal.taskStatus || 'running',
      activity: signal.activity,
      target: projectRelativePath(signal.target),
      startedAt: at,
    });
  }
  return listed.slice(0, EXECUTION_LIVENESS.taskLimit);
}

function livePresentation(execution: ConversationWorkspace['executions'][number] | null, nowMs: number): ExecutionPresentation {
  const progress = execution?.progress ?? null;
  if (!progress) {
    return {
      ...basePresentation(),
      tone: 'progress',
      liveness: 'alive',
      eyebrow: 'Building',
      headline: 'Building the application',
      detail: 'Waiting for the first execution checkpoint.',
      spinner: true,
      composerPlaceholder: 'DeplAI is building your application…',
      checkpoint: 'implementing',
      executionId: execution?.id ?? null,
      showBlock: true,
      timeline: buildingTimeline(null),
    };
  }
  const liveness = classifyLiveness(progress, nowMs);
  const clock = clockLabels({ startedAt: progress.startedAt, lastProgressAt: progress.lastProgressAt, lastHeartbeatAt: progress.lastHeartbeatAt, liveness }, nowMs);
  const specialist = specialistLabel(progress.activeTask?.specialist);
  const activityAge = progress.activityAt ? nowMs - Date.parse(progress.activityAt) : 0;
  const slowModel = liveness === 'alive' && progress.activity === 'requesting_model' && activityAge >= 15_000;
  if (liveness === 'stale') {
    return {
      ...basePresentation(),
      tone: 'stale',
      liveness,
      eyebrow: 'Checking',
      headline: 'Build status may be stale',
      detail: `${checkpointHeadline(progress)}. Checking the execution…`,
      elapsedLabel: clock.elapsedLabel,
      activityLabel: clock.activityLabel,
      heartbeatLabel: clock.heartbeatLabel,
      spinner: false,
      composerPlaceholder: 'Checking the build status…',
      timeline: timelineFor(progress),
      checkpoint: progress.checkpoint,
      executionId: progress.executionId,
      showBlock: true,
      startedAt: progress.startedAt,
      lastHeartbeatAt: progress.lastHeartbeatAt,
      lastProgressAt: progress.lastProgressAt,
    };
  }
  const headline = slowModel
    ? `${specialist} is still working`
    : checkpointHeadline(progress);
  const detail = activityDetail(progress, slowModel, activityAge);
  return {
    ...basePresentation(),
    tone: liveness === 'delayed' ? 'warning' : 'progress',
    liveness,
    eyebrow: 'Building',
    headline,
    detail,
    elapsedLabel: clock.elapsedLabel,
    activityLabel: clock.activityLabel,
    heartbeatLabel: liveness === 'delayed' ? clock.heartbeatLabel : slowModel ? 'Worker connected' : null,
    spinner: true,
    composerPlaceholder: 'DeplAI is building your application…',
    timeline: timelineFor(progress),
    checkpoint: progress.checkpoint,
    executionId: progress.executionId,
    showBlock: true,
    startedAt: progress.startedAt,
    lastHeartbeatAt: progress.lastHeartbeatAt,
    lastProgressAt: progress.lastProgressAt,
  };
}

function terminalPresentation(execution: ConversationWorkspace['executions'][number] | null, kind: 'failed' | 'blocked' | 'paused'): ExecutionPresentation {
  const progress = execution?.progress ?? null;
  const failure = progress?.failure ?? execution?.diagnostics?.failure ?? null;
  const taskId = failure && 'taskId' in failure ? failure.taskId : null;
  const traces = execution?.diagnostics?.agentTraces ?? [];
  const trace = (taskId ? traces.find((item) => item.taskId === taskId) : null) ?? traces.at(-1) ?? null;
  const specialist = failure && 'specialist' in failure ? failure.specialist : trace?.specialist ?? null;
  const lastActivity = progress?.failure?.lastActivity || progress?.activityTarget || trace?.filesRead?.at(-1) || null;
  const code = failure && 'code' in failure ? failure.code : kind === 'paused' ? 'BUILD_PAUSED' : 'BUILD_BLOCKED';
  const headline = kind === 'failed' ? 'Build stopped' : kind === 'paused' ? 'Build paused' : 'Blocked';
  const who = specialist ? specialistLabel(specialist) : 'The build';
  return {
    ...basePresentation(),
    tone: kind,
    liveness: 'terminal',
    eyebrow: headline,
    headline,
    detail: failure ? `${who} failed: ${code}` : 'The build stopped before review.',
    spinner: false,
    composerPlaceholder: kind === 'paused' ? 'This build is paused.' : kind === 'failed' ? 'This build stopped.' : 'This build is blocked.',
    inputEnabled: true,
    timeline: progress ? timelineFor(progress, kind) : [],
    failure: failure || trace ? { code, specialist, lastActivity: projectRelativePath(lastActivity) || lastActivity, modelTurns: trace ? trace.modelCalls : null } : null,
    checkpoint: progress?.checkpoint ?? kind,
    executionId: execution?.id ?? null,
    showBlock: true,
    startedAt: progress?.startedAt ?? null,
    lastHeartbeatAt: progress?.lastHeartbeatAt ?? null,
    lastProgressAt: progress?.lastProgressAt ?? execution?.updatedAt ?? null,
  };
}

function readyPresentation(execution: ConversationWorkspace['executions'][number] | null): ExecutionPresentation {
  const progress = execution?.progress ? { ...execution.progress, checkpoint: 'ready' as const, status: 'ready' as const } : null;
  return {
    ...basePresentation(),
    tone: 'ready',
    liveness: 'terminal',
    eyebrow: 'Ready',
    headline: 'Ready to review',
    detail: execution?.note || 'Review the files and the preview for this specification.',
    composerPlaceholder: 'Describe a change to this product…',
    inputEnabled: true,
    timeline: progress ? timelineFor(progress) : [],
    checkpoint: 'ready',
    executionId: execution?.id ?? null,
    showBlock: Boolean(progress?.history.length),
    startedAt: progress?.startedAt ?? null,
    lastHeartbeatAt: progress?.lastHeartbeatAt ?? null,
    lastProgressAt: progress?.lastProgressAt ?? null,
  };
}

function idlePresentation(): ExecutionPresentation {
  return {
    ...basePresentation(),
    tone: 'idle',
    liveness: 'idle',
    eyebrow: '',
    headline: 'Continue this conversation.',
    composerPlaceholder: 'Describe the product you want DeplAI to build…',
    inputEnabled: true,
    showBlock: false,
  };
}

function basePresentation(): ExecutionPresentation {
  return {
    tone: 'idle',
    liveness: 'idle',
    eyebrow: '',
    headline: '',
    detail: null,
    elapsedLabel: null,
    activityLabel: null,
    heartbeatLabel: null,
    spinner: false,
    composerPlaceholder: 'Describe the product you want DeplAI to build…',
    inputEnabled: true,
    timeline: [],
    failure: null,
    checkpoint: null,
    executionId: null,
    showBlock: false,
    startedAt: null,
    lastHeartbeatAt: null,
    lastProgressAt: null,
  };
}

function checkpointHeadline(progress: ExecutionProgress): string {
  if (progress.checkpoint === 'implementing' && progress.activeTask) {
    return `Building ${shortTitle(progress.activeTask.title)}`;
  }
  if (progress.checkpoint === 'repairing') {
    return progress.findingCount && progress.findingCount > 0
      ? `Found ${progress.findingCount} issues. Repairing the build…`
      : 'Fixing issues found during review';
  }
  if (progress.checkpoint === 'verifying' && progress.activeTask) return `Running ${shortTitle(progress.activeTask.title)} checks`;
  return checkpointLabel(progress.checkpoint);
}

function activityDetail(progress: ExecutionProgress, slowModel: boolean, activityAge: number): string | null {
  if (slowModel) return `Model request in progress · ${formatDuration(activityAge)}`;
  const target = progress.activityTarget;
  const attempt = progress.activity === 'retrying' && progress.attempt && progress.attemptLimit
    ? `Attempt ${progress.attempt} of ${progress.attemptLimit}`
    : null;
  switch (progress.activity) {
    case 'requesting_model':
      return `${specialistLabel(progress.activeTask?.specialist)} is working…`;
    case 'reading_file':
      return target ? `Inspecting ${target}` : 'Inspecting the repository';
    case 'searching_repository':
      return target ? `Searching ${target}` : 'Searching the repository';
    case 'writing_file':
      return target ? `Writing ${target}` : 'Writing project files';
    case 'editing_file':
      return target ? `Editing ${target}` : 'Editing project files';
    case 'running_command':
      return 'Running a project command';
    case 'verification_running':
      return 'Running verification…';
    case 'verification_failed':
      return 'Checks failed. Repairing…';
    case 'verification_passed':
      return 'Checks passed.';
    case 'starting_preview':
    case 'waiting_for_preview':
      return 'Starting the application preview…';
    case 'capturing_screenshot':
      return 'Checking the rendered interface…';
    case 'reviewing':
      return checkpointLabel(progress.checkpoint);
    case 'repairing':
      return progress.findingCount ? `Found ${progress.findingCount} issues. Repairing the build…` : 'Fixing issues found during review…';
    case 'retrying':
      return attempt ? `Model request failed. Retrying… ${attempt}` : 'Model request failed. Retrying…';
    default:
      return progress.activeTask?.target ? `${specialistLabel(progress.activeTask.specialist)} · ${progress.activeTask.target}` : null;
  }
}

function timelineFor(progress: ExecutionProgress, terminal?: 'failed' | 'blocked' | 'paused'): TimelineItem[] {
  const index = phaseIndex(progress.checkpoint);
  const sawRepair = progress.checkpoint === 'repairing' || progress.history.some((item) => item.checkpoint === 'repairing');
  const groups: Array<{ id: string; label: string; min: number; max: number; optional?: boolean }> = [
    { id: 'understanding', label: 'Understanding', min: 0, max: 1 },
    { id: 'planning', label: 'Planning', min: 2, max: 2 },
    { id: 'architecture', label: 'Architecture', min: 3, max: 4 },
    { id: 'building', label: 'Building', min: 5, max: 6 },
    { id: 'preview', label: 'Preview', min: 7, max: 8 },
    { id: 'review', label: 'Review', min: 9, max: 11 },
    { id: 'repair', label: 'Repair', min: 12, max: 12, optional: true },
    { id: 'final', label: 'Final checks', min: 13, max: 14 },
  ];
  const items: TimelineItem[] = [];
  for (const group of groups) {
    if (group.optional && !sawRepair && (progress.checkpoint === 'ready' || index > group.max)) continue;
    let state: TimelineState = index > group.max ? 'done' : index >= group.min ? 'current' : 'queued';
    if (progress.checkpoint === 'ready') state = group.optional && !sawRepair ? 'queued' : 'done';
    if (terminal && state === 'current') state = terminal === 'paused' ? 'blocked' : terminal;
    items.push({ id: group.id, label: group.label, state, depth: 0 });
    if (group.id === 'building') {
      for (const task of progress.tasks) {
        items.push({ id: task.id, label: shortTitle(task.title), state: taskState(task.status, state), depth: 1 });
      }
    }
  }
  return items;
}

function buildingTimeline(progress: ExecutionProgress | null): TimelineItem[] {
  if (!progress) return [{ id: 'building', label: 'Building', state: 'current', depth: 0 }];
  return timelineFor(progress);
}

function taskState(status: TaskActivityStatus, parent: TimelineState): TimelineState {
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'failed';
  if (status === 'blocked') return 'blocked';
  if (status === 'running' || status === 'verifying' || status === 'repairing' || status === 'retrying') return 'current';
  return parent === 'done' ? 'done' : 'queued';
}

function checkpointLabel(checkpoint: ExecutionPhase): string {
  switch (checkpoint) {
    case 'understanding': return 'Analyzing request';
    case 'clarifying': return 'Preparing questions';
    case 'planning': return 'Planning application';
    case 'architecting': return 'Preparing architecture';
    case 'task_graph': return 'Generating task graph';
    case 'implementing': return 'Building the application';
    case 'verifying': return 'Running verification';
    case 'preview_starting': return 'Starting the application preview';
    case 'rendering': return 'Checking the rendered interface';
    case 'product_review': return 'Reviewing product requirements';
    case 'visual_review': return 'Reviewing layout and visual quality';
    case 'code_review': return 'Reviewing code quality';
    case 'repairing': return 'Fixing issues found during review';
    case 'final_verification': return 'Running final checks';
    case 'waiting_for_user': return 'Waiting for your answers';
    case 'paused': return 'Build paused';
    case 'blocked': return 'Blocked';
    case 'failed': return 'Build stopped';
    case 'ready': return 'Ready to review';
    default: return 'Working';
  }
}

function specialistLabel(specialist: string | null | undefined): string {
  if (!specialist) return 'The specialist';
  return SPECIALIST_LABEL[specialist] || specialist.replace(/-/g, ' ');
}

function shortTitle(title: string): string {
  return title.replace(/^Build(?:ing)?\s+/i, '').slice(0, 80);
}

function phaseIndex(checkpoint: ExecutionPhase): number {
  const index = PHASE_ORDER.indexOf(checkpoint);
  return index < 0 ? 0 : index;
}

function statusForCheckpoint(checkpoint: ExecutionPhase): ExecutionProgress['status'] {
  if (checkpoint === 'ready') return 'ready';
  if (checkpoint === 'blocked') return 'blocked';
  if (checkpoint === 'paused') return 'paused';
  if (checkpoint === 'failed') return 'failed';
  return 'running';
}

function statusRank(status: string): number {
  switch (status) {
    case 'asking': return 1;
    case 'preparing': return 2;
    case 'writing': return 3;
    case 'done': return 4;
    case 'paused':
    case 'blocked': return 5;
    default: return 0;
  }
}

function mark(sequence: number, executionId: string, checkpoint: ExecutionPhase, label: string, at: string, taskId: string | null): ExecutionProgressMark {
  return {
    sequence,
    eventId: `${executionId}:${sequence}`,
    checkpoint,
    label: label.slice(0, 120),
    at,
    taskId,
  };
}

function pushHistory(history: ExecutionProgressMark[], entry: ExecutionProgressMark): ExecutionProgressMark[] {
  return [...history, entry].slice(-EXECUTION_LIVENESS.historyLimit);
}

function parseTask(value: unknown): ExecutionTaskSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const task = value as Partial<ExecutionTaskSnapshot>;
  if (typeof task.id !== 'string' || !TASK_ACTIVITY_STATUSES.includes(task.status as TaskActivityStatus)) return null;
  return {
    id: task.id.slice(0, 80),
    title: typeof task.title === 'string' ? task.title.slice(0, 120) : task.id,
    specialist: typeof task.specialist === 'string' ? task.specialist.slice(0, 80) : '',
    status: task.status as TaskActivityStatus,
    activity: ACTIVITY_KINDS.includes(task.activity as ActivityKind) ? task.activity as ActivityKind : null,
    target: projectRelativePath(task.target),
    startedAt: typeof task.startedAt === 'string' ? task.startedAt : null,
  };
}

function parseFailure(value: unknown): ExecutionProgress['failure'] {
  if (!value || typeof value !== 'object') return null;
  const failure = value as Partial<NonNullable<ExecutionProgress['failure']>>;
  if (typeof failure.code !== 'string') return null;
  return {
    code: failure.code.slice(0, 80),
    message: typeof failure.message === 'string' ? failure.message.slice(0, 500) : '',
    taskId: typeof failure.taskId === 'string' ? failure.taskId.slice(0, 80) : null,
    specialist: typeof failure.specialist === 'string' ? failure.specialist.slice(0, 80) : null,
    lastActivity: typeof failure.lastActivity === 'string' ? projectRelativePath(failure.lastActivity) || failure.lastActivity.slice(0, 180) : null,
  };
}

function parseMark(value: unknown): ExecutionProgressMark | null {
  if (!value || typeof value !== 'object') return null;
  const markValue = value as Partial<ExecutionProgressMark>;
  if (!EXECUTION_PHASES.includes(markValue.checkpoint as ExecutionPhase) || !Number.isInteger(markValue.sequence)) return null;
  return {
    sequence: markValue.sequence as number,
    eventId: typeof markValue.eventId === 'string' ? markValue.eventId.slice(0, 120) : String(markValue.sequence),
    checkpoint: markValue.checkpoint as ExecutionPhase,
    label: typeof markValue.label === 'string' ? markValue.label.slice(0, 120) : checkpointLabel(markValue.checkpoint as ExecutionPhase),
    at: typeof markValue.at === 'string' ? markValue.at : '',
    taskId: typeof markValue.taskId === 'string' ? markValue.taskId : null,
  };
}
