import test from 'node:test';
import assert from 'node:assert/strict';
import { designAnalytics, readKpi } from './analytics';
import { designArchitecture } from './architect';
import { validateArtifact } from './artifacts';
import { flowsFromAcceptance, inspectCookie, runBrowserQa, type BrowserEvidence } from './browser-qa';
import { directDesign } from './design-director';
import { draftProduct } from './product-analyst';
import { applyRuntimeMutation, diffRuntime, type PreviewMutationState } from './runtime-mutation';
import { reviewVisual } from './visual-qa';
import type { RuntimeArtifact } from './architect';

const capabilities = ['next', 'postgres', 'bullmq', 'kafka', 's3', 'websocket'];
const revision = 'a'.repeat(40);
const nextRevision = 'b'.repeat(40);
const emptyEvidence = (): BrowserEvidence => ({ console: [], network: [], snapshot: 'ready', screenshot: 'ready' });

test('analytics follows the product and refuses a placeholder metric', () => {
  const studio = draftProduct('A yoga studio landing page with a contact form.');
  const studioDesign = designArchitecture({ product: studio, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const attendance = designAnalytics({ product: studio, architecture: studioDesign.architecture });
  const subscription = designAnalytics({ product: draftProduct('A subscription SaaS with trials, churn, and MRR.'), architecture: studioDesign.architecture });
  const pipeline = designAnalytics({ product: draftProduct('A CRM pipeline where a team creates a lead and changes a deal stage.'), architecture: studioDesign.architecture });
  assert.deepEqual(attendance.events.map(event => event.name), ['class_page_opened', 'attendance_requested']);
  assert.equal(attendance.events.some(event => event.privacy === 'personal' && event.producer === 'apps/web/analytics.ts'), true);
  assert.equal(subscription.kpis.some(kpi => kpi.name === 'MRR' && kpi.query.includes('subscription_started')), true);
  assert.equal(pipeline.events.some(event => event.name === 'lead_created'), true);
  assert.equal(attendance.events.some(event => event.name === 'lead_created'), false);
  assert.equal(readKpi(attendance.kpis[0], null).status, 'unavailable');
  assert.equal(readKpi(attendance.kpis[0], { rows: [{ name: 'attendance_requested' }] }).value, 1);
  assert.equal(attendance.files.some(file => file.path === '.deplai/analytics/kpis.yaml'), true);
});

test('runtime mutation adds Redis and a worker without recreating the preview', () => {
  const current = runtime([service('web', 'frontend', 3000, ['api']), service('api', 'backend', 8000, ['db'])], [resource('db', 'postgres', 'PostgreSQL')]);
  const revised = runtime([...current.services, service('worker', 'worker', null, ['db', 'redis'])], [...current.resources, resource('redis', 'redis', 'Redis')]);
  const diff = diffRuntime(current, revised);
  assert.deepEqual(diff.map(change => change.kind).sort(), ['resource_added', 'service_added']);
  const state: PreviewMutationState = { sessionId: 'session-1', revision, checkpointId: 'cp-1', worktreeId: 'wt-preview', healthy: true, manifest: current, resourceData: { db: 'kept-rows' } };
  const applied = applyRuntimeMutation(state, revised, { revision: nextRevision, checkpointId: 'cp-2', worktreeId: 'wt-preview' });
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  assert.equal(applied.plan.recreateWorkspace, false);
  assert.deepEqual(applied.plan.provision, ['redis']);
  assert.deepEqual(applied.plan.restart, ['worker']);
  assert.equal(applied.state.resourceData.db, 'kept-rows');
  assert.equal(applied.state.resourceData.redis, 'empty');
  assert.equal(applied.state.sessionId, 'session-1');
  assert.equal(applied.state.revision, nextRevision);
  const failed = applyRuntimeMutation(state, revised, { revision: nextRevision, checkpointId: 'cp-2', worktreeId: 'wt-preview', failure: 'Redis provision failed' });
  assert.equal(failed.ok, false);
  assert.equal(failed.failure, 'Redis provision failed');
  assert.equal(failed.state.revision, revision);
  assert.equal(failed.state.resourceData.db, 'kept-rows');
  assert.equal(failed.state.healthy, true);
  assert.throws(() => applyRuntimeMutation(state, revised, { revision: nextRevision, checkpointId: '', worktreeId: 'wt-preview' }), /checkpoint/);
});

test('browser QA reports the seeded failing step and does not edit source', () => {
  const product = draftProduct('Ordinary CRUD SaaS for customer records and team invites.');
  const flows = flowsFromAcceptance(product);
  assert.equal(flows.find(flow => flow.acceptanceId === 'AC-ORG-INVITE-001')?.steps[3].expected, 'assert pending invite');
  assert.equal(flowsFromAcceptance(draftProduct('A yoga studio landing page with a contact form.')).some(flow => flow.steps.some(step => step.expected === 'invite email')), false);
  const report = runBrowserQa({ product, origin: 'https://preview.example.test', revision, driver: { open() {}, perform(step) {
    if (step.expected === 'assert pending invite') return { actual: 'no invite row', evidence: { console: ['invite form failed'], network: [{ url: 'https://preview.example.test/api/invites', status: 500, body: 'database unavailable secret=abc' }], snapshot: 'team page without invite', screenshot: 'shot-4' } };
    return { actual: step.expected, evidence: emptyEvidence() };
  } } });
  assert.equal(report.status, 'FAILED');
  assert.equal(report.failures[0].step, '4');
  assert.equal(report.failures[0].expected, 'assert pending invite');
  assert.equal(report.failures[0].actual, 'no invite row');
  assert.equal(report.failures[0].evidence.network[0].status, 500);
  assert.match(report.failures[0].evidence.network[0].body, /secret=\[redacted\]/);
  assert.deepEqual(report.writes, []);
  assert.equal(inspectCookie('session=secret-value'), 'session=[redacted]');
  const again = runBrowserQa({ product, origin: 'https://preview.example.test', revision, observedRevision: nextRevision, driver: { open() { throw new Error('opened'); }, perform() { return { actual: '', evidence: emptyEvidence() }; } } });
  assert.equal(again.status, 'INVALID_REVISION');
  assert.notEqual(report.contextId, again.contextId);
});

test('visual QA identifies seeded design defects and does not replace the system', () => {
  const product = draftProduct('Ordinary CRUD SaaS for customer records and team invites.');
  const architecture = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const design = directDesign({ product, architecture: architecture.architecture });
  const route = design.pages[0].route;
  const reviewed = reviewVisual({ system: design.system, pages: design.pages, shots: [
    { route, viewport: 'desktop', overflow: true, spacingPx: [6, 28], contrastRatio: 2.1, layout: 'generic dashboard', components: ['stat-card', 'stat-card', 'stat-card'] },
    { route, viewport: 'mobile', overflow: false, spacingPx: [6], contrastRatio: 7, layout: 'card-grid', components: ['record-list'] },
  ] });
  const evidence = reviewed.findings.map(finding => finding.evidence).join('\n');
  assert.match(evidence, /overflows the desktop/);
  assert.match(evidence, /28/);
  assert.match(evidence, /2\.1/);
  assert.match(evidence, /Mobile layout/);
  assert.match(evidence, /stat-card/);
  assert.equal(reviewed.proposal, null);
  assert.equal(reviewed.findings.every(finding => finding.owner === 'frontend' && finding.rule && finding.expected), true);
  const clean = reviewVisual({ system: design.system, pages: design.pages, shots: [{ route, viewport: 'desktop', overflow: false, spacingPx: [6, 12], contrastRatio: 7, layout: design.system.layout, components: ['record-list'] }] });
  assert.equal(clean.findings.length, 0);
});

function service(id: string, type: RuntimeArtifact['services'][number]['type'], port: number | null, dependencies: string[]): RuntimeArtifact['services'][number] {
  return { id, type, framework: 'Next.js', directory: `apps/${id}`, install: null, dev: null, build: null, production: null, port, public: port !== null, dependencies, health_check: port ? { type: 'http', path: '/health', port, timeout_seconds: 10 } : null, required_environment_keys: [], secret_references: [] };
}

function resource(id: string, type: RuntimeArtifact['resources'][number]['type'], technology: string): RuntimeArtifact['resources'][number] {
  return { id, type, technology, dependencies: [], secret_references: [] };
}

function runtime(services: RuntimeArtifact['services'], resources: RuntimeArtifact['resources']) {
  return validateArtifact('runtime.yaml', { schema_version: 1, services, resources, routes: [{ path: '/', target: 'web' }] });
}
