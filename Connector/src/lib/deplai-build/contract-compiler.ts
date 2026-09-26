import type { AppSpec } from './app-spec';
import type { ArchitectureSpec } from './architecture-spec';
import type { DesignSpec } from './design-spec';

export type DatabaseContract = {
  version: 2;
  engine: string | null;
  entities: string[];
  tables: Array<{
    name: string;
    columns: Array<{ name: string; type: string; nullable: boolean; primaryKey?: boolean; unique?: boolean; references?: string }>;
    checks: string[];
    indexes: string[];
  }>;
  migrationStrategy: string;
};

export type OpenApiContract = {
  openapi: '3.0.3';
  info: { title: string; version: string };
  paths: Record<string, Record<string, { operationId: string; security: boolean; parameters?: string[]; responses: Record<string, { description: string }> }>>;
};

export type AuthContract = {
  version: 2;
  identity: string;
  strategy: string | null;
  roles: string[];
  permissions: string[];
  login: boolean;
  logout: boolean;
  protected: string[];
  adminOnly: string[];
};

export type UiContract = {
  version: 2;
  pages: Array<{ name: string; route: string; data: string[]; apis: string[]; roles: string[]; states: string[] }>;
  navigation: string[];
  responsive: string[];
};

export type ContractBundle = {
  product: AppSpec;
  architecture: ArchitectureSpec;
  design: DesignSpec;
  database: DatabaseContract;
  openapi: OpenApiContract;
  auth: AuthContract;
  ui: UiContract;
  acceptance: AppSpec['acceptanceCriteria'];
};

export function compileContracts(app: AppSpec, architecture: ArchitectureSpec, design: DesignSpec): ContractBundle {
  const database = databaseContract(app, architecture);
  const auth = authContract(app, architecture);
  const openapi = openApiContract(app, auth);
  const ui = uiContract(app, design, openapi);
  return { product: app, architecture, design, database, openapi, auth, ui, acceptance: app.acceptanceCriteria };
}

export function databaseContract(app: AppSpec, architecture: ArchitectureSpec): DatabaseContract {
  const engine = architecture.database.value;
  const tables = app.entities.map(entity => {
    const name = entity.plural.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
    const columns: DatabaseContract['tables'][number]['columns'] = [
      { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
    ];
    if (entity.name === 'Task' && app.entities.some(item => item.name === 'Project')) {
      columns.push({ name: 'project_id', type: 'bigint', nullable: false, references: 'projects.id' });
    }
    if (entity.name === 'Assignment') {
      columns.push({ name: 'task_id', type: 'bigint', nullable: false, references: 'tasks.id' });
      columns.push({ name: 'user_id', type: 'bigint', nullable: false, references: 'users.id' });
    }
    if (entity.name === 'User') columns.push({ name: 'role', type: 'text', nullable: false });
    columns.push({ name: 'name', type: 'text', nullable: entity.name === 'Assignment' });
    const indexes = columns.filter(column => column.references).map(column => `index ${name}_${column.name}`);
    if (entity.name === 'User') indexes.push('unique users_name');
    return { name, columns, checks: entity.name === 'User' && app.roles.length ? [`role in (${app.roles.map(role => role.name).join(', ')})`] : [], indexes };
  });
  return { version: 2, engine, entities: app.entities.map(entity => entity.name), tables, migrationStrategy: 'forward-only sql migrations applied by the preview runtime' };
}

export function openApiContract(app: AppSpec, auth: AuthContract): OpenApiContract {
  const paths: OpenApiContract['paths'] = {
    '/health': { get: { operationId: 'health', security: false, responses: { '200': { description: 'Service is ready' } } } },
  };
  for (const workflow of app.workflows) {
    const path = pathFor(workflow.verb, workflow.object);
    const method = /^(view|filter|list)$/.test(workflow.verb) ? 'get' : workflow.verb === 'change' || workflow.verb === 'update' ? 'patch' : 'post';
    paths[path] ??= {};
    paths[path][method] = {
      operationId: workflow.id,
      security: auth.roles.length > 0,
      parameters: workflow.verb === 'filter' ? ['status', 'projectId'] : undefined,
      responses: { '200': { description: workflow.label }, '401': { description: 'Unauthenticated' }, '403': { description: 'Forbidden' } },
    };
  }
  return { openapi: '3.0.3', info: { title: app.identity.name, version: '2' }, paths };
}

export function authContract(app: AppSpec, architecture: ArchitectureSpec): AuthContract {
  const admin = app.roles.find(role => role.name === 'admin');
  return {
    version: 2,
    identity: 'user',
    strategy: architecture.auth.value,
    roles: app.roles.map(role => role.name),
    permissions: app.permissions,
    login: app.auth.required,
    logout: app.auth.required,
    protected: app.workflows.map(workflow => pathFor(workflow.verb, workflow.object)),
    adminOnly: admin ? ['role changes', 'destructive project delete'] : [],
  };
}

export function uiContract(app: AppSpec, design: DesignSpec, api: OpenApiContract): UiContract {
  const apis = Object.keys(api.paths).filter(path => path !== '/health');
  return {
    version: 2,
    pages: design.pageHierarchy.map(page => ({
      name: page.name,
      route: page.route,
      data: app.entities.map(entity => entity.name),
      apis,
      roles: app.roles.map(role => role.name),
      states: ['loading', 'empty', 'error', 'success'],
    })),
    navigation: design.navigation,
    responsive: app.responsiveRequirements,
  };
}

function pathFor(verb: string, object: string): string {
  const noun = object.replace(/\b(status|dashboard|simple|project)\b/g, '').trim().split(/\s+/).filter(Boolean).pop() || object.split(/\s+/)[0];
  const resource = noun.endsWith('s') ? noun : `${noun}s`;
  if (verb === 'assign') return `/${resource}/{id}/assignment`;
  if (verb === 'change' || verb === 'update') return `/${resource}/{id}`;
  if (/\bdashboard\b/.test(object)) return '/dashboard';
  return `/${resource}`;
}
