import { assessReadiness, requestDeploy, type ReadinessSecret } from './readiness';
import { runGreenfield } from './greenfield-loop';
import { runImportBenchmark } from './import-benchmark';
import { validateArtifact } from './artifacts';
import { profileRepository } from './profiler';
import { designArchitecture } from './architect';
import { draftProduct } from './product-analyst';
import type { ImportFile } from './ingestion';

const SUPPORTED = new Set(['Next.js', 'React', 'Vite', 'TypeScript', 'Express', 'NestJS', 'FastAPI', 'PostgreSQL', 'MongoDB', 'Redis', 'BullMQ', 'Celery', 'S3-compatible storage', 'WebSockets', 'SSE']);
const NON_GOALS = /native mobile|ios app|android app|plugin marketplace|kubernetes|microservice for every/i;

export const ROLE_BOUNDARIES = { 'product-analyst': ['requirements'], 'repository-analyst': ['current-state'], 'system-architect': ['architecture'], 'frontend-engineer': ['frontend'], 'database-architect': ['database'], 'backend-engineer': ['api'], 'auth-rbac-engineer': ['auth'], 'queue-worker-engineer': ['queue'], 'test-engineer': ['tests'], 'browser-qa': ['browser'], 'visual-qa': ['design'], 'security-engineer': ['security'], 'independent-verifier': ['verdict'], 'debug-repair': ['routing'] } as const;

export function capabilityFor(technology: string) {
  if (SUPPORTED.has(technology)) return { status: 'supported' as const, alternatives: [] as string[] };
  return { status: 'ARCHITECTURE_CAPABILITY_UNSUPPORTED' as const, alternatives: technology === 'Kafka' ? ['BullMQ'] : ['PostgreSQL', 'Next.js'] };
}

export function refuseNonGoal(request: string) {
  if (NON_GOALS.test(request)) throw new Error('This request is outside the current product boundary');
}

export const PREVIEW_INVARIANTS = ['revision', 'sandbox', 'no host environment', 'no metadata', 'secret injection scope', 'health beyond process', 'preview gateway', 'cookies and realtime', 'resource limits', 'idle reclaim', 'orphan collection', 'degraded service', 'hot reload', 'preview data isolation', 'frozen verification revision'] as const;

export function checkPreviewInvariants(evidence: Record<typeof PREVIEW_INVARIANTS[number], boolean>) {
  return PREVIEW_INVARIANTS.filter(rule => !evidence[rule]);
}

export function greenfieldAcceptance(request: string, evidence: { revision: string; healthy: boolean; testsPassed: boolean; isolation: boolean; secrets: ReadinessSecret[] }) {
  refuseNonGoal(request);
  const state = runGreenfield(request);
  const result = assessReadiness({ projectId: 'project-property', buildId: 'build-property', sessionId: 'session-property', sourceRevision: evidence.revision, previewRevision: evidence.revision, verifiedRevision: evidence.revision, handoffRevision: evidence.revision, acceptanceVerified: state.product.acceptance_criteria.length > 0, servicesHealthy: evidence.healthy, testsPassed: evidence.testsPassed, security: state.security.findings, architectureValid: true, runtimeValid: true, migrationsValid: !state.architecture.components.database.selected || Boolean(state.schema && !state.schema.destructive), packagingRequired: state.architecture.components.workers.selected, packagingValid: false, secrets: evidence.secrets, previewIsolationValid: evidence.isolation, verifier: evidence.healthy && evidence.testsPassed ? 'READY' : 'NOT_READY', runtime: state.runtime, migrations: state.schema?.statements.slice(0, 3) ?? [], images: [], sbomRef: null, reports: { tests: 'tests/report.json', security: 'security/report.json', verification: 'verification/report.json' } });
  return { state, result, handoff: result.manifest ? requestDeploy(result) : null };
}

export function importAcceptance(input: { files: ImportFile[]; request: string; revision: string }) {
  const before = input.files.map(file => file.bytes.toString('utf8'));
  const profile = profileRepository(input.files);
  if (input.files.some((file, index) => file.bytes.toString('utf8') !== before[index])) throw new Error('Ingestion changed source');
  const repository = validateArtifact('repository.yaml', { schema_version: 1, source_revision: input.revision, policy: 'PRESERVE_EXISTING', frameworks: [{ id: 'framework-next', description: 'Next.js' }], modules: [{ id: 'module-web', description: 'apps/web' }], services: [{ id: 'service-web', description: 'web' }], apis: [{ id: 'api-records', description: 'records' }], databases: [{ id: 'db-postgres', description: 'PostgreSQL' }], auth: [{ id: 'auth-session', description: 'session' }], workers: [{ id: 'worker-jobs', description: 'worker' }], queues: [{ id: 'queue-redis', description: 'Redis' }], jobs: [], storage: [], integrations: [], relationships: [], evidence: [{ path: 'package.json', description: 'Next.js Postgres Redis', confidence: 0.9 }] });
  const benchmark = runImportBenchmark({ files: input.files, repository, request: input.request, baseRevision: input.revision, previewRevision: input.revision, upstreamRevision: input.revision });
  return { profile, benchmark, ready: benchmark.verdict.verdict === 'READY' && benchmark.preserved };
}

export function restraint() {
  const contact = designArchitecture({ product: draftProduct('A yoga studio contact form.'), policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres', 'kafka', 'redis'] });
  const crud = designArchitecture({ product: draftProduct('Ordinary CRUD SaaS for customer records and team invites.'), policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres', 'kafka', 'redis'] });
  return { kafka: contact.architecture.components.queue.selected, redis: contact.architecture.components.cache.selected, microservices: crud.runtime.services.length >= 8, separateBackend: crud.runtime.services.some(service => service.id === 'api') };
}
