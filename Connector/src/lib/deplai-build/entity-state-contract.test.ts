import test from 'node:test';
import assert from 'node:assert/strict';
import { APPROVED_ENTITY_STATE_DEFAULT, APPROVED_ENTITY_STATE_VALUES, compileAppSpec } from './app-spec';
import { compileArchitecture } from './architecture-spec';
import { compileAcceptancePlan } from './acceptance-plan';
import { compileContracts, renderPostgresSchema, validateContractConsistency } from './contract-compiler';
import { compileDesignSpec } from './design-spec';
import { compileImplementationPlanFromRequest, specialistBriefing } from './task-compiler';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

function bundleFor(request: string) {
  const app = compileAppSpec({ request });
  const architecture = compileArchitecture(app);
  const design = compileDesignSpec(app, architecture);
  const contracts = compileContracts(app, architecture, design);
  return { app, contracts };
}

function statusField(request: string, entityName: string) {
  const app = compileAppSpec({ request });
  return app.entities.find(entity => entity.name === entityName)?.fields.find(field => field.name === 'status');
}

test('task status is a persisted entity field before the database contract is compiled', () => {
  const { app, contracts } = bundleFor(REQUEST);
  const task = app.entities.find(entity => entity.name === 'Task');
  assert.ok(task);
  const field = task.fields.find(item => item.name === 'status');
  assert.ok(field);
  assert.deepEqual(field.enumValues, [...APPROVED_ENTITY_STATE_VALUES]);
  assert.equal(field.defaultValue, APPROVED_ENTITY_STATE_DEFAULT);
  assert.equal(field.source, 'approved-default');
  assert.equal(field.required, true);
  assert.equal(app.entities.filter(entity => entity.fields.some(item => item.name === 'status')).map(entity => entity.name).join(','), 'Task');
  const column = contracts.database.tables.find(table => table.name === 'tasks')?.columns.find(item => item.name === 'status');
  assert.ok(column);
  assert.equal(column.type, 'enum');
  assert.equal(column.nullable, false);
  assert.equal(column.default, 'todo');
  assert.deepEqual(column.enumValues, ['todo', 'in_progress', 'done']);
  assert.equal(contracts.database.tables.find(table => table.name === 'projects')?.columns.some(item => item.name === 'status'), false);
  assert.equal(contracts.database.tables.find(table => table.name === 'users')?.columns.some(item => item.name === 'status'), false);
  const change = app.acceptanceCriteria.find(item => /change task status/.test(item.statement));
  const filter = app.acceptanceCriteria.find(item => /filter tasks/.test(item.statement));
  assert.match(change?.statement ?? '', /Task\.status/);
  assert.match(change?.statement ?? '', /todo, in_progress, done/);
  assert.match(filter?.statement ?? '', /Task\.status/);
  assert.match(app.acceptanceCriteria.find(item => item.id === 'AC_PERSIST')?.statement ?? '', /Task\.status/);
  const reload = compileAcceptancePlan(app).find(step => step.id === 'reload');
  assert.match(reload?.expected ?? '', /Task\.status/);
});

test('explicit state values stay user-derived and omitted values use the approved default', () => {
  const explicit = statusField('Build a task application. Tasks can be backlog, active, blocked, and completed.', 'Task');
  assert.deepEqual(explicit?.enumValues, ['backlog', 'active', 'blocked', 'completed']);
  assert.equal(explicit?.defaultValue, 'backlog');
  assert.equal(explicit?.source, 'user-explicit');
  const inferred = statusField('Build a task application. Users can change task status.', 'Task');
  assert.deepEqual(inferred?.enumValues, ['todo', 'in_progress', 'done']);
  assert.equal(inferred?.defaultValue, 'todo');
  assert.equal(inferred?.source, 'approved-default');
  assert.notEqual(inferred?.source, 'user-explicit');
});

test('lifecycle state is recognized for other entities and is not sprayed onto entities without one', () => {
  const tickets = statusField('Build a helpdesk application. Users can create support tickets. Support ticket states: open, pending, resolved.', 'Ticket');
  assert.deepEqual(tickets?.enumValues, ['open', 'pending', 'resolved']);
  assert.equal(tickets?.source, 'user-explicit');
  assert.equal(tickets?.defaultValue, 'open');
  const article = statusField('Build a publishing application. Users can create articles. Articles can be draft or published.', 'Article');
  assert.deepEqual(article?.enumValues, ['draft', 'published']);
  assert.equal(article?.source, 'user-explicit');
  assert.equal(article?.defaultValue, 'draft');
  const order = statusField('Build an order application. Users can update order fulfillment status.', 'Order');
  assert.deepEqual(order?.enumValues, ['todo', 'in_progress', 'done']);
  assert.equal(order?.source, 'approved-default');
  const inventory = compileAppSpec({ request: 'Build an inventory application. Users can create products and create warehouses.' });
  assert.equal(inventory.entities.some(entity => entity.fields.some(field => field.name === 'status')), false);
  const catalog = bundleFor('Build a catalog application. Users can create products and filter products.');
  assert.equal(catalog.contracts.database.tables.some(table => table.columns.some(column => column.name === 'status')), false);
  assert.equal(catalog.contracts.openapi.paths['/products']?.get?.parameters?.some(parameter => parameter.name === 'status') ?? false, false);
  assert.equal(catalog.contracts.ui.fields.some(field => field.name === 'status'), false);
});

