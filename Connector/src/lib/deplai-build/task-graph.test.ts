import test from 'node:test';
import assert from 'node:assert/strict';
import { designArchitecture } from './architect';
import { draftProduct } from './product-analyst';
import { assertTaskGraph, buildTaskGraph, readyTasks, type BuildTask } from './task-graph';

const capabilities = ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse'];
const design = (request: string) => designArchitecture({ product: draftProduct(request), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });

test('brochure, CRUD, async, and AI graphs keep only the needed specialists', () => {
  const brochure = buildTaskGraph(draftProduct('A simple yoga service website with a contact form.'), design('A simple yoga service website with a contact form.').architecture);
  assert.deepEqual(brochure.roles.sort(), ['browser-qa', 'frontend-engineer', 'product-analyst', 'ux-director', 'visual-qa']);
  assert.equal(brochure.tasks.some(task => task.specialist === 'database-architect' || task.specialist === 'ai-systems-engineer'), false);
  const browser = brochure.tasks.find(task => task.id === 'task-browser')!;
  const visual = brochure.tasks.find(task => task.id === 'task-visual')!;
  assert.equal(browser.parallel && visual.parallel, true);
  assert.equal(browser.checkpoint_required, true);
  assert.ok(browser.title && browser.objective && browser.verification_commands.length && browser.rollback_boundary);

  const crud = buildTaskGraph(draftProduct('Ordinary CRUD SaaS for customer records and team invites.'), design('Ordinary CRUD SaaS for customer records and team invites.').architecture);
  for (const role of ['product-analyst', 'system-architect', 'ux-director', 'frontend-engineer', 'database-architect', 'backend-engineer', 'auth-rbac-engineer', 'test-engineer', 'independent-verifier'] as const) assert.ok(crud.roles.includes(role));
  assert.equal(crud.roles.includes('queue-worker-engineer'), false);
  assert.ok(crud.tasks.find(task => task.id === 'task-backend')?.dependencies.includes('task-database'));

  const reports = buildTaskGraph(draftProduct('Users generate a large CSV report in the background and download it later.'), design('Users generate a large CSV report in the background and download it later.').architecture);
  for (const role of ['storage-engineer', 'queue-worker-engineer', 'runtime-engineer'] as const) assert.ok(reports.roles.includes(role));
  assert.ok(reports.tasks.find(task => task.id === 'task-runtime')?.runtime_changes.includes('.deplai/runtime.yaml'));
  assert.equal(reports.roles.includes('ai-systems-engineer'), false);

  const aiDesign = design('A simple yoga service website with a contact form.');
  aiDesign.architecture.components.ai = { ...aiDesign.architecture.components.frontend, selected: true, technology: 'Model API', reason: 'The product answers from a model API.' };
  const ai = buildTaskGraph(draftProduct('A product that answers questions through a model API.'), aiDesign.architecture);
  assert.ok(ai.roles.includes('ai-systems-engineer'));
  assert.equal(readyTasks(brochure.tasks, new Set()).includes('task-frontend'), false);
  assert.deepEqual(readyTasks(brochure.tasks, new Set(['task-product'])), ['task-ux']);
});

test('cycles and overlapping parallel writes are rejected', () => {
  const graph = buildTaskGraph(draftProduct('A simple yoga service website with a contact form.'), design('A simple yoga service website with a contact form.').architecture);
  const cycled = graph.tasks.map(task => task.id === 'task-product' ? { ...task, dependencies: ['task-frontend'] } : task) as BuildTask[];
  assert.throws(() => assertTaskGraph(cycled), /cycle/);
  const overlap = graph.tasks.map(task => task.id === 'task-visual' ? { ...task, write_paths: ['testing/browser'] } : task);
  assert.throws(() => assertTaskGraph(overlap), /overlap/);
});
