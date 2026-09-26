import { randomUUID } from 'node:crypto';

const workerId = `local-${process.pid}-${randomUUID().slice(0, 8)}`;
const leases = new Map<string, number>();

export function currentWorkerId(): string {
  return workerId;
}

export function claimLease(executionId: string, expiresAtMs: number): void {
  leases.set(executionId, expiresAtMs);
}

export function renewLease(executionId: string, expiresAtMs: number): void {
  if (leases.has(executionId)) leases.set(executionId, expiresAtMs);
}

export function releaseLease(executionId: string): void {
  leases.delete(executionId);
}

export function leaseOwned(executionId: string, nowMs: number): boolean {
  const expires = leases.get(executionId);
  return typeof expires === 'number' && expires > nowMs;
}
