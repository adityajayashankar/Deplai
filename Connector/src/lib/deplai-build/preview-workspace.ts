import 'server-only';
import { randomUUID } from 'node:crypto';
import { query, withTransaction, type SqlExecutor } from '@/lib/db';
import { assertIdentifier, assertScope, type BuildScope } from './contracts';
import {
  CONTROL_ACTIONS,
  PREVIEW_STATES,
  SERVICE_STATES,
  normalizeWorkspace,
  redactPreviewLog,
  type BuildWorkspaceSnapshot,
  type ControlRow,
  type LogRow,
  type PreviewControlAction,
  type PreviewControlRequest,
  type ServiceRow,
  type SessionRow,
} from './preview-workspace-contract';
export { CONTROL_ACTIONS, normalizeWorkspace, redactPreviewLog } from './preview-workspace-contract';
export type { BuildWorkspaceSnapshot, PreviewControlAction, PreviewControlRequest } from './preview-workspace-contract';

type RuntimeService = { id: string; type: string; state: string; health: string; port?: number | null; route?: string | null; revision?: string | null; restart_count?: number; metrics?: Record<string, number | string | boolean> | null };
type RuntimeLog = { service_id: string; sequence: number; level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'; message: string };
type ControlOutcome = { request_id: string; state: 'RUNNING' | 'COMPLETED' | 'FAILED'; failure_code?: string | null };
export type PreviewRuntimeObservation = { preview_id: string; source_revision: string; worktree_id: string; state: string; health: string; origin?: string | null; failure_stage?: string | null; failure_code?: string | null; idle_expires_at?: string | null; services: RuntimeService[]; logs?: RuntimeLog[]; controls?: ControlOutcome[] };
const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const failure = /^[A-Z][A-Z0-9_]{0,63}$/;
const safeOrigin = (value: string | null | undefined) => { if (!value || value.length > 2048) return null; try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null; } catch { return null; } };
const safeRoute = (value: string | null | undefined) => value && /^\/[a-zA-Z0-9/_-]{0,254}$/.test(value) ? value : null;
const runtimeState = (value: string, allowed: readonly string[]) => allowed.includes(value) ? value : 'UNKNOWN';

function safeRuntimeMetrics(value: unknown): Record<string, number | string | boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output: Record<string, number | string | boolean> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || /(?:password|secret|token|key)/i.test(key) || Object.keys(output).length >= 20) continue;
    if (typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) {
      output[key] = item;
    } else if (typeof item === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(item)) {
      output[key] = item;
    }
  }
  return Object.keys(output).length ? output : null;
}

