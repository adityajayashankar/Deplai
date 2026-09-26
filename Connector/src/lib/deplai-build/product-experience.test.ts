import test from 'node:test';
import assert from 'node:assert/strict';
import { designArchitecture } from './architect';
import { directDesign, designSignature } from './design-director';
import { implementFrontend } from './frontend-engineer';
import { draftProduct } from './product-analyst';
import { buildTaskGraph } from './task-graph';
import { applyBuildControl, architectureDiagram, graphStates, greenfieldStages, presentActivity } from './workspace-presentation';

const capabilities = ['next', 'postgres', 'bullmq', 's3', 'websocket'];

test('workspace activity hides reasoning and the graph stays blocked behind dependencies', () => {
  assert.throws(() => presentActivity([{ role: 'frontend-engineer', title: 'Build the interface', status: 'RUNNING', reasoning: 'secret plan' }]), /reasoning/);
  const activity = presentActivity([{ role: 'frontend-engineer', title: 'Build the interface', status: 'FAILED', tool: 'edit', files: ['apps/web/page.tsx'], tests: ['node --test'], error: 'Missing label', verified: false }]);
  assert.equal(activity[0].error, 'Missing label');
  assert.equal('reasoning' in activity[0], false);
  const product = draftProduct('A simple yoga service website with a contact form.');
  const tasks = buildTaskGraph(product, designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture).tasks;
  assert.equal(graphStates(tasks).find(task => task.id === 'task-frontend')?.status, 'BLOCKED');
  assert.equal(graphStates(tasks, { 'task-frontend': 'FAILED' }).find(task => task.id === 'task-frontend')?.status, 'FAILED');
  assert.equal(applyBuildControl('FAILED', 'retry_task'), 'READY');
  assert.equal(applyBuildControl('RUNNING', 'cancel_task'), 'CANCELLED');
  const design = designArchitecture({ product: draftProduct('Users generate a large CSV report in the background and download it later.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const diagram = architectureDiagram(design.architecture);
  assert.match(diagram.line, /BullMQ/);
  assert.match(diagram.reasons.find(reason => reason.component === 'queue')?.reason ?? '', /CSV|request|queue|finish/i);
  assert.equal(greenfieldStages('VERIFYING').find(stage => stage.id === 'verify')?.reached, true);
});

test('design systems differ by product and an imported system is preserved', () => {
  const financial = directDesign({ product: draftProduct('A financial ledger for invoices and balances.'), architecture: designArchitecture({ product: draftProduct('A financial ledger for invoices and balances.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture });
  const developer = directDesign({ product: draftProduct('A developer API product with documentation and keys.'), architecture: designArchitecture({ product: draftProduct('A developer API product with documentation and keys.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture });
  const crm = directDesign({ product: draftProduct('A CRM where a team creates and edits customer records.'), architecture: designArchitecture({ product: draftProduct('A CRM where a team creates and edits customer records.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture });
  const yogaArchitecture = designArchitecture({ product: draftProduct('A simple yoga service website with classes and a contact form.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture;
  const yoga = directDesign({ product: draftProduct('A simple yoga service website with classes and a contact form.'), architecture: yogaArchitecture });
  const signatures = [financial, developer, crm, yoga].map(design => designSignature(design.system));
  assert.equal(new Set(signatures).size, 4);
  assert.equal(financial.system.layout, 'ledger-table');
  assert.equal(yoga.system.layout, 'single-column-notice');
  assert.equal(financial.pages.every(page => page.route && page.primary_action && page.mobile && page.empty && page.loading && page.error), true);
  const preserved = directDesign({ product: draftProduct('Add a class note.'), architecture: yogaArchitecture, existing: yoga.system });
  assert.equal(preserved.profile, 'preserved');
  assert.equal(preserved.system.typography, yoga.system.typography);
});

test('frontend implementation stays in its paths and does not finish on a mock or a build alone', () => {
  const product = draftProduct('A simple yoga service website with classes and a contact form.');
  const design = directDesign({ product, architecture: designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }).architecture });
  const revision = 'a'.repeat(40);
  const refused = implementFrontend({ writePaths: ['database/migrations'], product, pages: design.pages, system: design.system, apiRoutes: [{ path: '/classes', available: true }], revision, worktreeRevision: revision });
  assert.equal(refused.complete, false);
  assert.equal(refused.files.length, 0);
  const mocked = implementFrontend({ writePaths: ['apps/web'], product, pages: design.pages, system: design.system, apiRoutes: [{ path: '/classes', available: false }], revision, worktreeRevision: revision, buildPassed: true });
  assert.equal(mocked.complete, false);
  assert.match(mocked.reasons.join(' '), /mock/);
  const done = implementFrontend({ writePaths: ['apps/web'], product, pages: design.pages, system: design.system, apiRoutes: [{ path: '/classes', available: true }], revision, worktreeRevision: revision, consoleErrors: [] });
  assert.equal(done.complete, true);
  assert.match(done.files[0].contents, /fetch\("\/classes"\)/);
  assert.doesNotMatch(done.files[0].contents, /temporaryMock/);
  const mismatch = implementFrontend({ writePaths: ['apps/web'], product, pages: design.pages, system: design.system, apiRoutes: [{ path: '/classes', available: true }], revision, worktreeRevision: 'b'.repeat(40) });
  assert.match(mismatch.reasons.join(' '), /revision/);
});
