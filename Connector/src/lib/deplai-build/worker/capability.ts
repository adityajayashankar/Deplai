import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Execution-scoped, short-lived gateway capability for one coding task. It authorises
 * model calls for exactly one execution/task, one GLM model, a bounded number of calls
 * and a bounded output size. It carries no provider key and grants nothing else.
 */

export type WorkerCapabilityScope = {
  v: 1;
  user: string;
  org: string;
  project: string | null;
  execution: string;
  task: string;
  model: string;
  /** Expiry, epoch seconds. */
  exp: number;
  maxCalls: number;
  maxOutputTokens: number;
};

export class WorkerCapabilityError extends Error {
  readonly code: 'CAPABILITY_MISSING' | 'CAPABILITY_INVALID' | 'CAPABILITY_EXPIRED' | 'CAPABILITY_SCOPE';
  constructor(code: WorkerCapabilityError['code'], message: string) {
    super(message);
    this.name = 'WorkerCapabilityError';
    this.code = code;
  }
}

const DOMAIN = 'deplai-coding-worker-v1';
const ID = /^[A-Za-z0-9_-]{1,80}$/;

function mac(key: string, encoded: string): string {
  return createHmac('sha256', key).update(`${DOMAIN}.${encoded}`).digest('hex');
}

export function signWorkerCapability(scope: WorkerCapabilityScope, key: string): string {
  if (!key || key.length < 16) throw new WorkerCapabilityError('CAPABILITY_MISSING', 'A service key is required to sign worker capabilities');
  assertScope(scope);
  const encoded = Buffer.from(JSON.stringify(scope)).toString('base64url');
  return `${encoded}.${mac(key, encoded)}`;
}

export function verifyWorkerCapability(token: string | null | undefined, key: string | undefined, nowSeconds = Date.now() / 1000): WorkerCapabilityScope {
  if (!key) throw new WorkerCapabilityError('CAPABILITY_MISSING', 'Worker capabilities are not configured');
  const [encoded, signature, extra] = (token ?? '').split('.');
  if (!encoded || !signature || extra !== undefined) throw new WorkerCapabilityError('CAPABILITY_INVALID', 'Malformed worker capability');
  const expected = Buffer.from(mac(key, encoded));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new WorkerCapabilityError('CAPABILITY_INVALID', 'Worker capability signature is invalid');
  let scope: WorkerCapabilityScope;
  try {
    scope = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as WorkerCapabilityScope;
  } catch {
    throw new WorkerCapabilityError('CAPABILITY_INVALID', 'Worker capability payload is invalid');
  }
  assertScope(scope);
  if (scope.exp <= nowSeconds) throw new WorkerCapabilityError('CAPABILITY_EXPIRED', 'Worker capability has expired');
  return scope;
}

function assertScope(scope: WorkerCapabilityScope): void {
  const ok = scope && scope.v === 1
    && ID.test(scope.user) && ID.test(scope.org) && ID.test(scope.execution) && ID.test(scope.task)
    && (scope.project === null || ID.test(scope.project))
    && typeof scope.model === 'string' && scope.model.length > 0 && scope.model.length <= 120
    && Number.isFinite(scope.exp)
    && Number.isInteger(scope.maxCalls) && scope.maxCalls > 0 && scope.maxCalls <= 500
    && Number.isInteger(scope.maxOutputTokens) && scope.maxOutputTokens > 0 && scope.maxOutputTokens <= 65_536;
  if (!ok) throw new WorkerCapabilityError('CAPABILITY_SCOPE', 'Worker capability scope is invalid');
}

/** Per-process call ledger used by the stdio relay. The HTTP route uses a durable counter. */
export class CapabilityLedger {
  private readonly calls = new Map<string, number>();

  consume(scope: WorkerCapabilityScope, requestedModel: string, requestedMaxTokens: number): number {
    if (requestedModel !== scope.model) throw new WorkerCapabilityError('CAPABILITY_SCOPE', `Worker requested ${requestedModel}; this capability allows only ${scope.model}`);
    const key = `${scope.execution}:${scope.task}`;
    const used = this.calls.get(key) ?? 0;
    if (used >= scope.maxCalls) throw new WorkerCapabilityError('CAPABILITY_SCOPE', `Model call budget of ${scope.maxCalls} for this task is exhausted`);
    this.calls.set(key, used + 1);
    return Math.min(Math.max(256, Math.floor(requestedMaxTokens) || scope.maxOutputTokens), scope.maxOutputTokens);
  }
}
