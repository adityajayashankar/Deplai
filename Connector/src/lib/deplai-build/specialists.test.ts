import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactFixture } from './artifact-fixtures';
import { designArchitecture } from './architect';
import { critiqueUntilStable, reviewArchitecture } from './architecture-critic';
import { compareEvaluation, releaseGate, runEvaluation } from './evaluation';
import { draftProduct, specifyProduct } from './product-analyst';

const capabilities = ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse'];
const prompts = [
  'A simple yoga service website with classes and a contact form.',
  'A CRM where a team creates and edits customer records.',
  'A booking platform where customers reserve an appointment.',
  'An asynchronous report platform where users generate a large CSV in the background.',
  'A developer API product with keys and documented HTTP calls.',
];

test('product specs stay user-facing and carry stable acceptance ids', async () => {
  for (const prompt of prompts) {
    const result = await specifyProduct(prompt);
    assert.equal(result.artifact_path, '.deplai/product.yaml');
    assert.equal(result.questions.length, 0);
    assert.ok(result.product.acceptance_criteria.every(item => /^AC-[A-Z0-9-]+$/.test(item.id)));
    assert.match(result.yaml, /CORE:/);
    assert.doesNotMatch(result.yaml, /kafka|kubernetes|redis/i);
  }
  const vague = await specifyProduct('Build an app');
  assert.equal(vague.questions[0].id, 'Q-PRODUCT-001');
  const yoga = draftProduct(prompts[0]);
  yoga.purpose = 'Use Kafka for the contact form.';
  await assert.rejects(() => specifyProduct(prompts[0], [], async () => ({ model: 'glm/glm-5.3', output: JSON.stringify(yoga) })), /implementation technology/);
});

test('architecture stays simple, adds async only when required, and preserves imports', () => {
  const marketing = designArchitecture({ product: draftProduct(prompts[0]), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(marketing.architecture.style, 'frontend-only');
  assert.equal(marketing.architecture.components.queue.selected, false);
  assert.equal(marketing.architecture.components.database.selected, false);
  assert.match(marketing.architecture.components.frontend.operating_cost, /Expected scale/);

  const crud = designArchitecture({ product: draftProduct('Ordinary CRUD SaaS for customer records and team invites.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(crud.architecture.style, 'full-stack monolith');
  assert.equal(crud.architecture.components.database.technology, 'PostgreSQL');
  assert.equal(crud.architecture.components.queue.selected, false);

  const report = designArchitecture({ product: draftProduct(prompts[3]), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(report.architecture.components.queue.technology, 'BullMQ');
  assert.equal(report.architecture.components.workers.selected, true);
  assert.equal(report.architecture.components.storage.selected, true);
  assert.notEqual(report.architecture.components.queue.technology, 'Kafka');

  const live = designArchitecture({ product: draftProduct('A realtime collaborative document where people see each other cursors.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(live.architecture.components.realtime.technology, 'WebSockets');
  assert.equal(live.architecture.components.queue.selected, false);

  const events = designArchitecture({ product: draftProduct('A high-volume event platform with more than one consumer group and retained events.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(events.architecture.components.queue.technology, 'Kafka');

  const repository = artifactFixture('frontend-only')['repository.yaml'];
  repository.frameworks = [{ id: 'vue', description: 'Vue 3' }];
  repository.databases = [{ id: 'mongo', description: 'MongoDB' }];
  repository.queues = [{ id: 'rabbit', description: 'RabbitMQ' }];
  const imported = designArchitecture({ product: draftProduct('Rewrite this imported application in Next.js and PostgreSQL.'), repository, policy: 'PRESERVE_EXISTING', previewCapabilities: capabilities });
  assert.equal(imported.architecture.components.frontend.technology, 'Vue');
  assert.equal(imported.architecture.components.database.technology, 'MongoDB');
  assert.equal(imported.architecture.components.queue.technology, 'RabbitMQ');
  assert.equal(imported.changes[0].code, 'ARCHITECTURE_CHANGE_REQUIRED');
});

test('the critic rejects poor proposals and leaves a simple design approved', () => {
  const product = draftProduct('A simple yoga service website with a contact form.');
  const simple = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(reviewArchitecture({ product, architecture: simple.architecture, runtime: simple.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' }).verdict, 'APPROVE');

  const kafka = structuredClone(simple);
  kafka.architecture.components.queue = { ...kafka.architecture.components.frontend, selected: true, technology: 'Kafka', reason: 'Enterprise systems use Kafka.' };
  assert.equal(reviewArchitecture({ product, architecture: kafka.architecture, runtime: kafka.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' }).verdict, 'REJECT');

  const reports = draftProduct('Generate a very expensive large CSV report in the background.');
  const missing = designArchitecture({ product: draftProduct('A yoga contact form.'), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  assert.equal(reviewArchitecture({ product: reports, architecture: missing.architecture, runtime: missing.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' }).verdict, 'REJECT');

  const services = structuredClone(simple.runtime);
  services.services = Array.from({ length: 10 }, (_, index) => ({ ...simple.runtime.services[0], id: `svc${index}` }));
  const micro = { ...simple.architecture, style: 'microservices' };
  assert.match(reviewArchitecture({ product, architecture: micro, runtime: services, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' }).findings.map(finding => finding.decision).join(' '), /style/);

  const accounts = draftProduct('An accounting ledger for invoices and balances.');
  const mongo = structuredClone(simple);
  mongo.architecture.components.database = { ...simple.architecture.components.frontend, selected: true, technology: 'MongoDB', reason: 'Documents are flexible.' };
  assert.equal(reviewArchitecture({ product: accounts, architecture: mongo.architecture, runtime: simple.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' }).findings.some(finding => finding.decision === 'database'), true);

  const repository = artifactFixture('frontend-only')['repository.yaml'];
  repository.frameworks = [{ id: 'vue', description: 'Vue 3' }];
  const migrated = structuredClone(simple);
  migrated.architecture.components.frontend = { ...simple.architecture.components.frontend, technology: 'Next.js' };
  const migration = reviewArchitecture({ product, repository, architecture: migrated.architecture, runtime: simple.runtime, previewCapabilities: capabilities, policy: 'PRESERVE_EXISTING' });
  assert.equal(migration.verdict, 'REJECT');

  const loop = critiqueUntilStable({ product, architecture: kafka.architecture, runtime: kafka.runtime, previewCapabilities: capabilities, policy: 'FREE_GREENFIELD' });
  assert.equal(loop.rounds[0].verdict, 'REJECT');
  assert.equal(loop.rounds.at(-1)?.verdict, 'APPROVE');
  assert.equal(loop.architecture.components.queue.selected, false);
  assert.ok(loop.rounds.length <= 3);
});

test('evaluation gate matches the stored baseline and blocks an unrun preview change', () => {
  const report = runEvaluation();
  assert.equal(compareEvaluation(report).pass, true);
  assert.equal(report.acceptance_pass_rate, 1);
  assert.equal(report.scores.find(score => score.id === 'B5')?.preview_start, null);
  assert.throws(() => releaseGate(['preview runtime']), /B5 preview benchmark/);
  const gated = releaseGate(['preview runtime'], () => ({ healthy: true, crud: true }));
  assert.equal(gated.report.scores.find(score => score.id === 'B5')?.preview_start, true);
  const regressed = structuredClone(report);
  regressed.scores[2].architecture_correct = false;
  regressed.scores[2].acceptance_passed = false;
  regressed.acceptance_pass_rate = 0.8;
  assert.equal(compareEvaluation(regressed).pass, false);
});