test('database, OpenAPI, and UI contracts share the task status domain', () => {
  const { app, contracts } = bundleFor(REQUEST);
  const values = ['todo', 'in_progress', 'done'];
  const schema = contracts.openapi.components?.schemas.Task?.properties?.status;
  assert.deepEqual(schema?.enum, values);
  assert.equal(schema?.default, 'todo');
  const filter = contracts.openapi.paths['/tasks']?.get?.parameters?.find(parameter => parameter.name === 'status');
  assert.deepEqual(filter?.schema.enum, values);
  assert.equal(filter?.in, 'query');
  const created = contracts.openapi.paths['/tasks']?.post?.requestBody?.content['application/json'].schema.properties?.status;
  const changed = contracts.openapi.paths['/tasks/{id}']?.patch?.requestBody?.content['application/json'].schema.properties?.status;
  assert.deepEqual(created?.enum, values);
  assert.deepEqual(changed?.enum, values);
  assert.equal(contracts.openapi.paths['/tasks/{id}']?.patch?.requestBody?.content['application/json'].schema.required?.includes('status'), true);
  const ui = contracts.ui.fields.find(field => field.entity === 'Task' && field.name === 'status');
  assert.deepEqual(ui?.values, values);
  assert.equal(ui?.source, 'approved-default');
  assert.equal(ui?.filters, true);
  assert.equal(ui?.defaultValue, app.entities.find(entity => entity.name === 'Task')?.fields.find(field => field.name === 'status')?.defaultValue);
  const sql = renderPostgresSchema(contracts.database);
  assert.match(sql, /CREATE TABLE tasks \([\s\S]*status text NOT NULL DEFAULT 'todo' CHECK \(status IN \('todo', 'in_progress', 'done'\)\)/);
  assert.equal(sql.includes('CREATE TABLE projects'), true);
  assert.equal(/CREATE TABLE projects \([\s\S]*?\);/.exec(sql)?.[0].includes('status'), false);
});

test('contract consistency fails when the API and database disagree on entity state', () => {
  const { app, contracts } = bundleFor(REQUEST);
  const missingColumn = structuredClone(contracts.database);
  const tasks = missingColumn.tables.find(table => table.name === 'tasks');
  assert.ok(tasks);
  tasks.columns = tasks.columns.filter(column => column.name !== 'status');
  tasks.checks = tasks.checks.filter(check => !check.startsWith('status'));
  const missing = validateContractConsistency({ product: app, database: missingColumn, openapi: contracts.openapi, ui: contracts.ui });
  assert.ok(missing.some(issue => /Task\.status/.test(issue) && /DatabaseContract/.test(issue)), missing.join('\n'));
  const disagreed = structuredClone(contracts.openapi);
  const property = disagreed.components?.schemas.Task?.properties?.status;
  assert.ok(property);
  property.enum = ['open', 'closed'];
  const conflict = validateContractConsistency({ product: app, database: contracts.database, openapi: disagreed, ui: contracts.ui });
  assert.ok(conflict.some(issue => /disagree/.test(issue) && /open, closed/.test(issue) && /todo, in_progress, done/.test(issue)), conflict.join('\n'));
});

test('backend and database briefings receive the same authoritative state domain', () => {
  const plan = compileImplementationPlanFromRequest(REQUEST);
  const backend = plan.tasks.find(task => task.id === 'task-backend');
  const database = plan.tasks.find(task => task.id === 'task-database');
  const frontend = plan.tasks.find(task => task.id === 'task-frontend');
  assert.ok(backend && database && frontend);
  const backendBriefing = specialistBriefing(backend, plan);
  const databaseBriefing = specialistBriefing(database, plan);
  const frontendBriefing = specialistBriefing(frontend, plan);
  for (const briefing of [backendBriefing, databaseBriefing, frontendBriefing]) {
    assert.match(briefing, /Task\.status source=approved-default allowed=todo\|in_progress\|done default=todo/);
    assert.match(briefing, /Do not invent a different set of values/);
  }
  assert.match(databaseBriefing, /status text NOT NULL DEFAULT 'todo' CHECK \(status IN \('todo', 'in_progress', 'done'\)\)/);
  assert.match(backendBriefing, /typing\.Literal or an Enum so the live OpenAPI publishes the enum/);
});
