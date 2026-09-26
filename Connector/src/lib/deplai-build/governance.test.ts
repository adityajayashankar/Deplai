import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TIER_QUOTAS,
  resolveTierQuota,
  validateQuotaProfile,
  enforceResourceQuota,
  ModelBudgetTracker,
  KillSwitchController,
  GovernanceError,
} from './governance';
import {
  BuilderObservabilityStore,
  identifySlowestStage,
} from './observability';
import type { BuildScope } from './contracts';

const scope: BuildScope = {
  owner_user_id: 'user-1',
  organization_id: 'org-1',
  project_id: 'proj-1',
  session_id: 'sess-1',
};

test('tier quotas: free, pro, and enterprise profiles validate and respect bounds', () => {
  for (const tier of ['free', 'pro', 'enterprise'] as const) {
    const profile = resolveTierQuota(tier);
    assert.deepEqual(validateQuotaProfile(profile), profile);
    assert.ok(profile.cpu > 0);
    assert.ok(profile.memory_mb >= 1024);
    assert.ok(profile.disk_mb >= 2048);
    assert.ok(profile.pids >= 64);
  }

  // Free tier has tighter bounds than Pro, which has tighter bounds than Enterprise
  assert.ok(TIER_QUOTAS.free.cpu < TIER_QUOTAS.pro.cpu);
  assert.ok(TIER_QUOTAS.pro.cpu < TIER_QUOTAS.enterprise.cpu);
  assert.ok(TIER_QUOTAS.free.model_tokens < TIER_QUOTAS.pro.model_tokens);
  assert.ok(TIER_QUOTAS.pro.model_tokens < TIER_QUOTAS.enterprise.model_tokens);

  // Overrides apply cleanly when valid
  const customized = resolveTierQuota('free', { cpu: 1.5, memory_mb: 2048 });
  assert.equal(customized.cpu, 1.5);
  assert.equal(customized.memory_mb, 2048);

  // Excessive, negative, or invalid overrides fail closed
  assert.throws(() => resolveTierQuota('free', { cpu: 16 }), /must be between/);
  assert.throws(() => resolveTierQuota('pro', { pids: 0 }), /must be between/);
  assert.throws(() => resolveTierQuota('enterprise', { lifetime_seconds: 500, idle_seconds: 1000 }), /cannot exceed/);
});

test('deterministic resource enforcement triggers controlled failure codes', () => {
  const profile = resolveTierQuota('free');

  // Within limits passes
  assert.doesNotThrow(() => enforceResourceQuota(profile, { cpu: 0.8, memory_mb: 512, pids: 32 }));

  // CPU exceeded triggers CPU_LIMIT_EXCEEDED
  assert.throws(
    () => enforceResourceQuota(profile, { cpu: 1.5 }),
    (err: unknown) => err instanceof GovernanceError && err.code === 'CPU_LIMIT_EXCEEDED'
  );

  // Memory exceeded triggers MEMORY_LIMIT_EXCEEDED
  assert.throws(
    () => enforceResourceQuota(profile, { memory_mb: 2048 }),
    (err: unknown) => err instanceof GovernanceError && err.code === 'MEMORY_LIMIT_EXCEEDED'
  );

  // Concurrent previews exceeded
  assert.throws(
    () => enforceResourceQuota(profile, { concurrent_previews: 2 }),
    (err: unknown) => err instanceof GovernanceError && err.code === 'CONCURRENT_PREVIEWS_EXCEEDED'
  );

  // PIDs exceeded triggers PID_LIMIT_EXCEEDED
  assert.throws(
    () => enforceResourceQuota(profile, { pids: 128 }),
    (err: unknown) => err instanceof GovernanceError && err.code === 'PID_LIMIT_EXCEEDED'
  );
});