/** Validates only runtime observations. It is not a browser or model input format. */
export function validatePreviewRuntimeObservation(value: unknown): PreviewRuntimeObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid preview observation');
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => !['preview_id', 'source_revision', 'worktree_id', 'state', 'health', 'origin', 'failure_stage', 'failure_code', 'idle_expires_at', 'services', 'logs', 'controls'].includes(key)) || typeof data.preview_id !== 'string' || typeof data.worktree_id !== 'string' || typeof data.source_revision !== 'string' || !revision.test(data.source_revision) || typeof data.state !== 'string' || typeof data.health !== 'string' || !Array.isArray(data.services) || data.services.length > 64 || (data.logs !== undefined && (!Array.isArray(data.logs) || data.logs.length > 100)) || (data.controls !== undefined && (!Array.isArray(data.controls) || data.controls.length > 50))) throw new Error('Invalid preview observation');
  assertIdentifier(data.preview_id); assertIdentifier(data.worktree_id);
  const origin = data.origin === undefined || data.origin === null ? null : typeof data.origin === 'string' ? safeOrigin(data.origin) : null;
  if (data.origin !== undefined && data.origin !== null && !origin) throw new Error('Invalid preview origin');
  const checked = (value: unknown, allowed: readonly string[]) => typeof value === 'string' ? runtimeState(value, allowed) : 'UNKNOWN';
  const services: RuntimeService[] = data.services.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid preview service');
    const service = raw as Record<string, unknown>;
    if (Object.keys(service).some(key => !['id', 'type', 'state', 'health', 'port', 'route', 'revision', 'restart_count', 'metrics'].includes(key)) || typeof service.id !== 'string' || typeof service.type !== 'string' || typeof service.state !== 'string' || typeof service.health !== 'string') throw new Error('Invalid preview service');
    assertIdentifier(service.id);
    const port = service.port;
    const route = service.route;
    const serviceRevision = service.revision;
    const restartCount = service.restart_count;
    const metrics = service.metrics;
    if (!/^[a-zA-Z][a-zA-Z0-9 _.-]{0,63}$/.test(service.type)
      || (port !== undefined && port !== null && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535))
      || (route !== undefined && route !== null && (typeof route !== 'string' || !safeRoute(route)))
      || (serviceRevision !== undefined && serviceRevision !== null && (typeof serviceRevision !== 'string' || !revision.test(serviceRevision)))
      || (restartCount !== undefined && (typeof restartCount !== 'number' || !Number.isInteger(restartCount) || restartCount < 0 || restartCount > 100000))
      || (metrics !== undefined && metrics !== null && (typeof metrics !== 'object' || Array.isArray(metrics)))) throw new Error('Invalid preview service');
    return {
      id: service.id,
      type: service.type,
      state: checked(service.state, SERVICE_STATES),
      health: checked(service.health, SERVICE_STATES),
      port: port as number | null | undefined,
      route: route as string | null | undefined,
      revision: serviceRevision as string | null | undefined,
      restart_count: restartCount as number | undefined,
      metrics: safeRuntimeMetrics(metrics),
    };
  });
  if (new Set(services.map(service => service.id)).size !== services.length) throw new Error('Duplicate preview service');
  const logs: RuntimeLog[] = (data.logs || []).map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid preview log'); const log = raw as Record<string, unknown>;
    const sequence = log.sequence;
    if (Object.keys(log).some(key => !['service_id', 'sequence', 'level', 'message'].includes(key)) || typeof log.service_id !== 'string' || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0 || !['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(log.level as string) || typeof log.message !== 'string' || log.message.length > 4096 || !services.some(service => service.id === log.service_id)) throw new Error('Invalid preview log');
    return { service_id: log.service_id, sequence, level: log.level as RuntimeLog['level'], message: redactPreviewLog(log.message) };
  });
  const controls: ControlOutcome[] = (data.controls || []).map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid control outcome'); const control = raw as Record<string, unknown>;
    if (Object.keys(control).some(key => !['request_id', 'state', 'failure_code'].includes(key)) || typeof control.request_id !== 'string' || !['RUNNING', 'COMPLETED', 'FAILED'].includes(control.state as string) || (control.failure_code !== undefined && control.failure_code !== null && (typeof control.failure_code !== 'string' || !failure.test(control.failure_code)))) throw new Error('Invalid control outcome');
    assertIdentifier(control.request_id); return { request_id: control.request_id, state: control.state as ControlOutcome['state'], failure_code: control.failure_code as string | null | undefined };
  });
  return { preview_id: data.preview_id, source_revision: data.source_revision, worktree_id: data.worktree_id, state: checked(data.state, PREVIEW_STATES), health: checked(data.health, PREVIEW_STATES), origin, failure_stage: typeof data.failure_stage === 'string' && failure.test(data.failure_stage) ? data.failure_stage : null, failure_code: typeof data.failure_code === 'string' && failure.test(data.failure_code) ? data.failure_code : null, idle_expires_at: typeof data.idle_expires_at === 'string' && !Number.isNaN(new Date(data.idle_expires_at).valueOf()) ? new Date(data.idle_expires_at).toISOString() : null, services, logs, controls };
}

