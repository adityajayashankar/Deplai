import type { PreviewIdentity } from './preview-sandbox';
import type { RunnerResult } from './verification-runners';

/**
 * nextjs-v1 runtime: the digest-pinned Node base plus OpenSSL and the starter lockfile's
 * dependencies, built locally from docker/coding-worker/Dockerfile (target nextjs-runtime).
 */
export const NEXTJS_V1_RUNTIME_IMAGE = 'deplai-nextjs-runtime:1.0.0';
export const APPROVED_RUNTIME_IMAGES = ['postgres:16-alpine', 'python:3.12-slim', 'node:22-alpine', NEXTJS_V1_RUNTIME_IMAGE] as const;
export type ApprovedRuntimeImage = typeof APPROVED_RUNTIME_IMAGES[number];

export const PREVIEW_FAILURE_CODES = [
  'INFRASTRUCTURE_UNAVAILABLE',
  'PREVIEW_IMAGE_PULL_FAILED',
  'PREVIEW_DATABASE_START_FAILED',
  'PREVIEW_MIGRATION_FAILED',
  'PREVIEW_BACKEND_START_FAILED',
  'PREVIEW_BACKEND_UNHEALTHY',
  'PREVIEW_FRONTEND_BUILD_FAILED',
  'PREVIEW_FRONTEND_START_FAILED',
  'PREVIEW_FRONTEND_UNHEALTHY',
  'PREVIEW_RUNTIME_TIMEOUT',
  'PREVIEW_NETWORK_FAILED',
  'PREVIEW_CLEANUP_FAILED',
] as const;
export type PreviewFailureCode = typeof PREVIEW_FAILURE_CODES[number];

export type FailureClass = 'INFRASTRUCTURE_UNAVAILABLE' | 'GENERATED_CODE_FAILED';

export const PREVIEW_TIMEOUTS = {
  imagePullMs: 180_000,
  dependencyInstallMs: 300_000,
  databaseStartupMs: 60_000,
  migrationMs: 45_000,
  backendStartupMs: 90_000,
  frontendBuildMs: 360_000,
  frontendStartupMs: 90_000,
  browserFlowMs: 180_000,
  overallMs: 720_000,
} as const;

export const RUNTIME_RESOURCES = {
  postgres: { memoryMb: 512, cpus: 1, pids: 128 },
  apiBuild: { memoryMb: 768, cpus: 1, pids: 256 },
  api: { memoryMb: 512, cpus: 1, pids: 256 },
  webBuild: { memoryMb: 1536, cpus: 1, pids: 512 },
  web: { memoryMb: 1024, cpus: 1, pids: 256 },
  router: { memoryMb: 256, cpus: 1, pids: 128 },
} as const;

export type PreviewFailure = {
  code: PreviewFailureCode;
  failureClass: FailureClass;
  message: string;
  phase: string;
  service?: string;
};

export type ServiceHealthStatus = 'pending' | 'starting' | 'healthy' | 'unhealthy' | 'failed' | 'stopped' | 'not-started';

export type ServiceHealth = {
  status: ServiceHealthStatus;
  checkedAt: string | null;
  url?: string;
};

export type RuntimeStatus = 'starting' | 'healthy' | 'degraded' | 'failed' | 'stopped';

export type RuntimeLogName = 'postgres' | 'api' | 'web' | 'router';

export type PreviewOriginMode = 'local-loopback' | 'preview-host';

const INFRASTRUCTURE_CODES = new Set<PreviewFailureCode>([
  'INFRASTRUCTURE_UNAVAILABLE',
  'PREVIEW_IMAGE_PULL_FAILED',
  'PREVIEW_DATABASE_START_FAILED',
  'PREVIEW_NETWORK_FAILED',
  'PREVIEW_CLEANUP_FAILED',
]);

