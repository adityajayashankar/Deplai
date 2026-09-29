/**
 * Durable, redacted evidence from the application preview gate for one revision.
 * Stored as the `runtime-gate.json` execution artifact on success and failure, so the
 * workspace can show exactly which gates ran without the runtime still being alive.
 * A section is null when that gate did not run for this revision.
 */
export type GateCheck = { id: string; status: 'passed' | 'failed' | 'skipped'; detail: string };

export type RuntimeGateEvidence = {
  version: 1;
  executionId: string;
  revisionId: string;
  status: 'passed' | 'failed';
  failure: { code: string; message: string; service: string | null } | null;
  repairs: number;
  migration: { passed: boolean; summary: string } | null;
  health: { database: boolean; backend: boolean; frontend: boolean } | null;
  openApi: { passed: boolean; divergence: string[] } | null;
  browser: { passed: boolean; steps: GateCheck[]; consoleErrors: number; desktop: boolean; mobile: boolean } | null;
  accessibility: { passed: boolean; detail: string } | null;
  schemaFuzz: { passed: boolean; summary: string } | null;
  security: { passed: boolean; checks: GateCheck[] } | null;
  critics: { product: string[]; visual: string[]; code: string[]; blockers: string[] } | null;
  dimensions: Record<string, boolean> | null;
  isolation: { passed: boolean; reasons: string[] } | null;
  stages: Array<{ stage: string; at: string }>;
  logs: { router: string[]; postgres: string[]; api: string[]; web: string[] };
  /** Findings that started each preview repair, kept even when a later attempt overwrites the check sections. */
  repairTriggers: Array<{ attempt: number; taskId: string; source: 'runtime' | 'review'; revisionId: string; findings: string }>;
  recordedAt: string;
};

export const RUNTIME_GATE_ARTIFACT = 'runtime-gate.json';

export function emptyGateEvidence(executionId: string, revisionId: string): RuntimeGateEvidence {
  return {
    version: 1,
    executionId,
    revisionId,
    status: 'failed',
    failure: null,
    repairs: 0,
    migration: null,
    health: null,
    openApi: null,
    browser: null,
    accessibility: null,
    schemaFuzz: null,
    security: null,
    critics: null,
    dimensions: null,
    isolation: null,
    stages: [],
    logs: { router: [], postgres: [], api: [], web: [] },
    repairTriggers: [],
    recordedAt: new Date(0).toISOString(),
  };
}

const text = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : '';
const bool = (value: unknown) => value === true;
const strings = (value: unknown, count: number, limit: number) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, count).map(item => item.slice(0, limit)) : [];
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function checks(value: unknown): GateCheck[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 60).flatMap((item) => {
    const row = record(item);
    if (!row) return [];
    const status = row.status === 'passed' || row.status === 'skipped' ? row.status : 'failed';
    return [{ id: text(row.id, 120), status, detail: text(row.detail, 600) }];
  });
}

/** Parses stored evidence defensively; anything malformed becomes null rather than a guessed pass. */
export function parseGateEvidence(raw: string | null): RuntimeGateEvidence | null {
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  const row = record(value);
  if (!row || row.version !== 1 || typeof row.executionId !== 'string' || typeof row.revisionId !== 'string') return null;
  const section = <T>(key: string, map: (item: Record<string, unknown>) => T): T | null => {
    const item = record(row[key]);
    return item ? map(item) : null;
  };
  const logs = record(row.logs) ?? {};
  return {
    version: 1,
    executionId: row.executionId,
    revisionId: row.revisionId,
    status: row.status === 'passed' ? 'passed' : 'failed',
    failure: section('failure', item => ({ code: text(item.code, 80), message: text(item.message, 1200), service: typeof item.service === 'string' ? item.service.slice(0, 40) : null })),
    repairs: Number.isFinite(row.repairs) ? Number(row.repairs) : 0,
    migration: section('migration', item => ({ passed: bool(item.passed), summary: text(item.summary, 600) })),
    health: section('health', item => ({ database: bool(item.database), backend: bool(item.backend), frontend: bool(item.frontend) })),
    openApi: section('openApi', item => ({ passed: bool(item.passed), divergence: strings(item.divergence, 40, 300) })),
    browser: section('browser', item => ({ passed: bool(item.passed), steps: checks(item.steps), consoleErrors: Number(item.consoleErrors) || 0, desktop: bool(item.desktop), mobile: bool(item.mobile) })),
    accessibility: section('accessibility', item => ({ passed: bool(item.passed), detail: text(item.detail, 600) })),
    schemaFuzz: section('schemaFuzz', item => ({ passed: bool(item.passed), summary: text(item.summary, 1200) })),
    security: section('security', item => ({ passed: bool(item.passed), checks: checks(item.checks) })),
    critics: section('critics', item => ({ product: strings(item.product, 30, 400), visual: strings(item.visual, 30, 400), code: strings(item.code, 30, 400), blockers: strings(item.blockers, 60, 400) })),
    dimensions: section('dimensions', item => Object.fromEntries(Object.entries(item).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))),
    isolation: section('isolation', item => ({ passed: bool(item.passed), reasons: strings(item.reasons, 20, 300) })),
    stages: Array.isArray(row.stages) ? row.stages.slice(-40).flatMap((item) => {
      const stage = record(item);
      return stage ? [{ stage: text(stage.stage, 160), at: text(stage.at, 40) }] : [];
    }) : [],
    logs: { router: strings(logs.router, 200, 2000), postgres: strings(logs.postgres, 200, 2000), api: strings(logs.api, 200, 2000), web: strings(logs.web, 200, 2000) },
    repairTriggers: Array.isArray(row.repairTriggers) ? row.repairTriggers.slice(0, 8).flatMap((item) => {
      const trigger = record(item);
      if (!trigger) return [];
      return [{
        attempt: Number(trigger.attempt) || 0,
        taskId: text(trigger.taskId, 80),
        source: trigger.source === 'review' ? 'review' as const : 'runtime' as const,
        revisionId: text(trigger.revisionId, 64),
        findings: text(trigger.findings, 4000),
      }];
    }) : [],
    recordedAt: text(row.recordedAt, 40),
  };
}
