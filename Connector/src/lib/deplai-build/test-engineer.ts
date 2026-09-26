import type { ArchitectureArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export type TestLayer = 'unit' | 'db' | 'api' | 'auth' | 'worker' | 'realtime' | 'webhook' | 'browser' | 'regression';
export type PlannedTest = { id: string; layer: TestLayer; acceptanceId: string | null; title: string };
export type TestResult = { id: string; layer: TestLayer; acceptanceId: string | null; status: 'passed' | 'failed' | 'not_run' };

export function planTests(input: { product: ProductArtifact; architecture: ArchitectureArtifact }): PlannedTest[] {
  const components = input.architecture.components;
  const acceptance = input.product.acceptance_criteria[0]?.id ?? null;
  const tests: PlannedTest[] = [test('unit-domain', 'unit', acceptance, 'Domain rule from the product specification')];
  if (components.database.selected) tests.push(test('db-constraints', 'db', acceptance, 'Schema constraints and tenant boundary'));
  if (components.backend.selected) tests.push(test('api-contract', 'api', acceptance, 'API contract happy path and validation'), test('api-not-found', 'api', acceptance, 'Missing record returns not found'));
  if (components.auth_rbac.selected) tests.push(test('auth-unauthenticated', 'auth', acceptance, 'Missing session is rejected'), test('auth-tenant', 'auth', acceptance, 'Cross-tenant read is rejected'));
  if (components.queue.selected || components.workers.selected) tests.push(test('worker-success', 'worker', acceptance, 'Job completes'), test('worker-retry', 'worker', acceptance, 'Retry and backoff'), test('worker-duplicate', 'worker', acceptance, 'Duplicate delivery is idempotent'), test('worker-restart', 'worker', acceptance, 'Worker restart resumes'), test('worker-poison', 'worker', acceptance, 'Poison job reaches the dead letter'));
  if (components.realtime.selected) tests.push(test('realtime-auth', 'realtime', acceptance, 'Authorized connection'), test('realtime-reconnect', 'realtime', acceptance, 'Reconnect'), test('realtime-disconnect', 'realtime', acceptance, 'Disconnect cleanup'), test('realtime-forbidden', 'realtime', acceptance, 'Permission rejection'));
  if (components.integrations.selected) tests.push(test('webhook-signature', 'webhook', acceptance, 'Webhook signature is required'));
  tests.push(test('browser-primary', 'browser', acceptance, 'Primary acceptance flow'), test('regression-prior', 'regression', acceptance, 'Previously passing behavior'));
  return tests;
}

export function executeTests(plan: PlannedTest[], outcomes: Array<{ id: string; status: 'passed' | 'failed' }>) {
  const byId = new Map(outcomes.map(outcome => [outcome.id, outcome.status]));
  const results: TestResult[] = plan.map(item => ({ id: item.id, layer: item.layer, acceptanceId: item.acceptanceId, status: byId.get(item.id) ?? 'not_run' }));
  const layers = new Set(plan.map(item => item.layer));
  const happyOnly = results.filter(result => result.status === 'passed').every(result => result.id === 'browser-primary') && results.some(result => result.status !== 'passed');
  const requiredMissing = [...layers].some(layer => results.filter(result => result.layer === layer).every(result => result.status === 'not_run'));
  const failed = results.some(result => result.status === 'failed' || result.status === 'not_run');
  return { results, status: happyOnly || requiredMissing || failed ? 'failed' as const : 'passed' as const };
}

function test(id: string, layer: TestLayer, acceptanceId: string | null, title: string): PlannedTest {
  return { id, layer, acceptanceId, title };
}