test('token budget exhaustion stops agent predictably and records metrics', () => {
  const tracker = new ModelBudgetTracker({ taskId: 'task-gen-1', maxTokens: 1000, maxToolCalls: 5 });

  assert.equal(tracker.isExhausted(), false);
  assert.doesNotThrow(() => tracker.assertWithinBudget());

  // Record first invocation: 400 input, 200 output = 600 tokens
  tracker.recordInvocation({
    model: 'z-ai/glm-5.3',
    input_tokens: 400,
    output_tokens: 200,
    cached_tokens: 50,
    latency_ms: 1200,
    task_id: 'task-gen-1',
    tool_call_count: 2,
  });

  assert.equal(tracker.totalTokens, 600);
  assert.equal(tracker.totalToolCalls, 2);
  assert.equal(tracker.totalLatencyMs, 1200);
  assert.equal(tracker.isExhausted(), false);

  // Second invocation: 300 input, 150 output = 450 tokens. Total = 1050 tokens (> 1000 limit)
  tracker.recordInvocation({
    model: 'z-ai/glm-5.3',
    input_tokens: 300,
    output_tokens: 150,
    cached_tokens: 0,
    latency_ms: 950,
    task_id: 'task-gen-1',
    tool_call_count: 1,
  });

  assert.equal(tracker.totalTokens, 1050);
  assert.equal(tracker.isExhausted(), true);

  // Next attempt must immediately throw TOKEN_BUDGET_EXCEEDED before any model call
  assert.throws(
    () => tracker.assertWithinBudget(),
    (err: unknown) => err instanceof GovernanceError && err.code === 'TOKEN_BUDGET_EXCEEDED'
  );

  // Recording invocation when exhausted throws
  assert.throws(
    () =>
      tracker.recordInvocation({
        model: 'z-ai/glm-5.3',
        input_tokens: 10,
        output_tokens: 10,
        latency_ms: 100,
        task_id: 'task-gen-1',
        tool_call_count: 0,
      }),
    (err: unknown) => err instanceof GovernanceError && err.code === 'TOKEN_BUDGET_EXCEEDED'
  );

  const summary = tracker.getSummary();
  assert.equal(summary.exhausted, true);
  assert.equal(summary.invocationCount, 2);
  assert.equal(summary.totalTokens, 1050);
  assert.equal(summary.cachedTokens, 50);
});

test('tool call limit stops agent turns when exceeded', () => {
  const tracker = new ModelBudgetTracker({ taskId: 'task-repair-1', maxTokens: 50000, maxToolCalls: 2 });

  tracker.recordInvocation({
    model: 'z-ai/glm-5.3',
    input_tokens: 100,
    output_tokens: 50,
    latency_ms: 500,
    task_id: 'task-repair-1',
    tool_call_count: 2,
  });

  assert.equal(tracker.totalToolCalls, 2);
  assert.equal(tracker.isExhausted(), true);

  assert.throws(
    () => tracker.assertWithinBudget(),
    (err: unknown) => err instanceof GovernanceError && err.code === 'TOOL_CALL_LIMIT_EXCEEDED'
  );
});