export function classifyPreviewFailure(code: PreviewFailureCode, phase = ''): FailureClass {
  if (code === 'PREVIEW_RUNTIME_TIMEOUT' && /backend|frontend|migration|schema|browser/i.test(phase)) return 'GENERATED_CODE_FAILED';
  if (INFRASTRUCTURE_CODES.has(code) || code === 'PREVIEW_RUNTIME_TIMEOUT') return 'INFRASTRUCTURE_UNAVAILABLE';
  return 'GENERATED_CODE_FAILED';
}

export function previewFailure(code: PreviewFailureCode, phase: string, message: string, service?: string): PreviewFailure {
  return { code, failureClass: classifyPreviewFailure(code, phase), message: message.slice(0, 2_000), phase, ...(service ? { service } : {}) };
}

export function runtimeRepairTask(code: string, attempt: number): { id: string; specialist: 'debug-repair'; objective: string; acceptance_criteria: string[] } | null {
  if (attempt > 2) return null;
  const id = code === 'PREVIEW_MIGRATION_FAILED'
    ? 'migration-repair'
    : code === 'PREVIEW_BACKEND_START_FAILED' || code === 'PREVIEW_BACKEND_UNHEALTHY'
      ? 'backend-runtime-repair'
      : code === 'PREVIEW_FRONTEND_BUILD_FAILED' || code === 'PREVIEW_FRONTEND_START_FAILED' || code === 'PREVIEW_FRONTEND_UNHEALTHY'
        ? 'frontend-build-repair'
        : null;
  if (!id) return null;
  return {
    id,
    specialist: 'debug-repair',
    objective: `Repair the runtime failure ${code} using the frozen service logs, then re-run verification.`,
    acceptance_criteria: ['repair-keeps-the-approved-product'],
  };
}

export function previewOriginFor(input: { mode: PreviewOriginMode; previewId: string; port?: number; domain?: string }): string {
  if (input.mode === 'preview-host') {
    const domain = (input.domain || 'preview.deplai.local').replace(/^\.+|\.+$/g, '');
    return `https://${input.previewId}.${domain}`;
  }
  if (!input.port) throw new Error('A loopback preview origin needs a port.');
  return `http://127.0.0.1:${input.port}`;
}

export type RuntimeNames = {
  network: string;
  edge: string;
  postgres: string;
  api: string;
  web: string;
  router: string;
  volumes: { pg: string; api: string; venv: string; web: string };
  transient: string[];
};

export type RuntimeRecord = {
  runtimeId: string;
  previewId: string;
  ownerUserId: string;
  ownerLabel: string;
  identity: PreviewIdentity;
  workspace: string;
  status: RuntimeStatus;
  cancelled: boolean;
  cleaned: boolean;
  origin: string | null;
  originMode: PreviewOriginMode;
  hostPort: number | null;
  internal: { database: string; api: string; web: string };
  health: { database: ServiceHealth; backend: ServiceHealth; frontend: ServiceHealth };
  migration: { ok: boolean; summary: string };
  browser: { ok: boolean; desktop: boolean; mobile: boolean } | null;
  failure: PreviewFailure | null;
  cleanupFailure: PreviewFailure | null;
  stages: Array<{ stage: string; at: string }>;
  logs: Record<RuntimeLogName, string>;
  exitCodes: Record<string, number | null>;
  runners: RunnerResult[];
  names: RuntimeNames;
  containerIds: Partial<Record<'postgres' | 'api' | 'web' | 'router', string>>;
  startedAt: string;
  deadlineMs: number;
  cache: { pip?: string; npm?: string };
};

export function serviceHealth(status: ServiceHealthStatus = 'pending'): ServiceHealth {
  return { status, checkedAt: null };
}

export function runtimeIsReady(record: Pick<RuntimeRecord, 'status' | 'cancelled' | 'health' | 'migration' | 'browser' | 'failure' | 'identity' | 'origin'>): boolean {
  return record.status === 'healthy'
    && !record.cancelled
    && !record.failure
    && record.migration.ok
    && record.health.database.status === 'healthy'
    && record.health.backend.status === 'healthy'
    && record.health.frontend.status === 'healthy'
    && record.browser?.ok === true
    && record.browser.desktop
    && record.browser.mobile
    && Boolean(record.origin);
}
