import { loadEnvConfig } from '@next/env';
import { closeDatabase } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);

async function main() {
  const [id, taskId] = process.argv.slice(2);
  const { query } = await import('../src/lib/db');
  const rows = await query<Array<Record<string, unknown>>>('SELECT diagnostics_json FROM agent_executions WHERE id = ?', [id]);
  const raw = rows[0]?.diagnostics_json;
  const diagnostics = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
  const traces = Array.isArray((diagnostics as { agentTraces?: unknown } | null)?.agentTraces)
    ? (diagnostics as { agentTraces: unknown[] }).agentTraces
    : [];
  const trace = traces
    .filter((item): item is Record<string, unknown> => {
      if (!item || typeof item !== 'object') return false;
      return (item as Record<string, unknown>).taskId === taskId;
    })
    .at(-1);
  if (!trace) { console.log('no trace'); await closeDatabase(); return; }
  const { verificationRuns = [], ...rest } = trace;
  const summarizedRuns = Array.isArray(verificationRuns)
    ? verificationRuns.filter((run): run is Record<string, unknown> => Boolean(run) && typeof run === 'object')
      .map((run) => ({ id: run.id, command: run.command, state: run.state, summary: String(run.summary ?? '').slice(0, 1200) }))
    : [];
  console.log(JSON.stringify({ ...rest, verificationRuns: summarizedRuns }, null, 2));
  await closeDatabase();
}
void main();
