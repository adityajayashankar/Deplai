import { loadEnvConfig } from '@next/env';
import { closeDatabase } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);

async function main() {
  const executionId = process.argv[2];
  const { query } = await import('../src/lib/db');
  const rows = await query<Array<{ status: string; progress: unknown; head_revision_id: string | null; updated_at: Date }>>(
    'SELECT status, progress_json AS progress, head_revision_id, updated_at FROM agent_executions WHERE id = ?',
    [executionId],
  );
  const row = rows[0];
  if (!row) { console.log('not found'); await closeDatabase(); return; }
  const raw = typeof row.progress === 'string' ? JSON.parse(row.progress) : row.progress;
  const progress = raw as { checkpoint?: string; tasks?: Array<{ id: string; status: string; phase?: string }>; history?: Array<{ label: string }> } | null;
  const revisions = await query<Array<{ kind: string; task_id: string | null; revision_id: string }>>(
    'SELECT kind, task_id, revision_id FROM agent_execution_revisions WHERE execution_id = ? ORDER BY sequence_no',
    [executionId],
  );
  console.log(JSON.stringify({
    status: row.status,
    updatedAt: row.updated_at,
    head: row.head_revision_id?.slice(0, 12) ?? null,
    checkpoint: progress?.checkpoint,
    tasks: progress?.tasks?.map(task => `${task.id}:${task.status}${task.phase ? `/${task.phase}` : ''}`),
    last: progress?.history?.slice(-5).map(item => item.label),
    revisions: revisions.map(item => `${item.kind}${item.task_id ? `:${item.task_id}` : ''}@${item.revision_id.slice(0, 8)}`),
  }, null, 1));
  await closeDatabase();
}

void main();
