import { assertScope, type BuildScope } from './contracts';
import type { VerificationTrace } from './verification-state';

export const AGENT_TOOLS = ['read', 'grep', 'find', 'list', 'edit', 'write', 'git_diff', 'shell', 'runtime_status'] as const;
export type AgentToolName = typeof AGENT_TOOLS[number];
export const TOOL_RISKS = ['READ', 'WRITE', 'DESTRUCTIVE', 'EXTERNAL', 'SECRET_RELATED'] as const;
export type ToolRisk = typeof TOOL_RISKS[number];
export const AGENT_EVENTS = ['AGENT_STARTED', 'MESSAGE_DELTA', 'TOOL_STARTED', 'TOOL_COMPLETED', 'FILE_CHANGED', 'AGENT_COMPLETED', 'AGENT_FAILED', 'AGENT_CANCELLED'] as const;

export class AgentPolicyError extends Error {
  readonly code = 'DENIED_BY_POLICY' as const;
  readonly risk: ToolRisk;
  constructor(message: string, risk: ToolRisk) {
    super(message);
    this.name = 'AgentPolicyError';
    this.risk = risk;
  }
}

export type AgentEvent =
  | { type: 'AGENT_STARTED'; sessionId: string; taskId: string }
  | { type: 'MESSAGE_DELTA'; sessionId: string; text: string }
  | { type: 'TOOL_STARTED'; sessionId: string; tool: string; risk: ToolRisk }
  | { type: 'TOOL_COMPLETED'; sessionId: string; tool: string; risk: ToolRisk; status: 'ok' | 'DENIED_BY_POLICY' }
  | { type: 'FILE_CHANGED'; sessionId: string; path: string }
  | { type: 'AGENT_COMPLETED'; sessionId: string; text: string }
  | { type: 'AGENT_FAILED'; sessionId: string; code: string }
  | { type: 'AGENT_CANCELLED'; sessionId: string };

export type AgentManifest = {
  role: string;
  taskId: string;
  model: string;
  scope: BuildScope;
  worktreeRoot: string;
  revision: string;
  readPaths: string[];
  writePaths: string[];
  allowedTools: AgentToolName[];
  forbiddenTools: AgentToolName[];
  skills: string[];
  maxIterations: number;
  timeoutMs: number;
  tokenBudget: number;
  toolBudget: number;
  /** Resolved once for the attempt. The runtime loop uses these numbers. */
  executionPolicy?: AgentExecutionPolicy;
};

export type AgentExecutionPolicy = {
  complexity: 'analysis' | 'small' | 'medium' | 'large' | 'repair';
  maxIterations: number;
  toolBudget: number;
  timeoutMs: number;
  tokenBudget: number;
  outputTokenBudget: number;
  policySource: 'task-complexity' | 'specialist-classification' | 'repair-task';
};

const revisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const GLM_53 = /(?:^|[/:])glm-5\.3(?:-flash)?$/i;

export function isGlm53Model(model: string): boolean {
  return GLM_53.test(model);
}

export function assertGlmModel(model: string): void {
  if (!isGlm53Model(model)) throw new Error('Build agent requires GLM-5.3');
}

function prefixes(values: string[], label: string): string[] {
  if (!Array.isArray(values) || values.length > 32) throw new Error(`Invalid ${label}`);
  return values.map(value => {
    if (typeof value !== 'string' || !value || value.length > 200 || value.startsWith('/') || value.includes('\\') || value.includes('..') || value.split('/').some(part => !part || part === '.')) throw new Error(`Invalid ${label}`);
    return value.replace(/\/$/, '');
  });
}

