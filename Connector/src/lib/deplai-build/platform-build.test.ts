import test from 'node:test';
import assert from 'node:assert/strict';
import { designArchitecture } from './architect';
import { designBackend } from './backend-engineer';
import { applyMigration, designDatabase, schemaYaml } from './database-architect';
import { findPlaybook, implementIntegration, secretSchema } from './integration-playbooks';
import { draftProduct } from './product-analyst';
import { implementSubsystems, refuseUnselectedSearch } from './subsystem-engineers';

const capabilities = ['next', 'postgres', 'bullmq', 'kafka', 's3', 'websocket'];
const crud = () => {
  const product = draftProduct('Ordinary CRUD SaaS for customer records and team invites.');
  return { product, architecture: designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }) };
};

test('database migrations follow the approved technology and do not destroy imported data', () => {
  const { product, architecture } = crud();
  const plan = designDatabase({ product, architecture: architecture.architecture });
  assert.equal(plan.technology, 'PostgreSQL');
  assert.equal(plan.tables.some(table => table.columns.some(column => column.name === 'organization_id')), true);
  assert.equal(plan.statements.some(statement => /drop|truncate/i.test(statement)), false);
  assert.match(schemaYaml(plan), /runtime_migration/);
  const created = applyMigration([], plan.statements);
  assert.ok(created.length >= plan.tables.length);
  assert.throws(() => designDatabase({ product, architecture: architecture.architecture, destructiveResetAuthorized: true }), /Destructive/);
  const mongo = structuredClone(architecture.architecture);
  mongo.components.database = { ...mongo.components.database, technology: 'MongoDB' };
  const mongoPlan = designDatabase({ product, architecture: mongo, existing: { technology: 'MongoDB', tables: [mongoPlanName(product)] } });
  assert.equal(mongoPlan.statements.some(statement => /create table/i.test(statement)), false);
  assert.equal(mongoPlan.statements.some(statement => /drop/i.test(statement)), false);
  assert.throws(() => designDatabase({ product, architecture: mongo, existing: { technology: 'PostgreSQL', tables: [] } }), /switch/);
});

test('backend contract enforces auth on the server and asks for a schema change instead of editing migrations', () => {
  const { product, architecture } = crud();
  const schema = designDatabase({ product, architecture: architecture.architecture });
  const api = designBackend({ product, architecture: architecture.architecture, schema });
  assert.equal(api.schemaChange, null);
  assert.equal(api.contract.some(route => route.path === '/health' && route.auth === false), true);
  assert.equal(api.files.some(file => file.path.startsWith('database/')), false);
  assert.match(api.files[0].contents, /status: 401/);
  assert.match(api.files[0].contents, /organization_id/);
  assert.match(api.files[0].contents, /httpOnly: true/);
  for (const name of ['unauthenticated', 'forbidden', 'cross-tenant access']) assert.ok(api.tests.includes(name));
  const missing = { ...schema, tables: schema.tables.slice(1) };
  const change = designBackend({ product, architecture: architecture.architecture, schema: missing });
  assert.equal(change.schemaChange?.code, 'SCHEMA_CHANGE_REQUEST');
  assert.equal(change.files.length, 0);
});

test('subsystem engineers follow the selected technology and update runtime.yaml', () => {
  const reports = draftProduct('Users generate a large CSV report in the background and download it later.');
  const reportDesign = designArchitecture({ product: reports, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const jobs = implementSubsystems({ product: reports, architecture: reportDesign.architecture, runtime: reportDesign.runtime });
  const worker = jobs.files.find(file => file.path === 'apps/worker/worker.ts')!;
  assert.match(worker.contents, /attempts = 3/);
  assert.doesNotMatch(worker.contents, /consumerGroup/);
  assert.ok(jobs.runtime.services.some(service => service.id === 'worker'));
  assert.ok(jobs.runtime.resources.some(resource => resource.id === 'files'));
  assert.equal(jobs.files.some(file => file.path.startsWith('apps/search/') || file.path.startsWith('apps/ai/')), false);
  assert.doesNotMatch(jobs.files.find(file => file.path === 'apps/storage/storage.ts')!.contents, /AKIA|secret access/i);
  const rabbitArchitecture = structuredClone(reportDesign.architecture);
  rabbitArchitecture.components.queue = { ...rabbitArchitecture.components.queue, technology: 'RabbitMQ' };
  const rabbit = implementSubsystems({ product: reports, architecture: rabbitArchitecture, runtime: reportDesign.runtime });
  assert.match(rabbit.files.find(file => file.path === 'apps/worker/worker.ts')!.contents, /exchange/);
  const live = draftProduct('A collaborative document where people see each other\'s cursor.');
  const liveDesign = designArchitecture({ product: live, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const sockets = implementSubsystems({ product: live, architecture: liveDesign.architecture, runtime: liveDesign.runtime });
  assert.match(sockets.files.find(file => file.path === 'apps/realtime/socket.ts')!.contents, /websocket/);
  assert.match(sockets.files.find(file => file.path === 'apps/realtime/socket.ts')!.contents, /status: 401/);
  const events = draftProduct('A high-volume event platform with more than one consumer group and retained events.');
  const eventDesign = designArchitecture({ product: events, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const kafka = implementSubsystems({ product: events, architecture: eventDesign.architecture, runtime: eventDesign.runtime });
  assert.match(kafka.files.find(file => file.path === 'apps/worker/worker.ts')!.contents, /consumerGroup/);
  assert.throws(() => refuseUnselectedSearch(), /Search engineer/);
  const aiArchitecture = structuredClone(reportDesign.architecture);
  aiArchitecture.components.ai = { ...aiArchitecture.components.frontend, selected: true, technology: 'Model API', reason: 'The product calls one model API.' };
  const ai = implementSubsystems({ product: reports, architecture: aiArchitecture, runtime: reportDesign.runtime });
  assert.match(ai.files.find(file => file.path === 'apps/ai/model.ts')!.contents, /model-api/);
  assert.doesNotMatch(ai.files.find(file => file.path === 'apps/ai/model.ts')!.contents, /langgraph/i);
});

test('integration playbooks keep credentials as references', () => {
  const stripe = findPlaybook('stripe');
  assert.equal(stripe.status, 'VERIFIED');
  const result = implementIntegration('stripe');
  assert.equal(result.version, '1.0.0');
  assert.match(result.files[0].contents, /secret:\/\/integration\/stripe/);
  assert.doesNotMatch(result.files[0].contents, /sk_live|sk_test|whsec_/);
  assert.match(result.files[0].contents, /status: 401/);
  assert.throws(() => findPlaybook('paypal'), /verified playbook/);
  const declared = secretSchema('stripe');
  assert.equal(declared.secrets[0].reference, 'secret://integration/stripe');
  assert.equal('value' in declared.secrets[0], false);
});

function mongoPlanName(product: ReturnType<typeof draftProduct>) {
  return product.domain_entities[0].id.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
}
