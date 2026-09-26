import test from 'node:test';
import assert from 'node:assert/strict';
import { designArchitecture } from './architect';
import { draftProduct } from './product-analyst';
import { startRepair } from './repair-router';
import { reviewApplication } from './security-review';
import { executeTests, planTests } from './test-engineer';
import { verifyRelease } from './verifier';

const capabilities = ['next', 'postgres', 'bullmq', 'kafka', 's3', 'websocket'];
const revision = 'a'.repeat(40);
const other = 'b'.repeat(40);

test('required architecture tests fail the run when only the happy path passes', () => {
  const product = draftProduct('Ordinary CRUD SaaS for customer records and team invites.');
  const crud = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const plan = planTests({ product, architecture: crud.architecture });
  for (const layer of ['db', 'api', 'auth', 'regression']) assert.equal(plan.some(item => item.layer === layer), true);
  assert.equal(plan.some(item => item.layer === 'worker'), false);
  const happy = executeTests(plan, [{ id: 'browser-primary', status: 'passed' }]);
  assert.equal(happy.status, 'failed');
  const reports = draftProduct('Users generate a large CSV report in the background and download it later.');
  const reportPlan = planTests({ product: reports, architecture: designArchitecture({ product: reports, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture });
  for (const id of ['worker-success', 'worker-retry', 'worker-duplicate', 'worker-restart', 'worker-poison']) assert.equal(reportPlan.some(item => item.id === id), true);
  const live = draftProduct('A collaborative document where people see each other\'s cursor.');
  const livePlan = planTests({ product: live, architecture: designArchitecture({ product: live, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture });
  for (const id of ['realtime-auth', 'realtime-reconnect', 'realtime-disconnect', 'realtime-forbidden']) assert.equal(livePlan.some(item => item.id === id), true);
});

test('security review detects known vulnerable fixtures and does not edit them', () => {
  const product = draftProduct('Ordinary CRUD SaaS for customer records and team invites.');
  const architecture = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture;
  architecture.components.integrations = { ...architecture.components.integrations, selected: true, technology: 'Stripe' };
  const review = reviewApplication({ product, architecture, files: [
    { path: 'apps/web/session.ts', contents: 'localStorage.setItem("token", session)' },
    { path: 'apps/api/query.ts', contents: 'db.query(`select * from records where id = ${id}`)' },
    { path: 'apps/api/tenant.ts', contents: 'select id from records where id = $1' },
    { path: 'apps/api/webhook.ts', contents: 'export function webhook(body){ return body }' },
  ] });
  for (const id of ['SEC-SECRET-001', 'SEC-SQL-001', 'SEC-TENANT-001', 'SEC-WEBHOOK-001']) assert.equal(review.findings.some(finding => finding.id === id), true);
  assert.deepEqual(review.edits, []);
  const safe = reviewApplication({ product, architecture, files: [{ path: 'apps/api/webhook.ts', contents: 'export function webhook(headers){ if (!headers.signature) return 401 }' }, { path: 'apps/api/tenant.ts', contents: 'select id from records where id = $1 and organization_id = $2' }] });
  assert.equal(safe.findings.length, 0);
});

test('the verifier judges the frozen revision and does not accept an incomplete build', () => {
  const product = draftProduct('Users generate a large CSV report in the background and download it later.');
  const design = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const base = { request: 'Generate a large CSV report.', product, architecture: design.architecture, runtime: design.runtime, previewRevision: revision, verificationRevision: revision, tests: [{ id: 'worker-success', layer: 'worker' as const, acceptanceId: product.acceptance_criteria[0].id, status: 'passed' as const }], security: [], browserFailures: [], visualFailures: [], source: 'export function enqueue(){ return queue.add("report") }' };
  assert.equal(verifyRelease(base).verdict, 'READY');
  assert.equal(verifyRelease({ ...base, tests: [{ ...base.tests[0], status: 'failed' }] }).criteria[0].status, 'FAIL');
  assert.equal(verifyRelease({ ...base, source: 'export function handle(){ return sendEmail(user) }' }).verdict, 'NOT_READY');
  assert.equal(verifyRelease({ ...base, verificationRevision: other }).verdict, 'INVALID_REVISION');
  assert.equal(verifyRelease({ ...base, userBlocked: true }).verdict, 'BLOCKED_BY_USER');
  assert.throws(() => verifyRelease({ ...base, reasoning: 'the builder says it is done' }), /reasoning/);
});

test('repair routing reaches the owning specialist and rolls back a failed attempt', () => {
  const revisionId = revision;
  const routed = { VISUAL: 'frontend', API: 'backend', DATABASE: 'database', QUEUE: 'queue-worker', AUTH: 'auth' } as const;
  for (const [category, owner] of Object.entries(routed)) {
    const repair = startRepair({ category: category as keyof typeof routed, evidence: `${category} failed`, acceptanceIds: ['AC-ORG-INVITE-001'], checkpointId: 'cp-1', baseRevision: revisionId, allowedPaths: ['apps/web'], context: 'failing test', attempt: 1, maxAttempts: 2 });
    assert.equal(repair.route.owner, owner);
    assert.equal(repair.task?.minimalChange, true);
    assert.deepEqual(repair.retest, ['failing-check', 'regression', 'preview-restart', 'revision-consistency', 'verifier']);
  }
  const rolled = startRepair({ category: 'API', evidence: 'handler throws', acceptanceIds: ['AC-CRUD-001'], checkpointId: 'cp-1', baseRevision: revisionId, allowedPaths: ['apps/api'], context: 'status 500', attempt: 1, maxAttempts: 2, repairFailed: true });
  assert.equal(rolled.status, 'ROLLED_BACK');
  assert.equal(rolled.revision, revisionId);
  const blocked = startRepair({ category: 'DATABASE', evidence: 'migration failed', acceptanceIds: ['AC-CRUD-001'], checkpointId: 'cp-1', baseRevision: revisionId, allowedPaths: ['database'], context: 'constraint', attempt: 3, maxAttempts: 2 });
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.revision, revisionId);
  assert.throws(() => startRepair({ category: 'AUTH', evidence: 'missing session', acceptanceIds: ['AC-ORG-INVITE-001'], checkpointId: '', baseRevision: revisionId, allowedPaths: ['apps/auth'], context: '401', attempt: 1, maxAttempts: 2 }), /checkpoint/);
});
