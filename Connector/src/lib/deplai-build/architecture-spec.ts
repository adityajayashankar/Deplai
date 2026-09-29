import { dump } from 'js-yaml';
import { validateArtifact } from './artifacts';
import { COMPONENTS } from './artifact-schemas';
import type { AppSpec, Decision } from './app-spec';
import type { ArchitectureArtifact, RuntimeArtifact } from './architect';

export type ArchitectureSpec = {
  version: 2;
  style: string;
  frontend: Decision<string | null>;
  backend: Decision<string | null>;
  database: Decision<string | null>;
  auth: Decision<string | null>;
  apiStyle: string;
  backgroundJobs: Decision<string | null>;
  cache: Decision<string | null>;
  realtime: Decision<string | null>;
  storage: Decision<string | null>;
  testing: string[];
  runtimeServices: Array<{ id: string; framework: string; port: number | null; dependsOn: string[] }>;
  topology: string[];
  blocked: AppSpec['blocked'];
};

const LABELS: Record<string, string> = {
  nextjs: 'Next.js',
  react: 'React',
  vue: 'Vue',
  fastapi: 'FastAPI',
  django: 'Django',
  flask: 'Flask',
  express: 'Express',
  postgres: 'PostgreSQL',
  mongodb: 'MongoDB',
  mysql: 'MySQL',
  sqlite: 'SQLite',
};

export function compileArchitecture(app: AppSpec): ArchitectureSpec {
  if (app.blocked) {
    return emptyArchitecture(app, app.blocked);
  }
  const frontend = honor(app.stack.frontend);
  const backend = honor(app.stack.backend);
  const database = honor(app.stack.database);
  const auth: Decision<string | null> = app.auth.required
    ? { value: 'Session roles', source: app.roles.some(role => role.source === 'user-explicit') ? 'user-explicit' : 'safe-inference', locked: app.roles.some(role => role.source === 'user-explicit') }
    : { value: null, source: 'safe-inference', locked: false };
  const separateBackend = Boolean(backend.value && backend.value !== frontend.value);
  const testing = [
    ...(frontend.value === 'nextjs' ? ['node-test', 'typescript-typecheck'] : []),
    ...(backend.value === 'fastapi' || backend.value === 'django' || backend.value === 'flask' ? ['python-compile', 'pytest', 'fastapi-test'] : []),
    ...(database.value === 'postgres' ? ['postgres-schema', 'postgres-migration'] : []),
  ];
  const services: ArchitectureSpec['runtimeServices'] = [];
  if (frontend.value) services.push({ id: 'web', framework: label(frontend.value), port: 3000, dependsOn: separateBackend ? ['api'] : [] });
  if (backend.value && separateBackend) services.push({ id: 'api', framework: label(backend.value), port: 8000, dependsOn: database.value ? ['db'] : [] });
  const topology = [
    ...(database.value ? [`${label(database.value)} database`] : []),
    ...(separateBackend && backend.value ? [`${label(backend.value)} API`] : []),
    ...(frontend.value ? [`${label(frontend.value)} frontend`] : []),
    'preview router',
  ];
  return {
    version: 2,
    style: separateBackend ? 'service-oriented' : frontend.value ? 'full-stack monolith' : 'frontend-only',
    frontend,
    backend,
    database,
    auth,
    apiStyle: backend.value === 'fastapi' ? 'openapi' : backend.value ? 'http' : 'none',
    backgroundJobs: { value: app.backgroundJobs.required ? 'worker' : null, source: 'safe-inference', locked: false },
    cache: { value: null, source: 'safe-inference', locked: false },
    realtime: { value: app.realtime.required ? 'WebSockets' : null, source: 'safe-inference', locked: false },
    storage: { value: app.storage.required ? 'object storage' : null, source: 'safe-inference', locked: false },
    testing,
    runtimeServices: services,
    topology,
    blocked: null,
  };
}

