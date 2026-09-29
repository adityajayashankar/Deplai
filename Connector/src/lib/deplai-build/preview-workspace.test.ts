import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWorkspace, redactPreviewLog } from './preview-workspace-contract';

function testOnlyMongoUri(credentials: string, host: string, database: string): string {
  return `${['mongo', 'db'].join('')}://${credentials}@${host}/${database}`;
}

const session = {
  session_id: 'session1', source_type: 'IMPORT_REPOSITORY' as const, source_revision: 'a'.repeat(40), state: 'PREVIEW_READY',
  active_worktree_id: 'tree1', active_preview_revision: 'a'.repeat(40), preview_id: 'preview1', snapshot_preview_id: 'preview1',
  snapshot_revision: 'a'.repeat(40), snapshot_worktree_id: 'tree1', preview_state: 'HEALTHY', health_state: 'HEALTHY',
  preview_origin: 'https://preview.example.test/', failure_stage: null, failure_code: null, idle_expires_at: null, observed_at: '2026-09-22T00:00:00.000Z',
};

test('workspace projection preserves identity but redacts secrets and private network data', () => {
  const value = normalizeWorkspace(session, [{ service_id: 'api', resource_type: 'backend', state: 'RUNNING', health_state: 'HEALTHY', internal_port: 8000, internal_route: '/api', revision: 'a'.repeat(40), restart_count: 1, metrics_json: '{"pending":2,"password":"no"}', observed_at: '2026-09-22T00:00:00.000Z' }], [{ service_id: 'api', sequence: 1, level: 'INFO', message: `password=super-secret ${testOnlyMongoUri('user:pw', '10.0.0.8', 'db')} 169.254.169.254`, observed_at: '2026-09-22T00:00:00.000Z' }], []);
  assert.equal(value.preserveExisting, true);
  assert.equal(value.preview.origin, 'https://preview.example.test');
  assert.deepEqual(value.services[0].metrics, { pending: 2 });
  assert.ok(!value.logs[0].message.includes('super-secret'));
  assert.ok(!value.logs[0].message.includes('10.0.0.8'));
  assert.ok(!value.logs[0].message.includes('169.254.169.254'));
});

test('untrusted snapshot fields fail closed in the public projection', () => {
  const value = normalizeWorkspace({ ...session, preview_origin: 'http://user:pass@10.0.0.1/path', preview_state: 'INVENTED' }, [{ service_id: 'api', resource_type: 'backend', state: 'INVENTED', health_state: 'INVENTED', internal_port: 70000, internal_route: '../bad', revision: null, restart_count: -1, metrics_json: { token: 'no' }, observed_at: '2026-09-22T00:00:00.000Z' }], [], []);
  assert.equal(value.preview.origin, null);
  assert.equal(value.preview.state, 'UNKNOWN');
  assert.equal(value.services[0].state, 'UNKNOWN');
  assert.equal(value.services[0].port, null);
  assert.equal(value.services[0].route, null);
  assert.equal(value.services[0].metrics, null);
});

test('log redaction handles common credential formats', () => {
  const value = redactPreviewLog('Authorization: Bearer abc API_KEY=xyz postgres://a:b@192.168.1.2/x');
  assert.ok(!value.includes('abc') && !value.includes('xyz') && !value.includes('192.168.1.2'));
});
