import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{64}$/;

export function argValue(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : null;
}

export type StoredCandidate = { workspace: string; userId: string; executionId: string; revisionId: string; kind: string };

/**
 * Materializes `--execution <id> [--revision <digest>]` from the durable revision store into a
 * fresh temporary directory, so diagnostics replay the exact stored source rather than a
 * hand-kept snapshot. Returns null when `--execution` is absent. Call after loading env.
 */
export async function storedCandidate(argv: string[]): Promise<StoredCandidate | null> {
  const executionId = argValue(argv, '--execution')?.toLowerCase() ?? null;
  if (!executionId) return null;
  if (!UUID.test(executionId)) throw new Error('--execution must be an execution id.');
  const requested = argValue(argv, '--revision')?.toLowerCase() ?? null;
  if (requested && !DIGEST.test(requested)) throw new Error('--revision must be a 64-character revision digest.');
  const { query } = await import('../../src/lib/db');
  const { productionRevisionStore } = await import('../../src/lib/deplai-build/revision-store');
  const rows = await query<Array<{ user_id: string }>>('SELECT user_id FROM agent_executions WHERE id = ? LIMIT 1', [executionId]);
  const userId = rows[0]?.user_id;
  if (!userId) throw new Error('Execution not found.');
  const store = productionRevisionStore();
  const chain = await store.chain(executionId);
  const revision = requested ? chain.find(item => item.revisionId === requested) : chain.at(-1);
  if (!revision) throw new Error(requested ? 'That revision does not belong to this execution.' : 'This execution has no stored revision.');
  const workspace = await mkdtemp(path.join(tmpdir(), 'deplai-replay-'));
  await store.materialize(userId, revision.projectId, revision.revisionId, workspace);
  return { workspace, userId, executionId, revisionId: revision.revisionId, kind: revision.kind };
}

export async function closeDatabase() {
  const pool = (globalThis as { __deplaiMysqlPool?: { end(): Promise<void> } }).__deplaiMysqlPool;
  await pool?.end().catch(() => undefined);
}
