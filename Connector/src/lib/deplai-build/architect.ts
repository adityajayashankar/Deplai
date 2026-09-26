import { dump } from 'js-yaml';
import { compileAppSpec } from './app-spec';
import { publishArchitecture } from './architecture-spec';
import { validateArtifact } from './artifacts';
import { COMPONENTS, type ArtifactBundle } from './artifact-schemas';
import type { ProductArtifact } from './product-analyst';

export type ArchitectureArtifact = ArtifactBundle['architecture.yaml'];
export type RuntimeArtifact = ArtifactBundle['runtime.yaml'];
type Decision = ArchitectureArtifact['components']['frontend'];
type RepositoryArtifact = ArtifactBundle['repository.yaml'];
export type ArchitectureChange = { code: 'ARCHITECTURE_CHANGE_REQUIRED'; evidence: string; options: string[] };

const blank = (reason: string): Decision => ({ selected: false, technology: null, reason, requirement_ids: [], alternatives: [], implementation_complexity: 'None', preview_complexity: 'None', operating_cost: 'Expected scale: unchanged' });
const chosen = (technology: string, reason: string, requirementIds: string[], rejected: string, scale: string): Decision => ({
  selected: true, technology, reason, requirement_ids: requirementIds.filter(Boolean).slice(0, 8),
  alternatives: [{ technology: rejected, rejection_reason: 'More moving parts than the product needs.' }],
  implementation_complexity: 'One component', preview_complexity: 'Runs inside the existing preview profile', operating_cost: `Expected scale: ${scale}`,
});

