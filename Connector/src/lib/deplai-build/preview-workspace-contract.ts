export const PREVIEW_STATES = ['STARTING', 'RUNNING', 'HEALTHY', 'STOPPED', 'EXPIRED', 'FAILED', 'CANCELLED', 'UNKNOWN'] as const;
export const SERVICE_STATES = ['STARTING', 'RUNNING', 'HEALTHY', 'STOPPED', 'CRASHED', 'RESTARTING', 'BLOCKED', 'UNKNOWN'] as const;
export const CONTROL_ACTIONS = ['restart_service', 'restart_preview', 'reset_data', 'stop_preview', 'start_preview'] as const;
export type PreviewState = typeof PREVIEW_STATES[number];
export type ServiceState = typeof SERVICE_STATES[number];
export type PreviewControlAction = typeof CONTROL_ACTIONS[number];

export type SessionRow = { session_id: string; source_type: 'NEW_PROJECT' | 'IMPORT_REPOSITORY'; source_revision: string | null; state: string; active_worktree_id: string | null; active_preview_revision: string | null; preview_id: string | null; snapshot_preview_id: string | null; snapshot_revision: string | null; snapshot_worktree_id: string | null; preview_state: string | null; health_state: string | null; preview_origin: string | null; failure_stage: string | null; failure_code: string | null; idle_expires_at: string | Date | null; observed_at: string | Date | null };
export type ServiceRow = { service_id: string; resource_type: string; state: string; health_state: string; internal_port: number | null; internal_route: string | null; revision: string | null; restart_count: number; metrics_json: unknown; observed_at: string | Date };
export type LogRow = { service_id: string; sequence: number; level: string; message: string; observed_at: string | Date };
export type ControlRow = { request_id: string; action: string; service_id: string | null; state: string; requested_at: string | Date; observed_at: string | Date | null; failure_code: string | null };
export type PreviewService = { id: string; type: string; state: ServiceState; health: ServiceState; port: number | null; route: string | null; revision: string | null; restartCount: number; metrics: Record<string, number | string | boolean> | null; observedAt: string };
export type PreviewLog = { serviceId: string; sequence: number; level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'; message: string; observedAt: string };
export type PreviewControlRequest = { id: string; action: PreviewControlAction; serviceId: string | null; state: 'REQUESTED' | 'RUNNING' | 'COMPLETED' | 'FAILED'; requestedAt: string; observedAt: string | null; failureCode: string | null };
export type BuildWorkspaceSnapshot = { sessionId: string; sourceType: 'NEW_PROJECT' | 'IMPORT_REPOSITORY'; preserveExisting: boolean; sourceRevision: string | null; buildState: string; activeRevision: string | null; worktreeId: string | null; preview: { id: string | null; state: PreviewState; health: PreviewState; origin: string | null; failureStage: string | null; failureCode: string | null; idleExpiresAt: string | null; observedAt: string | null }; services: PreviewService[]; logs: PreviewLog[]; controls: PreviewControlRequest[]; };

const iso = (value: string | Date | null): string | null => { if (value === null) return null; const parsed = new Date(value); return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString(); };
function listed<T extends string>(value: string | null, values: readonly T[]): T | 'UNKNOWN' { return value && (values as readonly string[]).includes(value) ? value as T : 'UNKNOWN'; }
function safeOrigin(value: string | null): string | null { if (!value || value.length > 2048) return null; try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null; } catch { return null; } }
function safeRoute(value: string | null): string | null { return value && /^\/[a-zA-Z0-9/_-]{0,254}$/.test(value) ? value : null; }
function safeMetrics(value: unknown): Record<string, number | string | boolean> | null {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return null; } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output: Record<string, number | string | boolean> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || Object.keys(output).length >= 20 || /\b(?:password|secret|token|key)\b/i.test(key)) continue;
    if (typeof raw === 'boolean' || (typeof raw === 'number' && Number.isFinite(raw)) || (typeof raw === 'string' && raw.length <= 128)) output[key] = raw;
  }
  return Object.keys(output).length ? output : null;
}
/** Defense in depth for sink mistakes: no secret or internal-network detail reaches the workspace. */
export function redactPreviewLog(value: string): string {
  return value.slice(0, 4096)
    .replace(/\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|redis):\/\/[^\s"']+/gi, '[redacted-connection]')
    .replace(/\b(?:authorization|bearer)\s*[:=]?\s*(?:bearer\s+)?[^\s,;]+/gi, 'authorization=[redacted]')
    .replace(/\b(api[_-]?key|secret|password|token)\s*[:=]\s*[^\s,;]+/gi, (_match, key: string) => `${key}=[redacted]`)
    .replace(/\b(?:10|127)\.(?:\d{1,3}\.){2}\d{1,3}\b|\b192\.168\.(?:\d{1,3}\.)\d{1,3}\b|\b169\.254\.(?:\d{1,3}\.)\d{1,3}\b|\b(?:fd|fc)[0-9a-f:]+\b/gi, '[internal-address]');
}
function level(value: string): PreviewLog['level'] { return value === 'DEBUG' || value === 'WARN' || value === 'ERROR' ? value : 'INFO'; }
function control(row: ControlRow): PreviewControlRequest | null {
  if (!CONTROL_ACTIONS.includes(row.action as PreviewControlAction)) return null;
  const status = row.state === 'RUNNING' || row.state === 'COMPLETED' || row.state === 'FAILED' ? row.state : 'REQUESTED';
  return { id: row.request_id, action: row.action as PreviewControlAction, serviceId: row.service_id, state: status, requestedAt: iso(row.requested_at)!, observedAt: iso(row.observed_at), failureCode: row.failure_code };
}
export function normalizeWorkspace(session: SessionRow, services: ServiceRow[], logs: LogRow[], controls: ControlRow[]): BuildWorkspaceSnapshot {
  return { sessionId: session.session_id, sourceType: session.source_type, preserveExisting: session.source_type === 'IMPORT_REPOSITORY', sourceRevision: session.source_revision, buildState: session.state, activeRevision: session.snapshot_revision || session.active_preview_revision || session.source_revision, worktreeId: session.snapshot_worktree_id || session.active_worktree_id,
    preview: { id: session.snapshot_preview_id, state: listed(session.preview_state, PREVIEW_STATES), health: listed(session.health_state, PREVIEW_STATES), origin: safeOrigin(session.preview_origin), failureStage: session.failure_stage, failureCode: session.failure_code, idleExpiresAt: iso(session.idle_expires_at), observedAt: iso(session.observed_at) },
    services: services.map(service => ({ id: service.service_id, type: service.resource_type, state: listed(service.state, SERVICE_STATES) as ServiceState, health: listed(service.health_state, SERVICE_STATES) as ServiceState, port: Number.isInteger(service.internal_port) && service.internal_port! > 0 && service.internal_port! <= 65535 ? service.internal_port : null, route: safeRoute(service.internal_route), revision: service.revision, restartCount: Math.max(0, Math.floor(service.restart_count || 0)), metrics: safeMetrics(service.metrics_json), observedAt: iso(service.observed_at)! })),
    logs: logs.map(log => ({ serviceId: log.service_id, sequence: Math.max(0, Math.floor(log.sequence)), level: level(log.level), message: redactPreviewLog(log.message), observedAt: iso(log.observed_at)! })), controls: controls.map(control).filter((value): value is PreviewControlRequest => value !== null) };
}
