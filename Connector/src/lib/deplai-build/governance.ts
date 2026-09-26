import { assertScope, type BuildScope } from './contracts';

export type UserTier = 'free' | 'pro' | 'enterprise';

export const GOVERNANCE_MAXIMA = {
  cpu: 8,
  memory_mb: 32768,
  disk_mb: 65536,
  pids: 1024,
  lifetime_seconds: 86400,
  idle_seconds: 14400,
  startup_seconds: 1800,
  concurrent_previews: 16,
  browser_sessions: 8,
  agent_sessions: 16,
  model_tokens: 10000000,
  tool_calls: 10000,
  execution_seconds: 7200,
  repair_loops: 10,
  runtime_resources: 32,
} as const;

export type QuotaLimits = { [K in keyof typeof GOVERNANCE_MAXIMA]: number };

export const TIER_QUOTAS: Readonly<Record<UserTier, QuotaLimits>> = Object.freeze({
  free: Object.freeze({
    cpu: 1.0,
    memory_mb: 1024,
    disk_mb: 2048,
    pids: 64,
    lifetime_seconds: 1800,
    idle_seconds: 300,
    startup_seconds: 300,
    concurrent_previews: 1,
    browser_sessions: 1,
    agent_sessions: 1,
    model_tokens: 50000,
    tool_calls: 50,
    execution_seconds: 180,
    repair_loops: 1,
    runtime_resources: 2,
  }),
  pro: Object.freeze({
    cpu: 2.0,
    memory_mb: 4096,
    disk_mb: 8192,
    pids: 256,
    lifetime_seconds: 7200,
    idle_seconds: 1800,
    startup_seconds: 600,
    concurrent_previews: 2,
    browser_sessions: 2,
    agent_sessions: 4,
    model_tokens: 250000,
    tool_calls: 200,
    execution_seconds: 600,
    repair_loops: 3,
    runtime_resources: 6,
  }),
  enterprise: Object.freeze({
    cpu: 4.0,
    memory_mb: 16384,
    disk_mb: 32768,
    pids: 512,
    lifetime_seconds: 14400,
    idle_seconds: 3600,
    startup_seconds: 900,
    concurrent_previews: 4,
    browser_sessions: 4,
    agent_sessions: 8,
    model_tokens: 1000000,
    tool_calls: 1000,
    execution_seconds: 1800,
    repair_loops: 5,
    runtime_resources: 16,
  }),
});

export const GOVERNANCE_FAILURE_CODES = [
  'POLICY_DENIED',
  'TOKEN_BUDGET_EXCEEDED',
  'TOOL_CALL_LIMIT_EXCEEDED',
  'CPU_LIMIT_EXCEEDED',
  'MEMORY_LIMIT_EXCEEDED',
  'DISK_LIMIT_EXCEEDED',
  'PID_LIMIT_EXCEEDED',
  'PREVIEW_TIMEOUT',
  'IDLE_TIMEOUT',
  'TASK_TIMEOUT_EXCEEDED',
  'CONCURRENT_PREVIEWS_EXCEEDED',
  'CONCURRENT_BROWSERS_EXCEEDED',
  'CONCURRENT_AGENTS_EXCEEDED',
  'REPAIR_LIMIT_EXCEEDED',
  'RESOURCE_LIMIT_EXCEEDED',
  'TASK_CANCELLED',
  'SESSION_CANCELLED',
] as const;

export type GovernanceFailureCode = typeof GOVERNANCE_FAILURE_CODES[number];

export class GovernanceError extends Error {
  readonly code: GovernanceFailureCode;
  readonly details?: Record<string, unknown>;

  constructor(code: GovernanceFailureCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'GovernanceError';
    this.code = code;
    this.details = details;
  }
}

