import { redactPreviewLog } from './preview-workspace-contract';

type ServiceStatus = 'pending' | 'starting' | 'healthy' | 'unhealthy' | 'failed' | 'stopped' | 'not-started';
type RuntimeState = 'starting' | 'healthy' | 'degraded' | 'failed' | 'stopped';
type ServiceName = 'database' | 'backend' | 'frontend';
export type RuntimeLogStream = 'postgres' | 'api' | 'web' | 'router';

/** The runtime facts the Agent workspace may show. No origin, container, port, or health URL leaves the server. */
export type AgentRuntimeView = {
  executionId: string;
  revisionId: string;
  specVersion: number;
  status: RuntimeState;
  startedAt: string;
  services: Array<{ id: ServiceName; status: ServiceStatus; checkedAt: string | null }>;
  migrationPassed: boolean;
  browserPassed: boolean;
  desktopScreenshot: boolean;
  mobileScreenshot: boolean;
  failure: { code: string; phase: string; service: string | null; message: string } | null;
  stages: Array<{ stage: string; at: string }>;
  logs: Record<RuntimeLogStream, string[]>;
};

type RuntimeStatusInput = {
  executionId: string;
  revisionId: string;
  specVersion: number;
  status: RuntimeState;
  startedAt: string;
  health: Record<ServiceName, { status: ServiceStatus; checkedAt: string | null }>;
  migrationPassed: boolean;
  browserPassed: boolean;
  desktopScreenshot: boolean;
  mobileScreenshot: boolean;
  failure: { code: string; phase: string; service?: string; message: string } | null;
  stages: Array<{ stage: string; at: string }>;
};

const LOG_LINES = 200;
const STAGE_LIMIT = 40;
const STREAMS: RuntimeLogStream[] = ['postgres', 'api', 'web', 'router'];
const SERVICES: ServiceName[] = ['database', 'backend', 'frontend'];

export function toRuntimeView(status: RuntimeStatusInput, logs: Partial<Record<RuntimeLogStream, string>> | null): AgentRuntimeView {
  const tails = {} as Record<RuntimeLogStream, string[]>;
  for (const stream of STREAMS) tails[stream] = logTail(logs?.[stream] ?? '');
  return {
    executionId: status.executionId,
    revisionId: status.revisionId,
    specVersion: status.specVersion,
    status: status.status,
    startedAt: status.startedAt,
    services: SERVICES.map((id) => ({ id, status: status.health[id]?.status ?? 'pending', checkedAt: status.health[id]?.checkedAt ?? null })),
    migrationPassed: status.migrationPassed,
    browserPassed: status.browserPassed,
    desktopScreenshot: status.desktopScreenshot,
    mobileScreenshot: status.mobileScreenshot,
    failure: status.failure ? {
      code: status.failure.code,
      phase: status.failure.phase.slice(0, 80),
      service: status.failure.service?.slice(0, 40) ?? null,
      message: redactPreviewLog(status.failure.message).slice(0, 500),
    } : null,
    stages: status.stages.slice(-STAGE_LIMIT).map((item) => ({ stage: item.stage.slice(0, 120), at: item.at })),
    logs: tails,
  };
}

function logTail(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim()).slice(-LOG_LINES).map((line) => redactPreviewLog(line).slice(0, 600));
}
