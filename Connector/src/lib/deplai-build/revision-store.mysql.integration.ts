import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), true);

// Run against a migrated local database: `npx tsx --test src/lib/deplai-build/revision-store.mysql.integration.ts`.
test('MySQL revision store survives a fresh store instance and cleans up with the conversation', async () => {
  const db = await import('../db');
  const { createMysqlRevisionStore } = await import('./revision-store');
  const users = await db.query<Array<{ id: string }>>('SELECT id FROM users LIMIT 1');
  if (!users[0]) return;
  const userId = users[0].id;
  const conversationId = randomUUID();
  const executionId = randomUUID();
  const stamp = new Date().toISOString().slice(0, 23).replace('T', ' ');
  await db.query('INSERT INTO agent_conversations (id, user_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [conversationId, userId, 'revision-store integration', 'idle', stamp, stamp]);
  try {
    const writer = createMysqlRevisionStore();
    const first = await writer.captureFiles({ 'apps/api/main.py': 'a = 1\n', '.deplai/runtime-health.json': '{"ok":false}' }, { userId, conversationId, executionId, kind: 'failed' });
    const second = await writer.captureFiles({ 'apps/api/main.py': 'a = 2\n' }, { userId, conversationId, executionId, kind: 'repair' });
    assert.equal(second.parentRevisionId, first.revisionId);

    // A new store instance models a restarted control process: nothing is held in memory.
    const reader = createMysqlRevisionStore();
    const chain = await reader.chain(executionId);
    assert.deepEqual(chain.map(item => item.kind), ['failed', 'repair']);
    const heads = await reader.heads([executionId]);
    assert.equal(heads[executionId].revisionId, second.revisionId);
    assert.equal(await reader.readFile(userId, first.projectId, first.revisionId, 'apps/api/main.py'), 'a = 1\n');
    assert.equal(await reader.readArtifact(userId, executionId, 'runtime-health.json'), '{"ok":false}');
    const target = await mkdtemp(path.join(tmpdir(), 'revision-mysql-'));
    try {
      await reader.materialize(userId, second.projectId, second.revisionId, target);
      assert.equal(await readFile(path.join(target, 'apps', 'api', 'main.py'), 'utf8'), 'a = 2\n');
    } finally {
      await rm(target, { recursive: true, force: true });
    }
    await reader.deleteConversation(userId, conversationId, [executionId]);
    assert.deepEqual(await reader.chain(executionId), []);
  } finally {
    await db.query('DELETE FROM agent_conversations WHERE id = ?', [conversationId]);
    await db.default.end();
  }
});
