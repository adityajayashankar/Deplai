import { claimLease, currentWorkerId, releaseLease, renewLease } from './execution-lease';
import { EXECUTION_LIVENESS, reduceProgress, seedExecutionProgress, signalFromNotice, type ActivityNotice, type ProgressSignal } from './execution-progress';
import type { ExecutionProgress } from './conversation-types';

export function createProgressSession(options: {
  executionId: string;
  conversationId: string;
  specId: string;
  specVersion: number;
  now?: () => string;
  apply: (signal: ProgressSignal) => Promise<void>;
  heartbeatMs?: number;
  leaseMs?: number;
  workerId?: string;
}): {
  seed: ExecutionProgress;
  emit: (notice: ActivityNotice) => Promise<void>;
  stop: () => void;
} {
  const now = options.now ?? (() => new Date().toISOString());
  const workerId = options.workerId ?? currentWorkerId();
  const leaseMs = options.leaseMs ?? EXECUTION_LIVENESS.leaseMs;
  const heartbeatMs = options.heartbeatMs ?? EXECUTION_LIVENESS.heartbeatIntervalMs;
  let current = seedExecutionProgress({
    executionId: options.executionId,
    conversationId: options.conversationId,
    specId: options.specId,
    specVersion: options.specVersion,
    at: now(),
    workerId,
    leaseMs,
  });
  claimLease(options.executionId, Date.parse(current.leaseExpiresAt || '') || Date.parse(current.startedAt) + leaseMs);
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    const run = chain.then(work, work);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  const heartbeat = () => enqueue(async () => {
    if (stopped || current.status !== 'running') return;
    const at = now();
    renewLease(options.executionId, Date.parse(at) + leaseMs);
    const signal: ProgressSignal = { kind: 'heartbeat', at, executionId: options.executionId, conversationId: options.conversationId, workerId, leaseMs };
    const reduced = reduceProgress(current, signal);
    if (reduced.changed && reduced.progress) current = reduced.progress;
    await options.apply(signal);
  });
  const timer = setInterval(() => { void heartbeat(); }, heartbeatMs);
  timer.unref?.();
  return {
    seed: current,
    emit(notice) {
      return enqueue(async () => {
        if (stopped) return;
        const signal = signalFromNotice(current, notice, now(), workerId);
        if (signal.kind !== 'progress') return;
        await options.apply(signal);
        const reduced = reduceProgress(current, signal);
        if (reduced.changed && reduced.progress) {
          current = reduced.progress;
          if (current.leaseExpiresAt) renewLease(options.executionId, Date.parse(current.leaseExpiresAt));
        }
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      releaseLease(options.executionId);
    },
  };
}