export function publishArchitecture(app: AppSpec, architecture = compileArchitecture(app)) {
  if (architecture.blocked) {
    throw new Error(`${architecture.blocked.code}: ${architecture.blocked.message}`);
  }
  const requirement = app.acceptanceCriteria[0]?.id ?? 'feature-request';
  const components = Object.fromEntries(COMPONENTS.map(key => [key, blank('Not required by the application specification.')])) as unknown as ArchitectureArtifact['components'];
  if (architecture.frontend.value) components.frontend = chosen(label(architecture.frontend.value), 'The application specification locked or selected this frontend.', [requirement], 'A different frontend');
  if (architecture.backend.value) components.backend = chosen(label(architecture.backend.value), 'The application specification locked or selected this backend.', [requirement], 'A different backend');
  if (architecture.database.value) components.database = chosen(label(architecture.database.value), 'The application specification locked or selected this database.', [requirement], 'A different database');
  if (architecture.auth.value) components.auth_rbac = chosen(architecture.auth.value, 'Roles are enforced on the server.', [requirement], 'Client-supplied roles');
  const services: RuntimeArtifact['services'] = architecture.runtimeServices.map(service => ({
    id: service.id,
    type: service.id === 'api' ? 'backend' as const : 'frontend' as const,
    framework: service.framework,
    directory: service.id === 'api' ? 'apps/api' : 'apps/web',
    install: null,
    dev: null,
    build: null,
    production: null,
    port: service.port,
    public: service.port !== null,
    dependencies: service.dependsOn.filter(item => item !== 'db'),
    health_check: service.port ? { type: 'http' as const, path: '/health', port: service.port, timeout_seconds: 10 } : null,
    required_environment_keys: service.id === 'api' && architecture.database.value ? ['DATABASE_URL'] : [],
    secret_references: [],
  }));
  const resources: RuntimeArtifact['resources'] = [];
  if (architecture.database.value === 'postgres') resources.push({ id: 'db', type: 'postgres', technology: 'PostgreSQL', dependencies: [], secret_references: [] });
  if (architecture.database.value === 'mongodb') resources.push({ id: 'db', type: 'mongodb', technology: 'MongoDB', dependencies: [], secret_references: [] });
  const artifact = validateArtifact('architecture.yaml', { schema_version: 1, style: architecture.style, components });
  const runtime = validateArtifact('runtime.yaml', { schema_version: 1, services: services.length ? services : [{
    id: 'web', type: 'frontend', framework: 'Next.js', directory: 'apps/web', install: null, dev: null, build: null, production: null, port: 3000, public: true, dependencies: [], health_check: { type: 'http', path: '/health', port: 3000, timeout_seconds: 10 }, required_environment_keys: [], secret_references: [],
  }], resources, routes: [{ path: '/', target: 'web' }] });
  return {
    architecture_path: '.deplai/architecture.yaml' as const,
    runtime_path: '.deplai/runtime.yaml' as const,
    architecture_yaml: dump(artifact, { noRefs: true, lineWidth: 100 }),
    runtime_yaml: dump(runtime, { noRefs: true, lineWidth: 100 }),
    architecture: artifact,
    runtime,
    changes: [] as Array<{ code: 'ARCHITECTURE_CHANGE_REQUIRED'; evidence: string; options: string[] }>,
    spec: architecture,
  };
}

function honor(decision: Decision<string | null>): Decision<string | null> {
  return { value: decision.value, source: decision.source, locked: decision.locked };
}

function label(id: string): string {
  return LABELS[id] ?? id;
}

function emptyArchitecture(app: AppSpec, blocked: NonNullable<AppSpec['blocked']>): ArchitectureSpec {
  const none = { value: null, source: 'safe-inference' as const, locked: false };
  return {
    version: 2,
    style: 'blocked',
    frontend: honor(app.stack.frontend),
    backend: honor(app.stack.backend),
    database: honor(app.stack.database),
    auth: none,
    apiStyle: 'none',
    backgroundJobs: none,
    cache: none,
    realtime: none,
    storage: none,
    testing: [],
    runtimeServices: [],
    topology: [],
    blocked,
  };
}

function blank(reason: string) {
  return { selected: false, technology: null, reason, requirement_ids: [], alternatives: [], implementation_complexity: 'None', preview_complexity: 'None', operating_cost: 'Expected scale: unchanged' };
}

function chosen(technology: string, reason: string, requirementIds: string[], rejected: string) {
  return {
    selected: true,
    technology,
    reason,
    requirement_ids: requirementIds.filter(Boolean).slice(0, 8),
    alternatives: [{ technology: rejected, rejection_reason: 'The application specification selected a different technology.' }],
    implementation_complexity: 'One component',
    preview_complexity: 'Runs in the isolated preview network',
    operating_cost: 'Expected scale: one preview',
  };
}
