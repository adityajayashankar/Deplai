import type { VerificationTrace } from './verification-state';

export const CONVERSATION_STATUSES = ['idle', 'preparing', 'asking', 'writing', 'done', 'blocked', 'paused'] as const;
export type ConversationStatus = typeof CONVERSATION_STATUSES[number];

export type ConversationQuestion = {
  id: string;
  field: string;
  prompt: string;
  recommendationId: string;
  options: Array<{ id: string; label: string; detail: string }>;
};

export type ConversationRecord = {
  id: string;
  userId: string;
  title: string;
  status: ConversationStatus;
  createdAt: string;
  updatedAt: string;
};

export type MessageKind = 'request' | 'understanding' | 'clarification' | 'answers' | 'milestone' | 'files' | 'completion' | 'error' | 'notice';

export type MessageRecord = {
  id: string;
  conversationId: string;
  sequence: number;
  role: 'user' | 'assistant';
  kind: MessageKind;
  body: string;
  refId: string | null;
  createdAt: string;
};

export type ClarificationRecord = {
  id: string;
  conversationId: string;
  userId: string;
  requestText: string;
  understanding: string;
  questions: ConversationQuestion[];
  choices: Record<string, string>;
  custom: Record<string, string>;
  status: 'open' | 'accepted';
  createdAt: string;
  updatedAt: string;
};

export type SpecRecord = {
  specId: string;
  version: number;
  conversationId: string;
  clarificationId: string;
  userId: string;
  originalRequest: string;
  spec: Record<string, unknown>;
  createdAt: string;
};

export type ExecutionFailureRecord = {
  code: string;
  message: string;
  taskId: string | null;
  specialist: string | null;
  failedAt: string;
};

/** Operational task telemetry. Prompts, hidden reasoning, and secret values are not included. */
export type ExecutionTraceRecord = {
  taskId: string;
  specialist: string;
  model: string;
  runtime: 'pi-agent';
  modelCalls: number;
  iterationsUsed: number;
  maxIterations: number;
  finishReasons: string[];
  toolCallsUsed: number;
  toolBudget: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  compactionEvents?: number;
  retryCount?: number;
  totalTokens: number;
  requestedOutputTokens: number;
  effectiveOutputTokens: number;
  capSource: string;
  skillInjections: Array<{ id: string; version: number; included: string[]; omitted: string[]; chars: number }>;
  filesRead: string[];
  filesChanged: string[];
  verification: 'PASS' | 'FAIL' | 'NOT_RUN';
  verificationRuns: VerificationTrace[];
  completionToolCalls: number;
  completionRejections: number;
  completionRejectionReasons: string[];
  repeatedActionFingerprints: string[];
  durationMs: number;
  status: 'completed' | 'failed' | 'blocked';
  code?: string;
};

export const EXECUTION_PHASES = [
  'understanding',
  'clarifying',
  'planning',
  'architecting',
  'task_graph',
  'implementing',
  'verifying',
  'preview_starting',
  'rendering',
  'product_review',
  'visual_review',
  'code_review',
  'repairing',
  'final_verification',
  'waiting_for_user',
  'paused',
  'blocked',
  'failed',
  'ready',
] as const;
export type ExecutionPhase = typeof EXECUTION_PHASES[number];

export const ACTIVITY_KINDS = [
  'preparing',
  'requesting_model',
  'model_responded',
  'reading_file',
  'searching_repository',
  'writing_file',
  'editing_file',
  'running_command',
  'verification_running',
  'verification_failed',
  'verification_passed',
  'starting_preview',
  'waiting_for_preview',
  'capturing_screenshot',
  'reviewing',
  'repairing',
  'retrying',
  'waiting_for_user',
] as const;
export type ActivityKind = typeof ACTIVITY_KINDS[number];

export const TASK_ACTIVITY_STATUSES = ['queued', 'running', 'verifying', 'completed', 'retrying', 'blocked', 'failed'] as const;
export type TaskActivityStatus = typeof TASK_ACTIVITY_STATUSES[number];

export type ExecutionTaskSnapshot = {
  id: string;
  title: string;
  specialist: string;
  status: TaskActivityStatus;
  activity: ActivityKind | null;
  target: string | null;
  startedAt: string | null;
};

export type ExecutionProgressMark = {
  sequence: number;
  eventId: string;
  checkpoint: ExecutionPhase;
  label: string;
  at: string;
  taskId: string | null;
};

/** Durable current checkpoint. This is operational state, not model reasoning. */
export type ExecutionProgress = {
  executionId: string;
  conversationId: string;
  specId: string;
  specVersion: number;
  sequence: number;
  status: 'running' | 'ready' | 'blocked' | 'paused' | 'failed';
  checkpoint: ExecutionPhase;
  startedAt: string;
  lastHeartbeatAt: string;
  lastProgressAt: string;
  activityAt: string | null;
  workerId: string | null;
  leaseExpiresAt: string | null;
  activeTask: ExecutionTaskSnapshot | null;
  tasks: ExecutionTaskSnapshot[];
  activity: ActivityKind | null;
  activityTarget: string | null;
  attempt: number | null;
  attemptLimit: number | null;
  findingCount: number | null;
  failure: {
    code: string;
    message: string;
    taskId: string | null;
    specialist: string | null;
    lastActivity: string | null;
  } | null;
  history: ExecutionProgressMark[];
};

export type ExecutionDiagnostics = {
  failure: ExecutionFailureRecord | null;
  agentTraces: ExecutionTraceRecord[];
  verificationRuns: VerificationTrace[];
  /** Paths already stored outside the temporary worktree. Empty when files existed only in that worktree. */
  durableArtifacts: string[];
  temporaryWorktreeDiscarded: boolean;
  diagnosticsIncomplete: boolean;
};

export type ExecutionRecord = {
  id: string;
  conversationId: string;
  specId: string;
  specVersion: number;
  clarificationId: string;
  userId: string;
  previewId: string | null;
  previewUrl: string | null;
  codebaseId: string;
  status: 'running' | 'ready' | 'blocked' | 'paused' | 'failed';
  note: string;
  summary: string;
  quality: Record<string, boolean> | null;
  events: string[];
  decisions: Array<{ question: string; answer: string }>;
  diagnostics: ExecutionDiagnostics | null;
  progress: ExecutionProgress | null;
  createdAt: string;
  updatedAt: string;
};

export type CodeFile = { path: string; contents: string };

export type ConversationWorkspace = {
  conversation: ConversationRecord;
  messages: MessageRecord[];
  clarifications: ClarificationRecord[];
  specs: SpecRecord[];
  executions: ExecutionRecord[];
  files: Record<string, CodeFile[]>;
};

export type ConversationAnswer = { questionId: string; choice: string };

export class ConversationAccessError extends Error {
  readonly status: 403 | 404;
  constructor(status: 403 | 404) {
    super(status === 403 ? 'Access denied' : 'Conversation not found');
    this.name = 'ConversationAccessError';
    this.status = status;
  }
}

export class ConversationRequestError extends Error {
  readonly status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.name = 'ConversationRequestError';
    this.status = status;
  }
}