test('kill switches: task cancel, preview stop, egress disable, hard destroy and global session cancel', async () => {
  const killSwitch = new KillSwitchController();
  const abortController = new AbortController();

  killSwitch.registerTask(scope, 'task-build-1', abortController);
  killSwitch.registerPreview('preview-1234');

  assert.equal(killSwitch.isTaskCancelled('task-build-1'), false);
  assert.equal(killSwitch.isEgressDisabled('preview-1234'), false);

  // 1. Cancel agent task
  assert.equal(killSwitch.cancelAgentTask('operator-user', scope, 'task-build-1'), true);
  assert.equal(killSwitch.isTaskCancelled('task-build-1'), true);
  assert.equal(abortController.signal.aborted, true);

  // Cross-session cancel is rejected
  const otherScope = { ...scope, session_id: 'other-session' };
  assert.throws(
    () => killSwitch.cancelAgentTask('operator-user', otherScope, 'task-build-1'),
    /Cross-session/
  );

  // 2. Stop preview
  assert.equal(killSwitch.stopPreview('operator-user', 'preview-1234'), true);

  // 3. Disable external network egress
  assert.equal(killSwitch.disableExternalEgress('operator-user', 'preview-1234'), true);
  assert.equal(killSwitch.isEgressDisabled('preview-1234'), true);

  // 4. Hard destroy preview with zero orphans proof
  let containersCleaned = false;
  let volumesCleaned = false;
  const result = await killSwitch.hardDestroyPreview('operator-user', 'preview-1234', async () => {
    containersCleaned = true;
    volumesCleaned = true;
    return { orphansRemaining: 0 };
  });

  assert.equal(result.destroyed, true);
  assert.equal(result.orphansRemaining, 0);
  assert.ok(containersCleaned && volumesCleaned);

  // 5. Global session cancellation cancels all active tasks and previews
  const taskA = new AbortController();
  const taskB = new AbortController();
  killSwitch.registerTask(scope, 'task-a', taskA);
  killSwitch.registerTask(scope, 'task-b', taskB);
  killSwitch.registerPreview('preview-5678');

  const globalResult = killSwitch.cancelAllForSession('operator-user', scope);
  assert.equal(globalResult.tasksCancelled, 3);
  assert.equal(globalResult.previewsStopped, 1);
  assert.equal(taskA.signal.aborted, true);
  assert.equal(taskB.signal.aborted, true);

  const audits = killSwitch.getAuditLog();
  assert.ok(audits.length >= 5);
  assert.ok(audits.every(a => a.outcome === 'COMPLETED'));
});

test('builder observability instruments stages, tool timings, and identifies slowest startup stage', () => {
  const store = new BuilderObservabilityStore();
  const trace = store.createTrace(scope, 'trace-bench-1');

  // Record startup stages
  store.recordStage(trace.trace_id, {
    name: 'revision',
    started_at: 1000,
    duration_ms: 120,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'sandbox',
    started_at: 1120,
    duration_ms: 450,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'postgres',
    started_at: 1570,
    duration_ms: 980,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'install',
    started_at: 2550,
    duration_ms: 3200,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'secrets',
    started_at: 5750,
    duration_ms: 80,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'start:backend',
    started_at: 5830,
    duration_ms: 600,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'start:frontend',
    started_at: 6430,
    duration_ms: 750,
    outcome: 'COMPLETED',
  });
  store.recordStage(trace.trace_id, {
    name: 'gateway',
    started_at: 7180,
    duration_ms: 220,
    outcome: 'COMPLETED',
  });

  // Record tool timings
  store.recordToolTiming(trace.trace_id, 'git', 45);
  store.recordToolTiming(trace.trace_id, 'git', 55);
  store.recordToolTiming(trace.trace_id, 'docker', 300);

  // Record resource snapshot
  store.recordResourceUsage(trace.trace_id, {
    cpu_percent: 42.5,
    memory_mb: 850,
    disk_mb: 1200,
    pids: 48,
    timestamp: Date.now(),
  });

  store.completeTrace(trace.trace_id);

  // Identify the slowest stage
  const { slowest, total_duration_ms, percentage } = store.findSlowestStartupStage(trace.trace_id);
  assert.ok(slowest !== null);
  assert.equal(slowest?.name, 'install');
  assert.equal(slowest?.duration_ms, 3200);
  assert.equal(total_duration_ms, 120 + 450 + 980 + 3200 + 80 + 600 + 750 + 220);
  assert.ok(percentage > 40 && percentage < 60);

  // Tool timing averages
  const fetched = store.getTrace(trace.trace_id)!;
  assert.equal(fetched.tool_timings.git.count, 2);
  assert.equal(fetched.tool_timings.git.avg_duration_ms, 50);
  assert.equal(fetched.dependency_install_duration_ms, 3200);
  assert.equal(fetched.resource_snapshots.length, 1);
});

test('slowest stage handles empty and edge cases', () => {
  assert.deepEqual(identifySlowestStage([]), { slowest: null, total_duration_ms: 0, percentage: 0 });
});
