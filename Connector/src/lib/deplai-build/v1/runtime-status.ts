import type { toRuntimeView, RuntimeLogStream } from '../runtime-view';
import type { V1Preview, V1PreviewPhase } from './preview';
import type { GateResult } from './ready-gate';

type RuntimeStatusInput = Parameters<typeof toRuntimeView>[0];
type ServiceHealth = RuntimeStatusInput['health'][keyof RuntimeStatusInput['health']];

/**
 * Maps a nextjs-v1 preview onto the Agent runtime view. There is one Next.js service, so
 * "backend" is the app server process and "frontend" is its health check. Browser and
 * screenshot rows come only from the stored Ready gate evidence, never from assumptions.
 */
export function v1RuntimeStatus(preview: V1Preview, gate: GateResult | null): { status: RuntimeStatusInput; logs: Partial<Record<RuntimeLogStream, string>> } {
  const phase = (name: V1PreviewPhase) => preview.phases.find(item => item.phase === name);
  const health = (name: V1PreviewPhase): ServiceHealth => {
    const result = phase(name);
    if (preview.status === 'stopped') return { status: 'stopped', checkedAt: null };
    if (result) return { status: result.ok ? 'healthy' : 'failed', checkedAt: null };
    if (preview.failure) return { status: 'not-started', checkedAt: null };
    return { status: preview.status === 'starting' ? 'pending' : 'not-started', checkedAt: null };
  };
  const ok = (id: string) => gate?.checks.find(item => item.id === id)?.ok ?? false;
  const journeys = gate?.checks.filter(item => item.id.startsWith('journey:')) ?? [];
  let at = Date.parse(preview.startedAt);
  const stages = preview.phases.map(item => {
    at += item.durationMs;
    return { stage: `${item.phase} ${item.ok ? 'passed' : 'failed'}`, at: new Date(at).toISOString() };
  });
  const tail = (...names: V1PreviewPhase[]) => names.map(name => phase(name)?.logTail ?? '').filter(Boolean).join('\n');
  return {
    status: {
      executionId: preview.executionId,
      revisionId: preview.revisionId,
      specVersion: 1,
      status: preview.status === 'healthy' ? 'healthy' : preview.status === 'failed' ? 'failed' : preview.status === 'stopped' ? 'stopped' : 'starting',
      startedAt: preview.startedAt,
      health: { database: health('database'), backend: health('start'), frontend: health('health') },
      migrationPassed: phase('db-init')?.ok ?? false,
      browserPassed: journeys.length > 0 && journeys.every(item => item.ok),
      desktopScreenshot: ok('desktop-render'),
      mobileScreenshot: ok('mobile-render'),
      failure: preview.failure ? { code: preview.failure.code, phase: preview.failure.phase, service: preview.failure.phase === 'database' ? 'postgres' : 'web', message: preview.failure.message } : null,
      stages,
    },
    logs: { postgres: tail('database'), api: tail('db-init', 'seed'), web: tail('typecheck', 'build', 'start', 'health'), router: tail('router') },
  };
}