export function validateManifest(input: AgentManifest): AgentManifest {
  if (!input || typeof input.role !== 'string' || !input.role || input.role.length > 80) throw new Error('Invalid agent role');
  if (!/^[\w.-]{1,80}$/.test(input.taskId)) throw new Error('Invalid agent task id');
  assertGlmModel(input.model);
  assertScope(input.scope);
  if (typeof input.worktreeRoot !== 'string' || !input.worktreeRoot) throw new Error('Invalid agent worktree');
  if (!revisionPattern.test(input.revision)) throw new Error('Invalid agent revision');
  const readPaths = prefixes(input.readPaths, 'read paths');
  const writePaths = prefixes(input.writePaths, 'write paths');
  if (!Array.isArray(input.allowedTools) || !input.allowedTools.length || input.allowedTools.some(tool => !AGENT_TOOLS.includes(tool))) throw new Error('Invalid allowed tools');
  const forbiddenTools = input.forbiddenTools ?? [];
  if (!Array.isArray(forbiddenTools) || forbiddenTools.some(tool => !AGENT_TOOLS.includes(tool))) throw new Error('Invalid forbidden tools');
  if (!Array.isArray(input.skills) || input.skills.length > 8 || input.skills.some(skill => !/^[a-z0-9-]{1,40}$/.test(skill))) throw new Error('Invalid agent skills');
  const policy = input.executionPolicy ? { ...input.executionPolicy } : undefined;
  const maxIterations = policy?.maxIterations ?? input.maxIterations;
  const timeoutMs = policy?.timeoutMs ?? input.timeoutMs;
  const tokenBudget = policy?.tokenBudget ?? input.tokenBudget;
  const toolBudget = policy?.toolBudget ?? input.toolBudget;
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 16) throw new Error('Invalid agent iteration limit');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw new Error('Invalid agent timeout');
  if (!Number.isInteger(tokenBudget) || tokenBudget < 1 || tokenBudget > 1_000_000) throw new Error('Invalid agent token budget');
  if (!Number.isInteger(toolBudget) || toolBudget < 1 || toolBudget > 100) throw new Error('Invalid agent tool budget');
  if (policy) {
    if (policy.maxIterations !== maxIterations || policy.toolBudget !== toolBudget || policy.timeoutMs !== timeoutMs || policy.tokenBudget !== tokenBudget) {
      throw new Error('Invalid agent execution policy');
    }
    if (!Number.isInteger(policy.outputTokenBudget) || policy.outputTokenBudget < 1) throw new Error('Invalid agent execution policy');
  }
  return {
    ...input,
    scope: { ...input.scope },
    readPaths,
    writePaths,
    allowedTools: [...new Set(input.allowedTools)],
    forbiddenTools: [...new Set(forbiddenTools)],
    skills: [...input.skills],
    maxIterations,
    timeoutMs,
    tokenBudget,
    toolBudget,
    executionPolicy: policy,
  };
}

export function toolRisk(tool: AgentToolName, secretAttempt = false): ToolRisk {
  if (secretAttempt) return 'SECRET_RELATED';
  if (tool === 'shell') return 'DESTRUCTIVE';
  if (tool === 'edit' || tool === 'write') return 'WRITE';
  return 'READ';
}

export type AgentRunUsage = {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  toolCalls: number;
  filesRead: string[];
  filesChanged: string[];
};

export type ProgressObservation = {
  turn: number;
  tool: string;
  target: string | null;
  result: string;
  worktreeGeneration: number;
  verificationState: string;
  compacted: boolean;
  toolResultChars: number;
};

export type CompactionObservation = {
  turn: number;
  before: number;
  after: number;
  ledgerVersion: number;
};

/** One model turn is one iteration. Tool calls inside that turn are not extra iterations. */
export type AgentBudgetTrace = {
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
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  remainingTokens: number;
  timeoutMs: number;
  durationMs: number;
  finishReasonsSeen: string[];
  lengthTruncations: number;
  completionToolCalls: number;
  completionRejections: number;
};

export type AgentRunResult = {
  status: 'completed' | 'failed' | 'cancelled';
  text: string;
  code?: string;
  usage?: AgentRunUsage;
  budget?: AgentBudgetTrace;
  verification?: VerificationTrace[];
  completionRejectionReasons?: string[];
  staleInvalidations?: number;
  repeatedActionFingerprints?: string[];
  progressObservations?: ProgressObservation[];
  compactions?: CompactionObservation[];
  lifecycle?: SpecialistLifecycleTrace;
};

export type SpecialistLifecycleTrace = {
  phaseTransitions: string[];
  automaticVerificationCount: number;
  manualVerificationCount: number;
  verificationFailures: number;
  verificationPasses: number;
  duplicateReadSuppressions: number;
  duplicateGrepSuppressions: number;
  compactionCount: number;
  workingSetSize: number;
  turnFirstArtifactComplete: number | null;
  turnFirstVerification: number | null;
  turnCompletion: number | null;
  repairEpochs: Array<{ id: string; sourceVerificationId: string; failureFingerprint: string; modelTurns: number; filesChanged: string[]; dirty: boolean; closed: boolean }>;
  verificationRunCount: number;
  expectedArtifacts: string[];
  missingArtifactsByTurn: Array<{ turn: number; missing: string[] }>;
  artifactSetCompleteAtTurn: number | null;
  artifactSetCompleteGeneration: number | null;
  implementationDecisionCount: number;
  implementationNoEditTurns: number;
  implementationIssueReports: Array<{ artifact: string; classification: string }>;
};