async function assertRuntimeScope(exec: SqlExecutor, scope: BuildScope, observation: PreviewRuntimeObservation): Promise<void> {
  const rows = await exec<Array<{ active_worktree_id: string | null; active_preview_revision: string | null; preview_id: string | null; snapshot_preview_id: string | null; snapshot_worktree_id: string | null; snapshot_revision: string | null }>>(
    `SELECT s.active_worktree_id, s.active_preview_revision, s.preview_id,
      p.preview_id AS snapshot_preview_id, p.worktree_id AS snapshot_worktree_id, p.source_revision AS snapshot_revision
      FROM build_sessions s LEFT JOIN build_preview_snapshots p ON p.session_id = s.session_id
      WHERE s.session_id = ? AND s.owner_user_id = ? AND s.organization_id = ? AND s.project_id = ? FOR UPDATE`,
    [scope.session_id, scope.owner_user_id, scope.organization_id, scope.project_id],
  );
  const current = rows[0];
  if (!current || current.active_worktree_id !== observation.worktree_id || current.active_preview_revision !== observation.source_revision) throw new Error('Preview observation scope or revision mismatch');
  if (current.preview_id && current.preview_id !== observation.preview_id) throw new Error('Preview observation is stale');
  if (current.snapshot_preview_id && current.snapshot_preview_id !== observation.preview_id && current.snapshot_worktree_id === observation.worktree_id && current.snapshot_revision === observation.source_revision) throw new Error('Preview observation is stale');
  if (!current.preview_id) await exec(
    'UPDATE build_sessions SET preview_id = ?, updated_at = CURRENT_TIMESTAMP(3), last_activity_at = CURRENT_TIMESTAMP(3) WHERE session_id = ? AND owner_user_id = ? AND organization_id = ? AND project_id = ? AND preview_id IS NULL',
    [observation.preview_id, scope.session_id, scope.owner_user_id, scope.organization_id, scope.project_id],
  );
}

