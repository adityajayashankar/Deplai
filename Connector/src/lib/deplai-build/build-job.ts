export type BuildJobStatus = 'queued' | 'running' | 'cancelled' | 'completed' | 'failed';

export type BuildJob = {
  jobId: string;
  projectId: string;
  conversationId: string;
  executionId: string;
  status: BuildJobStatus;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  attempt: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  cancelRequested: boolean;
};

export type JobStore = Map<string, BuildJob>;

export function createJob(input: Omit<BuildJob, 'status' | 'leaseOwner' | 'leaseExpiresAt' | 'attempt' | 'startedAt' | 'finishedAt' | 'cancelRequested'> & { createdAt?: number }): BuildJob {
  return {
    ...input,
    createdAt: input.createdAt ?? Date.now(),
    status: 'queued',
    leaseOwner: null,
    leaseExpiresAt: null,
    attempt: 0,
    startedAt: null,
    finishedAt: null,
    cancelRequested: false,
  };
}

export function claimJob(store: JobStore, workerId: string, now: number, leaseMs: number): BuildJob | null {
  const ready = [...store.values()]
    .filter(job => !job.cancelRequested && (job.status === 'queued' || (job.status === 'running' && (job.leaseExpiresAt ?? 0) <= now)))
    .sort((left, right) => left.createdAt - right.createdAt);
  const job = ready[0];
  if (!job) return null;
  if (job.leaseOwner && job.leaseOwner !== workerId && (job.leaseExpiresAt ?? 0) > now) return null;
  const claimed: BuildJob = {
    ...job,
    status: 'running',
    leaseOwner: workerId,
    leaseExpiresAt: now + leaseMs,
    attempt: job.attempt + 1,
    startedAt: job.startedAt ?? now,
  };
  store.set(job.jobId, claimed);
  return claimed;
}

export function heartbeatJob(store: JobStore, jobId: string, workerId: string, now: number, leaseMs: number): boolean {
  const job = store.get(jobId);
  if (!job || job.leaseOwner !== workerId || job.status !== 'running' || job.cancelRequested) return false;
  store.set(jobId, { ...job, leaseExpiresAt: now + leaseMs });
  return true;
}

export function requestJobCancel(store: JobStore, jobId: string): BuildJob | null {
  const job = store.get(jobId);
  if (!job || job.status === 'completed') return job ?? null;
  const next = { ...job, cancelRequested: true, status: 'cancelled' as const, finishedAt: Date.now(), leaseOwner: null, leaseExpiresAt: null };
  store.set(jobId, next);
  return next;
}

export function finishJob(store: JobStore, jobId: string, workerId: string, status: 'completed' | 'failed'): boolean {
  const job = store.get(jobId);
  if (!job || job.leaseOwner !== workerId || job.cancelRequested) return false;
  store.set(jobId, { ...job, status, finishedAt: Date.now(), leaseOwner: null, leaseExpiresAt: null });
  return true;
}

export function cancellationBlocksWrite(job: BuildJob | undefined): boolean {
  return Boolean(job?.cancelRequested || job?.status === 'cancelled');
}