export function designArchitecture(input: { product: ProductArtifact; repository?: RepositoryArtifact | null; constraints?: string[]; policy: 'FREE_GREENFIELD' | 'PRESERVE_EXISTING'; previewCapabilities?: string[] }) {
  const text = JSON.stringify({ product: input.product, constraints: input.constraints ?? [] }).toLowerCase();
  const capabilities = new Set(input.previewCapabilities ?? ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse']);
  const directed = input.policy === 'FREE_GREENFIELD' ? directedArchitecture(input) : null;
  if (directed) return directed;
  const preserved = preservedStack(input.repository);
  const changes: ArchitectureChange[] = [];
  const requirement = input.product.features[0]?.id ?? input.product.acceptance_criteria[0]?.id ?? 'feature-records';
  const components = Object.fromEntries(COMPONENTS.map(key => [key, blank('Not required for this product.')])) as ArchitectureArtifact['components'];
  let style = 'frontend-only';
  const services: RuntimeArtifact['services'] = [];
  const resources: RuntimeArtifact['resources'] = [];

  if (input.policy === 'PRESERVE_EXISTING') {
    style = 'preserved existing architecture';
    const frontend = preserved.frontend ?? 'Existing frontend';
    const database = preserved.database;
    const queue = preserved.queue;
    components.frontend = chosen(frontend, 'Imported repository already uses this frontend.', [requirement], 'A framework migration', 'the current application');
    if (database) components.database = chosen(database, 'Imported repository already uses this database.', [requirement], 'A database migration', 'the current data');
    if (queue) components.queue = chosen(queue, 'Imported repository already uses this queue.', [requirement], 'Replacing the queue', 'the current jobs');
    if (/next|react|vue/.test(text) && preserved.frontend && !text.includes(preserved.frontend.toLowerCase())) changes.push({ code: 'ARCHITECTURE_CHANGE_REQUIRED', evidence: `Request names a different frontend while the repository uses ${preserved.frontend}.`, options: [`Keep ${preserved.frontend}`, 'Approve an explicit migration'] });
    services.push(service('web', 'frontend', frontend, 3000, database ? ['db'] : []));
    if (database) resources.push({ id: 'db', type: database === 'MongoDB' ? 'mongodb' : 'postgres', technology: database, dependencies: [], secret_references: [] });
    if (queue) resources.push({ id: 'jobs', type: 'queue', technology: queue, dependencies: [], secret_references: [] });
  } else if (/multi-consumer|consumer group|high-volume event|event platform/.test(text)) {
    style = 'service-oriented';
    components.frontend = chosen('Next.js', 'Operators need one screen for flow and lag.', [requirement], 'A separate marketing site', 'high event volume');
    components.backend = chosen('FastAPI', 'Ingest and consumer health stay in one API.', [requirement], 'A microservice per consumer', 'high event volume');
    components.database = chosen('PostgreSQL', 'Consumer progress and audit rows are relational.', [requirement], 'A database per consumer', 'high event volume');
    if (!capabilities.has('kafka')) throw new Error('Kafka preview capability is not available');
    components.queue = chosen('Kafka', 'Independent consumer groups need partitions, keys, and retention.', [requirement], 'A single background job queue', 'multiple consumer groups');
    components.workers = chosen('Kafka consumers', 'Each consumer group processes the same events separately.', [requirement], 'One in-request handler', 'multiple consumer groups');
    services.push(service('web', 'frontend', 'Next.js', 3000, ['api']), service('api', 'backend', 'FastAPI', 8000, ['db', 'jobs']), service('worker', 'worker', 'Kafka consumer', null, ['jobs']));
    resources.push({ id: 'db', type: 'postgres', technology: 'PostgreSQL', dependencies: [], secret_references: [] }, { id: 'jobs', type: 'queue', technology: 'Kafka', dependencies: [], secret_references: [] });
  } else if (/csv|report/.test(text) && /async|background|large|expensive|generat/.test(text)) {
    style = 'modular monolith';
    components.frontend = chosen('Next.js', 'The user requests and later downloads a report.', [requirement], 'A separate frontend stack', 'large files, modest concurrency');
    components.backend = chosen('Next.js', 'The request API lives with the product.', [requirement], 'A second backend service', 'one application');
    components.database = chosen('PostgreSQL', 'Report requests and status are relational records.', [requirement], 'A document database', 'report rows');
    components.queue = chosen('BullMQ', 'A large CSV must finish after the request returns.', [requirement], 'Kafka', 'one producer and one worker');
    components.workers = chosen('Node.js worker', 'Generation runs outside the request.', [requirement], 'Generating the file inside the HTTP request', 'one report at a time per user');
    components.storage = chosen('S3-compatible storage', 'The finished CSV is a file, not a database row.', [requirement], 'Storing the file only in Postgres', 'large CSV files');
    services.push(service('web', 'frontend', 'Next.js', 3000, ['db', 'jobs']), service('worker', 'worker', 'Node.js', null, ['db', 'jobs', 'files']));
    resources.push({ id: 'db', type: 'postgres', technology: 'PostgreSQL', dependencies: [], secret_references: [] }, { id: 'jobs', type: 'queue', technology: 'BullMQ', dependencies: ['db'], secret_references: [] }, { id: 'files', type: 'object-storage', technology: 'S3-compatible', dependencies: [], secret_references: [] });
  } else if (/realtime|collaborat|presence|cursor/.test(text)) {
    style = 'full-stack monolith';
    components.frontend = chosen('Next.js', 'Editors share one document screen.', [requirement], 'A native desktop client', 'a few concurrent editors');
    components.backend = chosen('Next.js', 'Document saves and presence use one application.', [requirement], 'A realtime cluster', 'one document room');
    components.database = chosen('PostgreSQL', 'The saved document is the source of truth.', [requirement], 'Only in-memory presence', 'one document');
    components.realtime = chosen('WebSockets', 'Other editors must see a change without reloading.', [requirement], 'Polling', 'a small editing session');
    services.push(service('web', 'frontend', 'Next.js', 3000, ['db']));
    resources.push({ id: 'db', type: 'postgres', technology: 'PostgreSQL', dependencies: [], secret_references: [] });
  } else if (/yoga|brochure|landing|marketing|contact form/.test(text)) {
    components.frontend = chosen('Next.js', 'A visitor only needs pages and a contact request.', [requirement], 'A backend service plus queue', 'one studio site');
    services.push(service('web', 'frontend', 'Next.js', 3000, []));
  } else {
    style = 'full-stack monolith';
    components.frontend = chosen('Next.js', 'The team uses one application for the records.', [requirement], 'Microservices', 'one small team');
    components.backend = chosen('Next.js', 'Create and edit actions do not need a second service.', [requirement], 'A separate API process', 'ordinary CRUD');
    components.database = chosen('PostgreSQL', 'Records, membership, and invitations are relational.', [requirement], 'MongoDB', 'related organization records');
    if (/role|invite|organization|permission|admin/.test(text)) components.auth_rbac = chosen('Session roles', 'The product distinguishes admin and member actions.', [requirement], 'Client-supplied roles', 'one organization');
    services.push(service('web', 'frontend', 'Next.js', 3000, ['db']));
    resources.push({ id: 'db', type: 'postgres', technology: 'PostgreSQL', dependencies: [], secret_references: [] });
  }

  const architecture = validateArtifact('architecture.yaml', { schema_version: 1, style, components });
  const runtime = validateArtifact('runtime.yaml', { schema_version: 1, services, resources, routes: [{ path: '/', target: 'web' }] });
  return { architecture_path: '.deplai/architecture.yaml' as const, runtime_path: '.deplai/runtime.yaml' as const, architecture_yaml: dump(architecture, { noRefs: true, lineWidth: 100 }), runtime_yaml: dump(runtime, { noRefs: true, lineWidth: 100 }), architecture, runtime, changes };
}

function directedArchitecture(input: { product: ProductArtifact; constraints?: string[] }) {
  const request = input.product.assumptions.find(item => item.id === 'assumption-request')?.description;
  const locked = input.product.assumptions.some(item => item.id === 'assumption-locked-stack');
  if (!request || !locked) return null;
  const app = compileAppSpec({ request, constraints: input.constraints });
  if (app.profile !== 'application') return null;
  return publishArchitecture(app);
}

function preservedStack(repository?: RepositoryArtifact | null) {
  const text = JSON.stringify(repository ?? {}).toLowerCase();
  return {
    frontend: /vue/.test(text) ? 'Vue' : /next/.test(text) ? 'Next.js' : /react/.test(text) ? 'React' : null,
    database: /mongo/.test(text) ? 'MongoDB' : /postgres/.test(text) ? 'PostgreSQL' : null,
    queue: /rabbit/.test(text) ? 'RabbitMQ' : /kafka/.test(text) ? 'Kafka' : null,
  };
}

function service(id: string, type: RuntimeArtifact['services'][number]['type'], framework: string, port: number | null, dependencies: string[]): RuntimeArtifact['services'][number] {
  return { id, type, framework, directory: `apps/${id}`, install: null, dev: null, build: null, production: null, port, public: port !== null, dependencies, health_check: port ? { type: 'http', path: '/health', port, timeout_seconds: 10 } : null, required_environment_keys: [], secret_references: [] };
}
