import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { deliverCodebase, presentBuild } from './build-run';
import { acceptInterview } from './product-interview';
import { previewDocument, readPreview, writePreview } from './preview-app';
import { closePreviewRuntime } from './preview-browser';

after(() => closePreviewRuntime());

test('a product request opens a served preview and keeps session data', async () => {
  const build = presentBuild('A CRM for small accounting firms with organizations, team roles, clients, and dashboards.', 'user-1');
  assert.equal(build.activities.some(event => event.role === 'ux-director' && event.status === 'PASSED'), true);
  assert.match(build.preview.url, /^\/api\/build\/preview\/[0-9a-f-]{36}$/);
  const id = build.preview.url.split('/').pop()!;
  assert.match(previewDocument(id, 'user-1') || '', /<h1 id="title">/);
  assert.equal(previewDocument(id, 'user-2'), null);
  writePreview(id, 'user-1', 'Northwind');
  assert.equal(readPreview(id, 'user-1')?.rows[0].name, 'Northwind');
  assert.equal(readPreview(id, 'user-1')?.kpis[0].status, 'measured');
  const studio = presentBuild('A yoga studio landing page with a contact form.', 'user-1');
  assert.equal(studio.database.length, 0);
  assert.equal(studio.architecture.some(item => item.component === 'queue'), false);
  assert.match(studio.preview.url, /^\/api\/build\/preview\//);
  const interview = acceptInterview('user-1', 'A CRM for a small team, with organizations, roles, records, and a dashboard.', JSON.stringify({
    understanding: 'A shared CRM for a small team that keeps client records inside one organization.',
    questions: [1, 2, 3, 4].map(index => ({ id: `q${index}`, prompt: index === 2 ? 'What should people keep track of?' : `Question ${index} about the product?`, recommendationId: index === 2 ? 'clients' : 'a', options: index === 2 ? [{ id: 'clients', label: 'Clients', detail: 'A client and the work attached to them.' }, { id: 'deals', label: 'Deals', detail: 'A deal moving through stages.' }] : [{ id: 'a', label: 'Recommended path', detail: 'The usual first version.' }, { id: 'b', label: 'The other path', detail: 'A narrower first version.' }] })),
  }));
  assert.equal(interview.questions.length, 4);
  const delivered = await deliverCodebase('user-1', interview.id, interview.questions.map(question => ({ questionId: question.id, choice: question.recommendationId })), { project_name: 'Team CRM', app_type: 'crm', design_archetype: 'Quiet ledger', theme: 'Paper', color_palette: {}, typography: {}, layout_and_navigation: {}, scenes: [{ id: 'records', title: 'Records' }], instructions_to_main_agent: ['Build the record list.'] });
  assert.match(delivered.preview.url, /^\/api\/build\/preview\//);
  const page = previewDocument(delivered.preview.url.split('/').pop()!, 'user-1') || '';
  assert.match(page, /No clients yet/);
  assert.equal(page.includes('Explain that there is nothing'), false);
  assert.equal(previewDocument(delivered.preview.url.split('/').pop()!, 'user-2'), null);
  assert.ok(delivered.files.some(file => file.path === '.deplai/design_guidelines.json' && file.contents.includes('Quiet ledger')));
});