export function validateQuotaProfile(input: QuotaLimits): QuotaLimits {
  if (!input || typeof input !== 'object') {
    throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', 'Invalid quota profile object');
  }
  for (const key of Object.keys(GOVERNANCE_MAXIMA) as (keyof QuotaLimits)[]) {
    const value = input[key];
    const maximum = GOVERNANCE_MAXIMA[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > maximum) {
      throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', `Quota limit ${key} is invalid: must be between 0 and ${maximum}`);
    }
    if (key !== 'cpu' && !Number.isInteger(value)) {
      throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', `Quota limit ${key} must be an integer`);
    }
  }
  if (input.idle_seconds > input.lifetime_seconds) {
    throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', 'idle_seconds cannot exceed lifetime_seconds');
  }
  if (input.startup_seconds > input.lifetime_seconds) {
    throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', 'startup_seconds cannot exceed lifetime_seconds');
  }
  return { ...input };
}

export function resolveTierQuota(tier: UserTier, overrides?: Partial<QuotaLimits>): QuotaLimits {
  const base = TIER_QUOTAS[tier] || TIER_QUOTAS.free;
  if (!overrides) return { ...base };
  const combined = { ...base, ...overrides };
  return validateQuotaProfile(combined);
}

export function enforceResourceQuota(
  profile: QuotaLimits,
  current: Partial<Record<keyof QuotaLimits, number>>
): void {
  for (const [key, value] of Object.entries(current) as [keyof QuotaLimits, number][]) {
    if (value === undefined || value === null) continue;
    const limit = profile[key];
    if (value > limit) {
      const codeMap: Partial<Record<keyof QuotaLimits, GovernanceFailureCode>> = {
        cpu: 'CPU_LIMIT_EXCEEDED',
        memory_mb: 'MEMORY_LIMIT_EXCEEDED',
        disk_mb: 'DISK_LIMIT_EXCEEDED',
        pids: 'PID_LIMIT_EXCEEDED',
        concurrent_previews: 'CONCURRENT_PREVIEWS_EXCEEDED',
        browser_sessions: 'CONCURRENT_BROWSERS_EXCEEDED',
        agent_sessions: 'CONCURRENT_AGENTS_EXCEEDED',
        model_tokens: 'TOKEN_BUDGET_EXCEEDED',
        tool_calls: 'TOOL_CALL_LIMIT_EXCEEDED',
        execution_seconds: 'TASK_TIMEOUT_EXCEEDED',
        repair_loops: 'REPAIR_LIMIT_EXCEEDED',
        runtime_resources: 'RESOURCE_LIMIT_EXCEEDED',
        lifetime_seconds: 'PREVIEW_TIMEOUT',
        idle_seconds: 'IDLE_TIMEOUT',
      };
      const code = codeMap[key] || 'RESOURCE_LIMIT_EXCEEDED';
      throw new GovernanceError(code, `Limit exceeded for ${key}: ${value} exceeds quota limit of ${limit}`, {
        metric: key,
        current: value,
        limit,
      });
    }
  }
}

export interface ModelInvocationRecord {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens?: number;
  latency_ms: number;
  task_id: string;
  tool_call_count: number;
  timestamp?: number;
}

export class ModelBudgetTracker {
  readonly taskId: string;
  readonly maxTokens: number;
  readonly maxToolCalls: number;
  private readonly invocations: ModelInvocationRecord[] = [];
  private totalInput = 0;
  private totalOutput = 0;
  private totalCached = 0;
  private totalToolCallsCount = 0;
  private totalLatency = 0;

  constructor(options: { taskId: string; maxTokens: number; maxToolCalls: number }) {
    if (!options.taskId || typeof options.taskId !== 'string') {
      throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', 'ModelBudgetTracker requires a valid taskId');
    }
    if (typeof options.maxTokens !== 'number' || options.maxTokens <= 0) {
      throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', 'ModelBudgetTracker requires maxTokens > 0');
    }
    if (typeof options.maxToolCalls !== 'number' || options.maxToolCalls <= 0) {
      throw new GovernanceError('RESOURCE_LIMIT_EXCEEDED', 'ModelBudgetTracker requires maxToolCalls > 0');
    }
    this.taskId = options.taskId;
    this.maxTokens = options.maxTokens;
    this.maxToolCalls = options.maxToolCalls;
  }

  get totalTokens(): number {
    return this.totalInput + this.totalOutput;
  }

  get totalToolCalls(): number {
    return this.totalToolCallsCount;
  }

  get totalLatencyMs(): number {
    return this.totalLatency;
  }

  get records(): readonly ModelInvocationRecord[] {
    return [...this.invocations];
  }

