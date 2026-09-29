import test from 'node:test';
import assert from 'node:assert/strict';
import { validateArtifact } from './artifacts';
import { planRepositoryChange } from './change-engine';
import { reviewGreenfield, runGreenfield, steer } from './greenfield-loop';
import { createMcpClient } from './mcp-client';
import { createToolSession } from './tool-search';

const revision = 'a'.repeat(40);

test('an imported organization feature stays inside the current architecture', () => {
  const repository = validateArtifact('repository.yaml', { schema_version: 1, source_revision: revision, policy: 'PRESERVE_EXISTING', frameworks: [{ id: 'framework-vue', description: 'Vue' }], modules: [{ id: 'module-web', description: 'apps/web' }], services: [{ id: 'service-web', description: 'web' }], apis: [{ id: 'api-records', description: 'records' }], databases: [{ id: 'db-mongo', description: 'MongoDB' }], auth: [{ id: 'auth-session', description: 'session' }], workers: [], queues: [{ id: 'queue-rabbit', description: 'RabbitMQ' }], jobs: [], storage: [], integrations: [{ id: 'integration-stripe', description: 'Stripe' }], relationships: [], evidence: [{ path: 'package.json', description: 'Vue and MongoDB', confidence: 0.9 }] });
  const planned = planRepositoryChange({ repository, request: 'Add organization RBAC so an admin can invite a teammate.', checkpointId: 'cp-1', worktreeId: 'wt-import' });
  for (const concern of ['auth', 'api', 'backend', 'database', 'tests'] as const) assert.equal(planned.concerns.includes(concern), true);
  assert.equal(planned.concerns.includes('workers') || planned.concerns.includes('design'), false);
  assert.equal(planned.preserved.includes('framework'), true);
  assert.deepEqual(planned.dependenciesAdded, []);
  assert.equal(planned.migrations.includes('incremental'), true);
  const blocked = planRepositoryChange({ repository, request: 'Rewrite the frontend in Next.js.', checkpointId: 'cp-1', worktreeId: 'wt-import' });
  assert.equal('change' in blocked && blocked.change?.code, 'ARCHITECTURE_CHANGE_REQUIRED');
  assert.deepEqual(blocked.files, []);
});

test('MCP documentation is callable and unrelated tools stay denied', () => {
  const client = createMcpClient({ servers: ['context7', 'github'], allowedTools: ['docs.query'], secretReference: 'secret://integration/mcp', timeoutMs: 1000, maxResultBytes: 40 });
  assert.equal(client.discover().some(tool => tool.name === 'docs.query' && tool.risk === 'READ_ONLY'), true);
  const result = client.call('docs.query', 'token=sk_live_secret documentation');
  assert.match(result.result, /token=\[redacted\]/);
  assert.equal(result.result.includes('sk_live_secret'), false);
  assert.throws(() => client.call('github.write', 'change'), /DENIED_BY_POLICY/);
  assert.equal(client.schema('docs.query'), client.schema('docs.query'));
});

test('a frontend task activates documentation without loading unrelated schemas', () => {
  const session = createToolSession({ allowedTools: ['docs.query'] });
  assert.equal(session.context().some(schema => /github|supabase/.test(schema)), false);
  assert.deepEqual(session.search('current framework documentation'), ['docs.query']);
  assert.deepEqual(session.search('supabase tables'), []);
  session.activate('docs.query');
  assert.match(session.context().join('\n'), /docs\.query/);
  assert.equal(session.context().some(schema => /github|supabase/.test(schema)), false);
  assert.equal(session.metric().activeTools > 1, true);
  assert.equal(session.metric().schemaBytes > 0, true);
  assert.throws(() => session.activate('github.write'), /DENIED_BY_POLICY/);
});

test('the greenfield loop connects the build stages and keeps unrelated work', () => {
  const state = runGreenfield('A CRM for small accounting firms with organizations, team roles, clients, recurring tasks, dashboards and email reminders.');
  assert.equal(state.architecture.components.database.technology, 'PostgreSQL');
  assert.equal(state.architecture.components.auth_rbac.selected, true);
  assert.equal(state.architecture.components.cache.selected, false);
  assert.equal(state.design.pages.length >= 2, true);
  assert.equal(state.tasks.some(task => task.specialist === 'independent-verifier'), true);
  assert.equal(JSON.stringify(state.stages).includes('reasoning'), false);
  const postgres = steer(state, 'Use Postgres instead.');
  assert.deepEqual(postgres.rerun, []);
  const login = steer(state, "Don't change the login flow.");
  assert.equal(login.protectedPaths.includes('apps/auth'), true);
  const visual = steer(state, 'The UI is too generic.');
  assert.deepEqual(visual.rerun, ['design']);
  assert.equal(visual.schema, state.schema);
  const redis = steer(state, 'Remove Redis; this app is small.');
  assert.deepEqual(redis.rerun, []);
  const queue = steer(state, 'Add an async report queue.');
  assert.equal('change' in queue && queue.change?.code, 'ARCHITECTURE_CHANGE_REQUIRED');
  assert.equal(queue.tasks.length, state.tasks.length);
  const pending = reviewGreenfield(state, { previewRevision: revision, verificationRevision: revision, testsPassed: false, source: 'export function handle(){ return db.query("select id from records where organization_id = $1") }' });
  assert.equal(pending.verdict.verdict, 'NOT_READY');
  const ready = reviewGreenfield(state, { previewRevision: revision, verificationRevision: revision, testsPassed: true, source: 'export function handle(){ return db.query("select id from records where organization_id = $1") }' });
  assert.equal(ready.verdict.verdict, 'READY');
});
