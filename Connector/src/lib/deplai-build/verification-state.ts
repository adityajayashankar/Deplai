import { failureDigest } from './specialist-lifecycle';

export type VerificationState = 'pending' | 'running' | 'passed' | 'failed' | 'skipped';

export type VerificationSkipPolicy = 'forbid' | 'allow' | 'browser-only';

export type VerificationSnapshot = {
  state: VerificationState;
  exitCode?: number | null;
  summary?: string;
  revision?: string;
  completedAt?: string;
};

/** Current result for one required verification command. Pending is not a pass. */
export type VerificationRecord = {
  id: string;
  command: string[];
  state: VerificationState;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  summary?: string;
  skipReason?: string;
  revision?: string;
  rerunCount: number;
  skipAllowed: boolean;
  invalidated: boolean;
  history: VerificationSnapshot[];
};

export type VerificationTrace = {
  id: string;
  command: string[];
  state: VerificationState;
  startedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  summary?: string;
  skipReason?: string;
  revision?: string;
  rerunCount: number;
};

export type VerificationBlockReason = 'pending' | 'running' | 'failed' | 'stale' | 'skipped';

export type VerificationRunStatus = 'running' | 'passed' | 'failed' | 'cancelled';

/** One deterministic verification batch. Repair context uses the latest run. */
export type VerificationRunRecord = {
  id: string;
  worktreeGeneration: string;
  startedAt: string;
  finishedAt?: string;
  status: VerificationRunStatus;
  runnerResults: Array<{
    id: string;
    command: string[];
    state: VerificationState;
    exitCode: number | null;
    summary: string;
  }>;
};

export const BROWSER_VERIFICATION_SKIP_REASON = 'Browser verification cannot run in the agent command runner. Downstream browser review still applies.';
export const UNAVAILABLE_VERIFICATION_SKIP_REASON = 'Verification command is not executable in this environment.';

const SUMMARY_LIMIT = 1_200;

export function worktreeRevision(generation: number): string {
  return `g${generation}`;
}

export function isBrowserVerificationCommand(command: readonly string[]): boolean {
  return command.length === 3 && command[0] === 'npx' && command[1] === 'playwright' && command[2] === 'test';
}

export function skipAllowedFor(command: readonly string[], policy: VerificationSkipPolicy): boolean {
  if (policy === 'allow') return true;
  if (policy === 'forbid') return false;
  return isBrowserVerificationCommand(command);
}

export function commandFromText(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean).slice(0, 64);
}

export function buildVerificationRecords(input?: { verificationCommands?: string[]; verificationArgv?: string[][]; verificationSkipPolicy?: VerificationSkipPolicy }): VerificationRecord[] {
  const policy = input?.verificationSkipPolicy ?? 'browser-only';
  const commands = input?.verificationArgv?.length
    ? input.verificationArgv.map(argv => argv.map(part => String(part)))
    : (input?.verificationCommands ?? []).map(commandFromText);
  return commands.filter(command => command.length > 0).map((command, index) => ({
    id: `verification-${index + 1}`,
    command,
    state: 'pending',
    rerunCount: 0,
    skipAllowed: skipAllowedFor(command, policy),
    invalidated: false,
    history: [],
  }));
}

export function verificationTrace(records: readonly VerificationRecord[]): VerificationTrace[] {
  return records.map(record => ({
    id: record.id,
    command: [...record.command],
    state: record.state,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    exitCode: record.exitCode,
    summary: record.summary ? boundedText(record.summary, SUMMARY_LIMIT) : record.summary,
    skipReason: record.skipReason,
    revision: record.revision,
    rerunCount: record.rerunCount,
  }));
}

/** A previous pass is stale when the worktree generation has moved. */
export function syncVerificationFreshness(records: VerificationRecord[], generation: string): number {
  let count = 0;
  for (const record of records) {
    if (record.state === 'pending' || record.state === 'running') continue;
    if (record.revision === undefined || record.revision === generation) continue;
    record.history = [...record.history, {
      state: record.state,
      exitCode: record.exitCode,
      summary: record.summary,
      revision: record.revision,
      completedAt: record.completedAt,
    }].slice(-8);
    record.state = 'pending';
    record.invalidated = true;
    record.exitCode = undefined;
    record.summary = undefined;
    record.skipReason = undefined;
    record.completedAt = undefined;
    record.durationMs = undefined;
    count += 1;
  }
  return count;
}

export function verificationBlockReason(records: readonly VerificationRecord[], generation: string): VerificationBlockReason | null {
  for (const record of records) {
    if (record.state === 'passed' && record.revision !== generation) return 'stale';
    if (record.state === 'pending') return record.invalidated ? 'stale' : 'pending';
    if (record.state === 'running') return 'running';
    if (record.state === 'failed') return 'failed';
    if (record.state === 'skipped' && (!record.skipAllowed || !record.skipReason)) return 'skipped';
  }
  return null;
}

export function beginVerificationRun(record: VerificationRecord, now = new Date()): void {
  record.state = 'running';
  record.startedAt = now.toISOString();
  record.invalidated = false;
}

export function finishVerificationRun(record: VerificationRecord, result: { ok: boolean; exitCode: number | null; summary: string }, generation: string, startedMs: number, now = new Date()): void {
  record.state = result.ok ? 'passed' : 'failed';
  record.exitCode = result.exitCode;
  record.summary = boundedText(result.summary, SUMMARY_LIMIT);
  record.skipReason = undefined;
  record.completedAt = now.toISOString();
  record.durationMs = Math.max(0, now.getTime() - startedMs);
  record.revision = generation;
  record.rerunCount += 1;
  record.invalidated = false;
}

export function finishVerificationSkip(record: VerificationRecord, reason: string, generation: string, now = new Date()): void {
  record.state = 'skipped';
  record.skipReason = reason;
  record.summary = reason;
  record.exitCode = undefined;
  record.completedAt = now.toISOString();
  record.durationMs = 0;
  record.revision = generation;
  record.rerunCount += 1;
  record.invalidated = false;
}

export function verificationFailureBody(records: readonly VerificationRecord[]): Record<string, unknown> {
  const failed = records.filter(record => record.state === 'failed');
  const first = failed[0];
  return {
    ok: false,
    code: 'VERIFICATION_FAILED',
    message: 'Required verification failed',
    verification: first ? {
      command: [...first.command],
      exitCode: first.exitCode ?? null,
      summary: boundedText(first.summary ?? '', SUMMARY_LIMIT),
    } : undefined,
    failures: failed.slice(0, 5).map(record => ({
      id: record.id,
      command: [...record.command],
      exitCode: record.exitCode ?? null,
      summary: boundedText(record.summary ?? '', SUMMARY_LIMIT),
    })),
  };
}

export function boundedVerificationSummary(summary: string | undefined): string {
  return boundedText((summary ?? '').replace(/\s+/g, ' ').trim(), 400);
}

function boundedText(value: string, limit: number): string {
  return value.length <= limit ? value : failureDigest(value, limit);
}