/** Service-only sink. Runtime identity/revision and all log redaction are checked before persistence. */
export async function recordPreviewRuntimeObservation(scope: BuildScope, raw: unknown): Promise<void> {
  assertScope(scope); const observation = validatePreviewRuntimeObservation(raw);
  await withTransaction(async exec => {
    await assertRuntimeScope(exec, scope, observation);
    await exec(`INSERT INTO build_preview_snapshots (session_id, preview_id, source_revision, worktree_id, state, health_state, preview_origin, failure_stage, failure_code, idle_expires_at, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE preview_id = VALUES(preview_id), source_revision = VALUES(source_revision), worktree_id = VALUES(worktree_id), state = VALUES(state), health_state = VALUES(health_state), preview_origin = VALUES(preview_origin), failure_stage = VALUES(failure_stage), failure_code = VALUES(failure_code), idle_expires_at = VALUES(idle_expires_at), observed_at = CURRENT_TIMESTAMP(3)`, [scope.session_id, observation.preview_id, observation.source_revision, observation.worktree_id, observation.state, observation.health, observation.origin, observation.failure_stage, observation.failure_code, observation.idle_expires_at]);
    await exec('DELETE FROM build_preview_services WHERE session_id = ?', [scope.session_id]);
    for (const service of observation.services) await exec('INSERT INTO build_preview_services (session_id, preview_id, service_id, resource_type, state, health_state, internal_port, internal_route, revision, restart_count, metrics_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [scope.session_id, observation.preview_id, service.id, service.type, service.state, service.health, service.port || null, service.route || null, service.revision || null, service.restart_count || 0, service.metrics ? JSON.stringify(service.metrics) : null]);
    for (const log of observation.logs || []) await exec('INSERT IGNORE INTO build_preview_logs (session_id, preview_id, service_id, sequence, level, message) VALUES (?, ?, ?, ?, ?, ?)', [scope.session_id, observation.preview_id, log.service_id, log.sequence, log.level, log.message]);
    for (const control of observation.controls || []) await exec(`UPDATE build_preview_control_requests SET state = ?, observed_at = CURRENT_TIMESTAMP(3), failure_code = ? WHERE request_id = ? AND session_id = ? AND preview_id = ? AND state IN ('REQUESTED', 'RUNNING')`, [control.state, control.failure_code || null, control.request_id, scope.session_id, observation.preview_id]);
  });
}

export async function listBuildWorkspaces(userId: string): Promise<Array<Pick<BuildWorkspaceSnapshot, 'sessionId' | 'sourceType' | 'preserveExisting' | 'sourceRevision' | 'buildState' | 'activeRevision' | 'worktreeId' | 'preview'>>> {
  assertIdentifier(userId);
  try {
    const rows = await query<SessionRow[]>(`SELECT s.session_id, s.source_type, s.source_revision, s.state, s.active_worktree_id, s.active_preview_revision, s.preview_id,
      p.preview_id AS snapshot_preview_id, p.source_revision AS snapshot_revision, p.worktree_id AS snapshot_worktree_id, p.state AS preview_state,
      p.health_state, p.preview_origin, p.failure_stage, p.failure_code, p.idle_expires_at, p.observed_at
      FROM build_sessions s LEFT JOIN build_preview_snapshots p ON p.session_id = s.session_id WHERE s.owner_user_id = ? ORDER BY s.updated_at DESC LIMIT 100`, [userId]);
    return rows.map(row => {
      const value = normalizeWorkspace(row, [], [], []);
      return { sessionId: value.sessionId, sourceType: value.sourceType, preserveExisting: value.preserveExisting, sourceRevision: value.sourceRevision, buildState: value.buildState, activeRevision: value.activeRevision, worktreeId: value.worktreeId, preview: value.preview };
    });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR') return [];
    throw error;
  }
}

export async function getBuildWorkspace(userId: string, sessionId: string): Promise<BuildWorkspaceSnapshot | null> {
  assertIdentifier(userId); assertIdentifier(sessionId);
  const rows = await query<SessionRow[]>(`SELECT s.session_id, s.source_type, s.source_revision, s.state, s.active_worktree_id, s.active_preview_revision, s.preview_id,
    p.preview_id AS snapshot_preview_id, p.source_revision AS snapshot_revision, p.worktree_id AS snapshot_worktree_id, p.state AS preview_state,
    p.health_state, p.preview_origin, p.failure_stage, p.failure_code, p.idle_expires_at, p.observed_at
    FROM build_sessions s LEFT JOIN build_preview_snapshots p ON p.session_id = s.session_id WHERE s.session_id = ? AND s.owner_user_id = ? LIMIT 1`, [sessionId, userId]);
  const session = rows[0]; if (!session) return null;
  // Every detail is tied to the latest trusted snapshot. Previous preview logs and
  // control requests must never be presented as evidence for a new revision.
  if (!session.snapshot_preview_id) return normalizeWorkspace(session, [], [], []);
  const previewId = session.snapshot_preview_id;
  const [services, logs, controls] = await Promise.all([
    query<ServiceRow[]>('SELECT service_id, resource_type, state, health_state, internal_port, internal_route, revision, restart_count, metrics_json, observed_at FROM build_preview_services WHERE session_id = ? AND preview_id = ? ORDER BY service_id', [sessionId, previewId]),
    query<LogRow[]>('SELECT service_id, sequence, level, message, observed_at FROM build_preview_logs WHERE session_id = ? AND preview_id = ? ORDER BY observed_at DESC, sequence DESC LIMIT 500', [sessionId, previewId]),
    query<ControlRow[]>('SELECT request_id, action, service_id, state, requested_at, observed_at, failure_code FROM build_preview_control_requests WHERE session_id = ? AND preview_id = ? ORDER BY requested_at DESC LIMIT 30', [sessionId, previewId]),
  ]);
  return normalizeWorkspace(session, services, logs.reverse(), controls);
}

export async function requestPreviewControl(userId: string, sessionId: string, action: PreviewControlAction, serviceId?: string, confirmReset = false): Promise<PreviewControlRequest> {
  assertIdentifier(userId); assertIdentifier(sessionId);
  if (!CONTROL_ACTIONS.includes(action)) throw new Error('Invalid preview control');
  if (action === 'reset_data' && !confirmReset) throw new Error('Preview data reset requires confirmation');
  if ((action === 'restart_service') !== Boolean(serviceId)) throw new Error('Service selection is required only for a service restart');
  if (serviceId) assertIdentifier(serviceId);
  const workspace = await getBuildWorkspace(userId, sessionId);
  if (!workspace || !workspace.preview.id) throw new Error('No active preview is available');
  if (serviceId && !workspace.services.some(service => service.id === serviceId)) throw new Error('Unknown preview service');
  const requestId = randomUUID();
  await query('INSERT INTO build_preview_control_requests (request_id, session_id, preview_id, requester_user_id, action, service_id) VALUES (?, ?, ?, ?, ?, ?)', [requestId, sessionId, workspace.preview.id, userId, action, serviceId || null]);
  return { id: requestId, action, serviceId: serviceId || null, state: 'REQUESTED', requestedAt: new Date().toISOString(), observedAt: null, failureCode: null };
}
