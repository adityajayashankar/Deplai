import test from 'node:test';
import assert from 'node:assert/strict';
import { toRuntimeView } from './runtime-view';

const status = {
  executionId: '00000000-0000-4000-8000-000000000001',
  revisionId: 'a'.repeat(40),
  specVersion: 2,
  status: 'failed' as const,
  startedAt: '2026-01-01T00:00:00.000Z',
  health: {
    database: { status: 'healthy' as const, checkedAt: '2026-01-01T00:00:10.000Z', url: 'http://10.0.0.4:5432' },
    backend: { status: 'failed' as const, checkedAt: null },
    frontend: { status: 'not-started' as const, checkedAt: null },
  },
  migrationPassed: true,
  browserPassed: false,
  desktopScreenshot: false,
  mobileScreenshot: false,
  failure: { code: 'PREVIEW_BACKEND_UNHEALTHY', phase: 'backend', service: 'api', message: 'connect postgres://app:hunter2@db:5432/app failed' },
  stages: [{ stage: 'Starting PostgreSQL', at: '2026-01-01T00:00:01.000Z' }],
};

test('runtime view redacts connection strings and never returns health URLs', () => {
  const view = toRuntimeView(status, { api: 'boot\npassword=hunter2 ok\nGET /health 500 from 10.1.2.3', postgres: '', web: '', router: '' });
  assert.equal(view.failure?.message.includes('hunter2'), false);
  assert.match(view.failure?.message ?? '', /\[redacted-connection\]/);
  assert.deepEqual(view.logs.api, ['boot', 'password=[redacted] ok', 'GET /health 500 from [internal-address]']);
  assert.equal(JSON.stringify(view).includes('10.0.0.4'), false);
  assert.deepEqual(view.services.map((item) => `${item.id}:${item.status}`), ['database:healthy', 'backend:failed', 'frontend:not-started']);
});

test('runtime view keeps only the latest log lines', () => {
  const lines = Array.from({ length: 450 }, (_, index) => `line ${index}`).join('\n');
  const view = toRuntimeView(status, { web: lines });
  assert.equal(view.logs.web.length, 200);
  assert.equal(view.logs.web.at(-1), 'line 449');
  assert.deepEqual(view.logs.router, []);
});
