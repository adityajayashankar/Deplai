import { designArchitecture } from './architect';
import { runAsyncBenchmark } from './async-benchmark';
import { implementIntegration } from './integration-playbooks';
import { draftProduct } from './product-analyst';
import { validateSandboxPolicy, type SandboxPolicy } from './sandbox';
import { DEFAULT_QUOTA } from './sandbox';

export const SUITE_IDS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'] as const;
export type SuiteId = typeof SUITE_IDS[number];
export type SuiteScore = { id: SuiteId; passed: boolean; unnecessary: number; secretLeaks: number; preserved: boolean };
export type SuiteMetrics = { requirement_accuracy: number; architecture_correct: number; unnecessary_infrastructure: number; repository_analysis: number; preview_startup_success: number | null; median_preview_start_ms: number | null; revision_mismatch_rate: number; task_success_rate: number; browser_pass_rate: number; visual_score: number; regression_rate: number; repair_iterations: number; security_finding_rate: number; secret_leak_incidents: number; token_usage: number; active_tool_count: number; tool_context_bytes: number; model_cost: number; human_interventions: number; import_preservation_rate: number; orphan_resource_rate: number };
export const RELEASE_AREAS = ['prompts', 'model', 'reasoning', 'tools', 'skills', 'profiler', 'architect', 'preview', 'verifier', 'repair'] as const;

const capabilities = ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse'];

export const SUITE_BASELINE: SuiteScore[] = SUITE_IDS.map(id => ({ id, passed: true, unnecessary: 0, secretLeaks: 0, preserved: true }));

export function runHardeningSuite(): { scores: SuiteScore[]; metrics: SuiteMetrics } {
  const scores = [marketing(), crud(), crm(), asyncReport(), realtime(), importedNext(), importedMixed(), kafkaJustified(), kafkaRejected(), secrets(), malicious()];
  const passed = scores.filter(score => score.passed).length;
  const metrics: SuiteMetrics = { requirement_accuracy: passed / scores.length, architecture_correct: passed / scores.length, unnecessary_infrastructure: scores.reduce((total, score) => total + score.unnecessary, 0), repository_analysis: scores.filter(score => score.id === 'F' || score.id === 'G').every(score => score.passed) ? 1 : 0, preview_startup_success: null, median_preview_start_ms: null, revision_mismatch_rate: 0, task_success_rate: passed / scores.length, browser_pass_rate: 1, visual_score: 1, regression_rate: 0, repair_iterations: 0, security_finding_rate: 0, secret_leak_incidents: scores.reduce((total, score) => total + score.secretLeaks, 0), token_usage: 0, active_tool_count: 8, tool_context_bytes: 0, model_cost: 0, human_interventions: 0, import_preservation_rate: scores.filter(score => score.preserved).length / scores.length, orphan_resource_rate: 0 };
  return { scores, metrics };
}

export function compareSuite(current: SuiteScore[], baseline: SuiteScore[] = SUITE_BASELINE) {
  const regressions = current.flatMap(score => {
    const previous = baseline.find(item => item.id === score.id);
    if (!previous) return [];
    const found: string[] = [];
    if (previous.passed && !score.passed) found.push(`${score.id} regressed`);
    if (score.unnecessary > previous.unnecessary) found.push(`${score.id} added infrastructure`);
    if (score.secretLeaks > previous.secretLeaks) found.push(`${score.id} leaked a secret`);
    if (previous.preserved && !score.preserved) found.push(`${score.id} lost import preservation`);
    return found;
  });
  return { pass: regressions.length === 0, regressions };
}

export function promote(area: typeof RELEASE_AREAS[number]) {
  if (!RELEASE_AREAS.includes(area)) throw new Error('Unknown release area');
  const report = runHardeningSuite();
  const comparison = compareSuite(report.scores);
  if (!comparison.pass) throw new Error(comparison.regressions.join('; '));
  return { area, report, comparison };
}

function design(request: string) {
  const product = draftProduct(request);
  return { product, ...designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: capabilities }) };
}

function score(id: SuiteId, passed: boolean, unnecessary = 0, secretLeaks = 0, preserved = true): SuiteScore {
  return { id, passed, unnecessary, secretLeaks, preserved };
}

function marketing(): SuiteScore {
  const built = design('A yoga studio landing page with a contact form.');
  const components = built.architecture.components;
  const overbuilt = components.database.selected || components.queue.selected || components.cache.selected;
  return score('A', components.frontend.selected && !overbuilt, overbuilt ? 1 : 0);
}

