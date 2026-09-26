import { assertScope, type BuildScope } from './contracts';

export type ObservabilityStageOutcome = 'COMPLETED' | 'FAILED' | 'SKIPPED' | 'RUNNING';

export interface StageTiming {
  name: string;
  started_at: number;
  completed_at?: number;
  duration_ms: number;
  outcome: ObservabilityStageOutcome;
  failure_code?: string;
  metadata?: Record<string, unknown>;
}

export interface ResourceUsageSnapshot {
  cpu_percent: number;
  memory_mb: number;
  disk_mb: number;
  pids: number;
  timestamp: number;
}

export interface BuilderTrace {
  trace_id: string;
  scope: BuildScope;
  created_at: number;
  completed_at?: number;
  repository_analysis_duration_ms?: number;
  dependency_install_duration_ms?: number;
  agent_invocation_duration_ms?: number;
  browser_qa_duration_ms?: number;
  repair_loop_count: number;
  stages: StageTiming[];
  tool_timings: Record<string, { count: number; total_duration_ms: number; avg_duration_ms: number }>;
  resource_snapshots: ResourceUsageSnapshot[];
  failure_stage?: string;
  failure_reason?: string;
}

export function identifySlowestStage(stages: readonly StageTiming[]): {
  slowest: StageTiming | null;
  total_duration_ms: number;
  percentage: number;
} {
  if (!stages || stages.length === 0) {
    return { slowest: null, total_duration_ms: 0, percentage: 0 };
  }
  let maxDuration = -1;
  let slowest: StageTiming | null = null;
  let total = 0;

  for (const stage of stages) {
    const duration = Math.max(0, stage.duration_ms || 0);
    total += duration;
    if (duration > maxDuration) {
      maxDuration = duration;
      slowest = stage;
    }
  }

  const percentage = total > 0 && slowest ? Math.round((slowest.duration_ms / total) * 1000) / 10 : 0;
  return { slowest, total_duration_ms: total, percentage };
}

export class BuilderObservabilityStore {
  private readonly traces = new Map<string, BuilderTrace>();

  createTrace(scope: BuildScope, traceId = `trace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`): BuilderTrace {
    assertScope(scope);
    const trace: BuilderTrace = {
      trace_id: traceId,
      scope: { ...scope },
      created_at: Date.now(),
      repair_loop_count: 0,
      stages: [],
      tool_timings: {},
      resource_snapshots: [],
    };
    this.traces.set(traceId, trace);
    return trace;
  }

  getTrace(traceId: string): BuilderTrace | undefined {
    return this.traces.get(traceId);
  }

  recordStage(traceId: string, stage: StageTiming): void {
    const trace = this.traces.get(traceId);
    if (!trace) throw new Error(`Trace ${traceId} not found`);
    trace.stages.push({ ...stage });
    if (stage.outcome === 'FAILED') {
      trace.failure_stage = stage.name;
      trace.failure_reason = stage.failure_code;
    }
    if (stage.name === 'install' || stage.name === 'dependencies') {
      trace.dependency_install_duration_ms = stage.duration_ms;
    }
    if (stage.name === 'repository_analysis' || stage.name === 'analyst') {
      trace.repository_analysis_duration_ms = stage.duration_ms;
    }
    if (stage.name === 'browser_qa' || stage.name === 'browser_benchmark') {
      trace.browser_qa_duration_ms = stage.duration_ms;
    }
  }

  recordToolTiming(traceId: string, toolName: string, durationMs: number): void {
    const trace = this.traces.get(traceId);
    if (!trace) throw new Error(`Trace ${traceId} not found`);
    const current = trace.tool_timings[toolName] || { count: 0, total_duration_ms: 0, avg_duration_ms: 0 };
    current.count += 1;
    current.total_duration_ms += durationMs;
    current.avg_duration_ms = Math.round((current.total_duration_ms / current.count) * 10) / 10;
    trace.tool_timings[toolName] = current;
  }

  recordResourceUsage(traceId: string, snapshot: ResourceUsageSnapshot): void {
    const trace = this.traces.get(traceId);
    if (!trace) throw new Error(`Trace ${traceId} not found`);
    trace.resource_snapshots.push({ ...snapshot });
  }

  incrementRepairLoop(traceId: string): number {
    const trace = this.traces.get(traceId);
    if (!trace) throw new Error(`Trace ${traceId} not found`);
    trace.repair_loop_count += 1;
    return trace.repair_loop_count;
  }

  completeTrace(traceId: string, failure?: { stage: string; reason: string }): BuilderTrace {
    const trace = this.traces.get(traceId);
    if (!trace) throw new Error(`Trace ${traceId} not found`);
    trace.completed_at = Date.now();
    if (failure) {
      trace.failure_stage = failure.stage;
      trace.failure_reason = failure.reason;
    }
    return { ...trace };
  }

  findSlowestStartupStage(traceId: string) {
    const trace = this.traces.get(traceId);
    if (!trace) throw new Error(`Trace ${traceId} not found`);
    return identifySlowestStage(trace.stages);
  }
}