  isExhausted(): boolean {
    return this.totalTokens >= this.maxTokens || this.totalToolCallsCount >= this.maxToolCalls;
  }

  assertWithinBudget(nextEstimatedTokens = 0): void {
    if (this.totalTokens >= this.maxTokens || (nextEstimatedTokens > 0 && this.totalTokens + nextEstimatedTokens > this.maxTokens)) {
      throw new GovernanceError(
        'TOKEN_BUDGET_EXCEEDED',
        `Task token budget exhausted for task ${this.taskId}: used ${this.totalTokens} tokens of limit ${this.maxTokens}`,
        {
          taskId: this.taskId,
          totalTokens: this.totalTokens,
          maxTokens: this.maxTokens,
          estimatedNext: nextEstimatedTokens,
        }
      );
    }
    if (this.totalToolCallsCount >= this.maxToolCalls) {
      throw new GovernanceError(
        'TOOL_CALL_LIMIT_EXCEEDED',
        `Task tool call limit exceeded for task ${this.taskId}: made ${this.totalToolCallsCount} tool calls of limit ${this.maxToolCalls}`,
        {
          taskId: this.taskId,
          totalToolCalls: this.totalToolCallsCount,
          maxToolCalls: this.maxToolCalls,
        }
      );
    }
  }

  recordInvocation(invocation: ModelInvocationRecord): void {
    this.assertWithinBudget();

    if (!invocation || typeof invocation !== 'object') {
      throw new GovernanceError('INTERNAL_ERROR' as GovernanceFailureCode, 'Invalid invocation record');
    }
    const input = Math.max(0, Math.floor(invocation.input_tokens || 0));
    const output = Math.max(0, Math.floor(invocation.output_tokens || 0));
    const cached = Math.max(0, Math.floor(invocation.cached_tokens || 0));
    const tools = Math.max(0, Math.floor(invocation.tool_call_count || 0));
    const latency = Math.max(0, Math.floor(invocation.latency_ms || 0));

    const record: ModelInvocationRecord = {
      model: String(invocation.model || 'unknown'),
      input_tokens: input,
      output_tokens: output,
      cached_tokens: cached,
      latency_ms: latency,
      task_id: this.taskId,
      tool_call_count: tools,
      timestamp: invocation.timestamp ?? Date.now(),
    };

    this.totalInput += input;
    this.totalOutput += output;
    this.totalCached += cached;
    this.totalToolCallsCount += tools;
    this.totalLatency += latency;
    this.invocations.push(record);
  }

  getSummary() {
    return {
      taskId: this.taskId,
      invocationCount: this.invocations.length,
      inputTokens: this.totalInput,
      outputTokens: this.totalOutput,
      totalTokens: this.totalTokens,
      cachedTokens: this.totalCached,
      totalToolCalls: this.totalToolCallsCount,
      totalLatencyMs: this.totalLatency,
      remainingTokens: Math.max(0, this.maxTokens - this.totalTokens),
      remainingToolCalls: Math.max(0, this.maxToolCalls - this.totalToolCallsCount),
      exhausted: this.isExhausted(),
    };
  }
}

export type KillSwitchTarget =
  | { type: 'agent_task'; taskId: string; scope: BuildScope }
  | { type: 'preview'; previewId: string }
  | { type: 'network_egress'; previewId: string }
  | { type: 'session'; scope: BuildScope };

export interface KillSwitchAuditEntry {
  target: KillSwitchTarget;
  actor: string;
  reason: string;
  timestamp: number;
  outcome: 'COMPLETED' | 'FAILED';
  orphansRemaining: number;
  details?: Record<string, unknown>;
}

export class KillSwitchController {
  private readonly activeTasks = new Map<string, { scope: BuildScope; cancelled: boolean; abortController?: AbortController }>();
  private readonly activePreviews = new Map<string, { state: 'RUNNING' | 'STOPPED' | 'DESTROYED'; egressDisabled: boolean }>();
  private readonly auditLog: KillSwitchAuditEntry[] = [];

  registerTask(scope: BuildScope, taskId: string, abortController?: AbortController): void {
    assertScope(scope);
    this.activeTasks.set(taskId, { scope, cancelled: false, abortController });
  }

