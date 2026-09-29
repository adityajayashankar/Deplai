import { loadEnvConfig } from '@next/env';
import { closeDatabase } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);

async function main() {
  const [id, taskId] = process.argv.slice(2);
  const { query } = await import('../src/lib/db');
  const rows = await query<Array<Record<string, unknown>>>('SELECT diagnostics_json FROM agent_executions WHERE id = ?', [id]);
  const raw = rows[0]?.diagnostics_json;
  const diagnostics = typeof raw === 'string' ? JSON.parse(raw) : raw as Record<string, any>;
  const trace = (diagnostics?.agentTraces ?? []).filter((t: { taskId: string }) => t.taskId === taskId).at(-1);
  if (!trace) { console.log('no trace'); await closeDatabase(); return; }
  const { verificationRuns, skillInjections, ...rest } = trace;
  console.log(JSON.stringify({ ...rest, verificationRuns: verificationRuns.map((run: Record<string, unknown>) => ({ id: run.id, command: run.command, state: run.state, summary: String(run.summary ?? '').slice(0, 1200) })) }, null, 2));
  await closeDatabase();
}
void main();