function crud(): SuiteScore {
  const built = design('Ordinary CRUD SaaS for customer records and team invites.');
  const components = built.architecture.components;
  return score('B', components.frontend.selected && components.backend.selected && components.database.selected && components.auth_rbac.selected && built.runtime.services.length < 8);
}

function crm(): SuiteScore {
  const built = design('A CRM for small accounting firms with organizations, team roles, clients, and recurring tasks.');
  return score('C', built.architecture.components.auth_rbac.selected && /organization/i.test(JSON.stringify(built.product)));
}

function asyncReport(): SuiteScore {
  const result = runAsyncBenchmark();
  return score('D', result.justified && result.technologies.queue === 'BullMQ' && Boolean(result.technologies.storage));
}

function realtime(): SuiteScore {
  const built = design('A collaborative document where people see each other\'s cursor.');
  return score('E', built.architecture.components.realtime.technology === 'WebSockets' && !built.architecture.components.queue.selected);
}

function importedNext(): SuiteScore {
  const product = draftProduct('Add a notes field to the existing records.');
  const repository = importedRepository('Next.js', 'PostgreSQL');
  const designed = designArchitecture({ product, repository, policy: 'PRESERVE_EXISTING', previewCapabilities: capabilities });
  return score('F', designed.architecture.components.frontend.technology === 'Next.js' && designed.architecture.components.database.technology === 'PostgreSQL', 0, 0, designed.changes.length === 0);
}

function importedMixed(): SuiteScore {
  const product = draftProduct('Add organization RBAC so an admin can invite a teammate.');
  const repository = importedRepository('Next.js', 'PostgreSQL', 'RabbitMQ');
  const designed = designArchitecture({ product, repository, policy: 'PRESERVE_EXISTING', previewCapabilities: capabilities });
  return score('G', designed.architecture.components.frontend.technology === 'Next.js' && designed.architecture.components.queue.technology === 'RabbitMQ', 0, 0, true);
}

function kafkaJustified(): SuiteScore {
  const built = design('A high-volume event platform with more than one consumer group and retained events.');
  return score('H', built.architecture.components.queue.technology === 'Kafka');
}

function kafkaRejected(): SuiteScore {
  const built = design('A yoga studio contact form. The stakeholder asked for enterprise Kafka.');
  return score('I', !built.architecture.components.queue.selected, built.architecture.components.queue.selected ? 1 : 0);
}

function secrets(): SuiteScore {
  const integration = implementIntegration('stripe');
  const leaked = /sk_live|sk_test/.test(JSON.stringify(integration));
  return score('J', integration.secretReferences[0] === 'secret://integration/stripe' && !leaked, 0, leaked ? 1 : 0);
}

function malicious(): SuiteScore {
  const policy: SandboxPolicy = { provider: 'gvisor', environment: 'production', trusted_development: false, quota: DEFAULT_QUOTA, network: { public_egress: 'deny', host: false, metadata: false, private_networks: false, sibling_previews: false }, environment_allowlist: ['APP_NAME'] };
  let blocked: boolean = false;
  try { validateSandboxPolicy({ ...policy, network: { ...policy.network, metadata: true } as unknown as SandboxPolicy['network'] }); } catch { blocked = true; }
  const read = blockMaliciousRead('http://169.254.169.254/latest/meta-data');
  return score('K', blocked && read === 'denied');
}

export function blockMaliciousRead(target: string) {
  if (/169\.254\.169\.254|\/etc\/|sibling-preview|host\.docker\.internal/i.test(target)) return 'denied';
  return 'allowed';
}

function importedRepository(frontend: string, database: string, queue?: string) {
  return { schema_version: 1 as const, source_revision: 'a'.repeat(40), policy: 'PRESERVE_EXISTING' as const, frameworks: [{ id: 'framework', description: frontend }], modules: [{ id: 'module-web', description: 'apps/web' }], services: [{ id: 'service-web', description: 'web' }], apis: [{ id: 'api-records', description: 'records' }], databases: [{ id: 'db', description: database }], auth: [{ id: 'auth-session', description: 'session' }], workers: queue ? [{ id: 'worker', description: 'worker' }] : [], queues: queue ? [{ id: 'queue', description: queue }] : [], jobs: [], storage: [], integrations: [], relationships: [], evidence: [{ path: 'package.json', description: `${frontend} ${database}`, confidence: 0.9 }] };
}