  registerPreview(previewId: string): void {
    this.activePreviews.set(previewId, { state: 'RUNNING', egressDisabled: false });
  }

  cancelAgentTask(actor: string, scope: BuildScope, taskId: string, reason = 'Operator cancelled task'): boolean {
    assertScope(scope);
    const task = this.activeTasks.get(taskId);
    if (!task) return false;
    if (task.scope.session_id !== scope.session_id || task.scope.project_id !== scope.project_id) {
      throw new GovernanceError('POLICY_DENIED' as GovernanceFailureCode, 'Cross-session task cancellation denied');
    }
    task.cancelled = true;
    task.abortController?.abort();
    this.auditLog.push({
      target: { type: 'agent_task', taskId, scope },
      actor,
      reason,
      timestamp: Date.now(),
      outcome: 'COMPLETED',
      orphansRemaining: 0,
    });
    return true;
  }

  isTaskCancelled(taskId: string): boolean {
    return this.activeTasks.get(taskId)?.cancelled ?? false;
  }

  stopPreview(actor: string, previewId: string, reason = 'Stop preview requested'): boolean {
    const preview = this.activePreviews.get(previewId);
    if (!preview) return false;
    preview.state = 'STOPPED';
    this.auditLog.push({
      target: { type: 'preview', previewId },
      actor,
      reason,
      timestamp: Date.now(),
      outcome: 'COMPLETED',
      orphansRemaining: 0,
    });
    return true;
  }

  disableExternalEgress(actor: string, previewId: string, reason = 'Kill switch: disable external egress'): boolean {
    const preview = this.activePreviews.get(previewId);
    if (!preview) return false;
    preview.egressDisabled = true;
    this.auditLog.push({
      target: { type: 'network_egress', previewId },
      actor,
      reason,
      timestamp: Date.now(),
      outcome: 'COMPLETED',
      orphansRemaining: 0,
    });
    return true;
  }

  isEgressDisabled(previewId: string): boolean {
    return this.activePreviews.get(previewId)?.egressDisabled ?? true;
  }

  async hardDestroyPreview(
    actor: string,
    previewId: string,
    cleanupHook?: () => Promise<{ orphansRemaining: number }>
  ): Promise<{ destroyed: boolean; orphansRemaining: number }> {
    const preview = this.activePreviews.get(previewId);
    let orphansRemaining = 0;
    if (cleanupHook) {
      try {
        const result = await cleanupHook();
        orphansRemaining = result.orphansRemaining;
      } catch {
        orphansRemaining = 1;
      }
    }
    if (preview) {
      preview.state = 'DESTROYED';
      preview.egressDisabled = true;
    }
    const outcome = orphansRemaining === 0 ? 'COMPLETED' : 'FAILED';
    this.auditLog.push({
      target: { type: 'preview', previewId },
      actor,
      reason: 'Kill switch: hard destroy preview',
      timestamp: Date.now(),
      outcome,
      orphansRemaining,
    });
    return { destroyed: orphansRemaining === 0, orphansRemaining };
  }

  cancelAllForSession(
    actor: string,
    scope: BuildScope,
    reason = 'Global BuildSession kill switch invoked'
  ): { tasksCancelled: number; previewsStopped: number } {
    assertScope(scope);
    let tasksCancelled = 0;
    let previewsStopped = 0;

    for (const [taskId, task] of this.activeTasks.entries()) {
      if (task.scope.session_id === scope.session_id) {
        task.cancelled = true;
        task.abortController?.abort();
        tasksCancelled++;
      }
    }

    for (const preview of this.activePreviews.values()) {
      if (preview.state === 'RUNNING') {
        preview.state = 'STOPPED';
        preview.egressDisabled = true;
        previewsStopped++;
      }
    }

    this.auditLog.push({
      target: { type: 'session', scope },
      actor,
      reason,
      timestamp: Date.now(),
      outcome: 'COMPLETED',
      orphansRemaining: 0,
      details: { tasksCancelled, previewsStopped },
    });

    return { tasksCancelled, previewsStopped };
  }

  getAuditLog(): readonly KillSwitchAuditEntry[] {
    return [...this.auditLog];
  }
}
