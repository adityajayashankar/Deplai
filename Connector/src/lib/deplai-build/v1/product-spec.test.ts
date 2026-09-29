import assert from 'node:assert/strict';
import test from 'node:test';
import { compileProductSpec, deterministicProductSpec } from './product-compiler';
import { renderPrismaSchema } from './prisma-schema';
import { appendModification, coreJourneys, validateProductSpec, ProductSpecError } from './product-spec';
import { compileFixedStackPlan, isWritable, modifyTasks, repairTask } from './task-plan';

export const SHOPPING_REQUEST = 'Build me a modern shopping website with a responsive storefront, product catalog, product detail pages, category filtering, shopping cart and a simple admin interface for managing products.';

test('shopping request compiles to an ecommerce spec with admin and auth', () => {
  const spec = deterministicProductSpec(SHOPPING_REQUEST);
  assert.equal(spec.version, 3);
  assert.equal(spec.stackProfile, 'nextjs-v1');
  assert.equal(spec.category, 'ecommerce');
  const names = spec.entities.map(entity => entity.name);
  for (const name of ['Category', 'Product', 'Cart', 'CartItem']) assert.ok(names.includes(name), name);
  assert.equal(spec.auth.required, true);
  assert.ok(spec.admin.required);
  assert.ok(renderPrismaSchema(spec).includes('ADMIN'));
  const routes = spec.pages.map(page => page.route);
  for (const route of ['/', '/products', '/products/[slug]', '/cart', '/admin/products']) assert.ok(routes.includes(route), route);
  assert.equal(spec.pages.find(page => page.route === '/admin/products')?.access, 'admin');
  assert.ok(coreJourneys(spec).length >= 3);
  assert.ok(spec.journeys.some(journey => journey.role.toLowerCase().includes('admin')));
});

test('model analyst output is validated and bad output falls back deterministically', async () => {
  const good = deterministicProductSpec(SHOPPING_REQUEST);
  const fromModel = await compileProductSpec({ request: SHOPPING_REQUEST, decisions: [], analyst: async () => '```json\n' + JSON.stringify({ ...good, summary: 'Model summary for a store.' }) + '\n```' });
  assert.equal(fromModel.compiler, 'model');
  assert.equal(fromModel.spec.summary, 'Model summary for a store.');
  const fallback = await compileProductSpec({ request: SHOPPING_REQUEST, decisions: [], analyst: async () => 'not json at all' });
  assert.equal(fallback.compiler, 'deterministic');
  assert.ok(fallback.fallbackReason);
  assert.equal(fallback.spec.category, 'ecommerce');
  const thrown = await compileProductSpec({ request: SHOPPING_REQUEST, decisions: [], analyst: async () => { throw new Error('gateway unavailable'); } });
  assert.equal(thrown.compiler, 'deterministic');
});

test('spec validation rejects dangling relations and duplicate routes', () => {
  const spec = deterministicProductSpec(SHOPPING_REQUEST);
  const broken = structuredClone(spec);
  broken.entities[0].relations = [{ name: 'ghost', target: 'Ghost', kind: 'many-to-one', required: true, onDelete: 'Cascade' } as never];
  assert.throws(() => validateProductSpec(broken), ProductSpecError);
  const duplicate = structuredClone(spec);
  duplicate.pages.push({ ...duplicate.pages[0] });
  assert.throws(() => validateProductSpec(duplicate), ProductSpecError);
});

test('modifications append to the spec history', () => {
  const spec = deterministicProductSpec(SHOPPING_REQUEST);
  const next = appendModification(spec, 'Add product reviews with star ratings', 'exec-2');
  assert.equal(next.modifications.length, spec.modifications.length + 1);
  assert.equal(next.modifications.at(-1)?.executionId, 'exec-2');
  assert.equal(spec.modifications.length, 0);
});

test('prisma renderer emits models, relations and the auth user model', () => {
  const spec = deterministicProductSpec(SHOPPING_REQUEST);
  const schema = renderPrismaSchema(spec);
  assert.match(schema, /generator client \{/);
  assert.match(schema, /provider = "postgresql"/);
  assert.match(schema, /model User \{[\s\S]*passwordHash\s+String[\s\S]*role\s+Role/);
  assert.match(schema, /enum Role \{[\s\S]*ADMIN/);
  assert.match(schema, /model Product \{[\s\S]*categoryId\s+String/);
  assert.match(schema, /model CartItem \{/);
  assert.match(schema, /@relation\(/);
  assert.equal((schema.match(/^model User \{/gm) ?? []).length, 1);
  for (const model of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    assert.match(model[2], /id\s+String\s+@id @default\(cuid\(\)\)/, model[1]);
  }
});

test('fixed-stack plan is one application DAG with auth when required', () => {
  const spec = deterministicProductSpec(SHOPPING_REQUEST);
  const plan = compileFixedStackPlan(spec);
  assert.deepEqual(plan.map(task => task.id), ['task-data-model', 'task-application', 'task-auth', 'task-integration']);
  assert.deepEqual(plan[1].dependsOn, ['task-data-model']);
  assert.ok(plan[0].skills.includes('prisma-postgres'));
  assert.ok(plan[1].skills.includes('ecommerce'));
  assert.ok(plan.at(-1)!.checks.includes('build'));
  assert.equal(isWritable(plan[1], 'app/page.tsx'), true);
  assert.equal(isWritable(plan[1], 'package.json'), false);
  assert.equal(isWritable(plan[1], 'prisma/schema.prisma'), false);
  assert.equal(isWritable(plan[0], 'prisma/schema.prisma'), true);
  assert.equal(isWritable(plan.at(-1)!, '.deplai/state.json'), false);

  const noAuth = structuredClone(spec);
  noAuth.auth = { ...noAuth.auth, required: false };
  noAuth.pages = noAuth.pages.map(page => ({ ...page, access: 'public' as const }));
  assert.equal(compileFixedStackPlan(noAuth).some(task => task.kind === 'auth'), false);
  assert.equal(modifyTasks(spec, 'Add reviews')[0].kind, 'modify');
  assert.equal(repairTask(2, spec, false).id, 'task-repair-2');
});
