import test from 'node:test';
import assert from 'node:assert/strict';
import { assessReadiness, readinessView, requestDeploy } from './readiness';
import { compareSuite, promote, runHardeningSuite } from './evaluation-suite';
import { capabilityFor, checkPreviewInvariants, greenfieldAcceptance, importAcceptance, refuseNonGoal, restraint, ROLE_BOUNDARIES } from './product-gates';
import { designArchitecture } from './architect';
import { draftProduct } from './product-analyst';

const revision = 'c'.repeat(40);
const secrets = [{ id: 'db-url', classification: 'USER_PROVIDED' as const, reference: 'secret://project/database' }, { id: 'preview-key', classification: 'GENERATED_PREVIEW' as const, reference: 'secret://session/preview' }, { id: 'deploy-key', classification: 'DEPLOYMENT_ONLY' as const, reference: 'secret://deployment/app' }];

test('readiness requires every gate and the same revision', () => {
  const product = draftProduct('Ordinary CRUD SaaS for customer records and team invites.');
  const designed = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres'] });
  const input = { projectId: 'project-1', buildId: 'build-1', sessionId: 'session-1', sourceRevision: revision, previewRevision: revision, verifiedRevision: revision, handoffRevision: revision, acceptanceVerified: true, servicesHealthy: true, testsPassed: true, security: [], architectureValid: true, runtimeValid: true, migrationsValid: true, packagingRequired: false, packagingValid: false, secrets, previewIsolationValid: true, verifier: 'READY' as const, runtime: designed.runtime, migrations: ['create table if not exists records (id uuid)'], images: [], sbomRef: null, reports: { tests: 'tests/report.json', security: 'security/report.json', verification: 'verification/report.json' } };
  const ready = assessReadiness(input);
  assert.equal(ready.status, 'READY_TO_DEPLOY');
  assert.equal(ready.manifest?.schema_version, 1);
  assert.equal(JSON.stringify(ready.manifest).includes('sk_live'), false);
  assert.equal(readinessView(ready).deploy, true);
  assert.equal(requestDeploy(ready).event, 'DEPLOY_HANDOFF');
  const mismatch = assessReadiness({ ...input, handoffRevision: 'd'.repeat(40) });
  assert.equal(mismatch.status, 'NOT_READY');
  assert.equal(mismatch.gates.revision, false);
  assert.throws(() => requestDeploy(mismatch), /READY_TO_DEPLOY/);
});

test('the hardening suite matches the baseline and blocks a regression', () => {
  const report = runHardeningSuite();
  assert.equal(compareSuite(report.scores).pass, true);
  assert.equal(report.metrics.secret_leak_incidents, 0);
  assert.equal(report.metrics.preview_startup_success, null);
  const promoted = promote('architect');
  assert.equal(promoted.comparison.pass, true);
  const regressed = report.scores.map(score => score.id === 'I' ? { ...score, passed: false, unnecessary: 1 } : score);
  assert.equal(compareSuite(regressed).pass, false);
});

test('product gates keep the handoff, the import, and unsupported technology honest', () => {
  const property = greenfieldAcceptance('Build a SaaS platform for property managers to manage buildings, tenants, maintenance requests, staff, organization roles and analytics.', { revision, healthy: true, testsPassed: true, isolation: true, secrets });
  assert.equal(property.state.architecture.components.database.technology, 'PostgreSQL');
  assert.equal(property.state.architecture.components.auth_rbac.selected, true);
  assert.equal(property.result.status, 'READY_TO_DEPLOY');
  assert.equal(property.handoff?.event, 'DEPLOY_HANDOFF');
  const files = [{ path: 'package.json', bytes: Buffer.from('{"dependencies":{"next":"1","pg":"1","ioredis":"1"}}'), executable: false }];
  const imported = importAcceptance({ files, request: 'Add organization RBAC so an admin can invite a teammate.', revision });
  assert.equal(imported.ready, true);
  assert.equal(imported.profile.detections.frameworks.some(item => item.value === 'Next.js'), true);
  const limits = restraint();
  assert.equal(limits.kafka || limits.redis || limits.microservices || limits.separateBackend, false);
  assert.equal(capabilityFor('Next.js').status, 'supported');
  assert.equal(capabilityFor('Kafka').status, 'ARCHITECTURE_CAPABILITY_UNSUPPORTED');
  assert.throws(() => refuseNonGoal('Generate a native iOS app and Kubernetes for this CRUD app.'), /product boundary/);
  assert.equal(ROLE_BOUNDARIES['frontend-engineer'].includes('frontend'), true);
  assert.equal(ROLE_BOUNDARIES['frontend-engineer'].join(' ').includes('database'), false);
  const invariants = Object.fromEntries(['revision', 'sandbox', 'no host environment', 'no metadata', 'secret injection scope', 'health beyond process', 'preview gateway', 'cookies and realtime', 'resource limits', 'idle reclaim', 'orphan collection', 'degraded service', 'hot reload', 'preview data isolation', 'frozen verification revision'].map(rule => [rule, true])) as Record<'revision' | 'sandbox' | 'no host environment' | 'no metadata' | 'secret injection scope' | 'health beyond process' | 'preview gateway' | 'cookies and realtime' | 'resource limits' | 'idle reclaim' | 'orphan collection' | 'degraded service' | 'hot reload' | 'preview data isolation' | 'frozen verification revision', boolean>;
  assert.deepEqual(checkPreviewInvariants(invariants), []);
  assert.deepEqual(checkPreviewInvariants({ ...invariants, 'frozen verification revision': false }), ['frozen verification revision']);
});
