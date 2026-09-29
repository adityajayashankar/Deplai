import test from 'node:test';
import assert from 'node:assert/strict';
import { validateArtifact } from './artifacts';
import { runAsyncBenchmark } from './async-benchmark';
import { planExport } from './git-export';
import { runImportBenchmark } from './import-benchmark';
import { packageApplication } from './packaging';
import { designArchitecture } from './architect';
import { draftProduct } from './product-analyst';

const revision = 'a'.repeat(40);
const upstream = 'b'.repeat(40);

test('the reporting benchmark follows the architect and covers queue failures', () => {
  const result = runAsyncBenchmark();
  assert.equal(result.justified, true);
  assert.equal(result.technologies.queue, 'BullMQ');
  assert.equal(result.technologies.storage?.includes('S3'), true);
  assert.deepEqual(result.workflow?.slice(0, 4), ['authenticate', 'upload', 'store', 'create job']);
  const byName = new Map(result.cases.map(item => [item.name, item.status]));
  assert.equal(byName.get('invalid CSV'), 'rejected');
  assert.equal(byName.get('worker restart'), 'completed');
  assert.equal(byName.get('failed job'), 'retry');
  assert.equal(byName.get('duplicate submission'), 'idempotent');
  assert.equal(byName.get('missing file'), 'missing-file');
  assert.equal(byName.get('queue recovered'), 'completed');
  assert.equal(byName.get('preview reset'), 'reset');
  const duplicateSubmission = result.cases.find(item => item.name === 'duplicate submission');
  assert.equal(duplicateSubmission && 'jobs' in duplicateSubmission ? duplicateSubmission.jobs : undefined, 1);
});

test('the imported repository benchmark preserves the framework and the revision', () => {
  const files = [{ path: 'package.json', bytes: Buffer.from('{"dependencies":{"next":"1","pg":"1","ioredis":"1","bullmq":"1"},"scripts":{"dev":"next dev","test":"node --test"}}'), executable: false }, { path: 'Dockerfile', bytes: Buffer.from('FROM node:22\n'), executable: false }, { path: 'tests/app.test.js', bytes: Buffer.from('test("home", () => {})\n'), executable: false }];
  const repository = validateArtifact('repository.yaml', { schema_version: 1, source_revision: revision, policy: 'PRESERVE_EXISTING', frameworks: [{ id: 'framework-next', description: 'Next.js' }], modules: [{ id: 'module-web', description: 'apps/web' }], services: [{ id: 'service-web', description: 'web' }, { id: 'service-worker', description: 'worker' }], apis: [{ id: 'api-records', description: 'records' }], databases: [{ id: 'db-postgres', description: 'PostgreSQL' }], auth: [{ id: 'auth-session', description: 'session' }], workers: [{ id: 'worker-jobs', description: 'worker' }], queues: [{ id: 'queue-redis', description: 'Redis' }], jobs: [], storage: [], integrations: [], relationships: [], evidence: [{ path: 'package.json', description: 'Next.js Postgres Redis worker', confidence: 0.9 }] });
  const result = runImportBenchmark({ files, repository, request: 'Add organization RBAC so an admin can invite a teammate.', baseRevision: revision, previewRevision: revision, upstreamRevision: revision });
  assert.equal(result.profile.detections.frameworks.some(item => item.value === 'Next.js'), true);
  assert.equal(result.profile.detections.docker_configuration.some(item => item.value === 'Dockerfile'), true);
  assert.equal(result.framework, 'Next.js');
  assert.equal(result.before, 'passed');
  assert.equal(result.feature, 'passed');
  assert.equal(result.after, 'passed');
  assert.equal(result.preserved, true);
  assert.equal(result.plan.dependenciesAdded.length, 0);
  assert.equal(result.verdict.verdict, 'READY');
  const diverged = runImportBenchmark({ files, repository, request: 'Add organization RBAC so an admin can invite a teammate.', baseRevision: revision, previewRevision: revision, upstreamRevision: upstream });
  assert.equal(diverged.diverged, true);
  assert.equal(diverged.verdict.verdict, 'INVALID_REVISION');
});

test('packaging reproduces the runtime without becoming the preview loop', () => {
  const product = draftProduct('Users generate a large CSV report in the background and download it later.');
  const designed = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres', 'bullmq', 's3'] });
  const packaged = packageApplication({ architecture: designed.architecture, runtime: designed.runtime });
  assert.equal(packaged.preview, 'dev-server');
  assert.equal(packaged.validation.ok, true);
  assert.equal(packaged.files.some(file => file.path === 'Dockerfile.worker'), true);
  assert.equal(packaged.files.some(file => /sk_live|PASSWORD=\S+/.test(file.contents)), false);
});

test('git export pushes a verified branch and refuses secrets or a force push', () => {
  const files = [{ path: 'apps/web/page.tsx', contents: 'export const page = true\n' }, { path: '.env.example', contents: 'DATABASE_URL=\n' }, { path: '.deplai/runtime.yaml', contents: 'services: []\n' }];
  const created = planExport({ source: 'greenfield', revision, branch: 'main', remote: 'github.com/example/crm', files });
  assert.equal(created.action, 'push');
  assert.equal(created.force, false);
  const feature = planExport({ source: 'imported', revision, branch: 'deplai/roles', remote: 'github.com/example/app', files, upstreamRevision: revision, baseRevision: revision });
  assert.equal(feature.action, 'push');
  assert.equal(feature.branch, 'deplai/roles');
  const diverged = planExport({ source: 'imported', revision, branch: 'deplai/roles', remote: 'github.com/example/app', files, upstreamRevision: upstream, baseRevision: revision });
  assert.equal(diverged.action, 'review-divergence');
  assert.throws(() => planExport({ source: 'imported', revision, branch: 'main', remote: 'github.com/example/app', files }), /default branch/);
  assert.throws(() => planExport({ source: 'greenfield', revision, branch: 'main', remote: 'github.com/example/crm', files, force: true }), /Force push/);
  assert.throws(() => planExport({ source: 'greenfield', revision, branch: 'main', remote: 'github.com/example/crm', files: [...files, { path: 'apps/web/secret.ts', contents: 'const key = "sk_live_secret"\n' }] }), /secret/);
});
