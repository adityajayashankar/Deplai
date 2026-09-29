import path from 'node:path';
import { loadEnvConfig } from '@next/env';
import { argValue, closeDatabase } from './lib/stored-candidate';

loadEnvConfig(path.resolve(__dirname, '..'));

/**
 * Stores a revision for executions that finished before durable revisions existed but still
 * have a retained `.build-codebases` copy. Idempotent: executions that already have a head
 * revision are skipped, and an unchanged digest never appends a second chain row.
 *
 *   npx tsx scripts/backfill-execution-revisions.ts [--dry-run] [--execution <id>] [--limit <n>]
 */
type Row = { id: string; user_id: string; conversation_id: string; codebase_id: string | null; status: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const only = argValue(process.argv, '--execution')?.toLowerCase() ?? null;
  if (only && !UUID.test(only)) throw new Error('--execution must be an execution id.');
  const limit = Math.min(10_000, Math.max(1, Number(argValue(process.argv, '--limit') ?? 500) || 500));
  const { query } = await import('../src/lib/db');
  const { productionRevisionStore } = await import('../src/lib/deplai-build/revision-store');
  const { readUserCodebase } = await import('../src/lib/deplai-build/user-codebase');
  const rows = await query<Row[]>(
    `SELECT id, user_id, conversation_id, codebase_id, status FROM agent_executions
      WHERE head_revision_id IS NULL AND codebase_id IS NOT NULL ${only ? 'AND id = ?' : ''}
      ORDER BY created_at ASC LIMIT ${limit}`,
    only ? [only] : [],
  );
  const store = productionRevisionStore();
  const summary = { scanned: rows.length, stored: 0, missing: 0, failed: 0, dryRun };
  for (const row of rows) {
    let files: Array<{ path: string; contents: string }> = [];
    try {
      files = row.codebase_id ? readUserCodebase(row.user_id, row.codebase_id) : [];
    } catch {
      files = [];
    }
    const source = Object.fromEntries(files.filter(file => file.path !== '.deplai/preview.html').map(file => [file.path, file.contents]));
    if (!Object.keys(source).length) {
      summary.missing += 1;
      continue;
    }
    if (dryRun) {
      process.stdout.write(`${JSON.stringify({ executionId: row.id, files: Object.keys(source).length, kind: row.status === 'ready' ? 'ready' : 'failed' })}\n`);
      continue;
    }
    try {
      const captured = await store.captureFiles(source, {
        userId: row.user_id,
        conversationId: row.conversation_id,
        executionId: row.id,
        kind: row.status === 'ready' ? 'ready' : 'failed',
        title: 'Backfilled from the retained workspace copy',
      });
      summary.stored += 1;
      process.stdout.write(`${JSON.stringify({ executionId: row.id, revisionId: captured.revisionId, files: captured.fileCount })}\n`);
    } catch {
      summary.failed += 1;
      process.stdout.write(`${JSON.stringify({ executionId: row.id, error: 'capture failed' })}\n`);
    }
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (summary.failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  // Driver messages can contain connection details; print only our own validation messages.
  const message = error instanceof Error && error.message.startsWith('--') ? error.message : 'Backfill failed. Check database connectivity and that the revision-store migration is applied.';
  console.error(message);
  process.exitCode = 1;
}).finally(() => closeDatabase());
