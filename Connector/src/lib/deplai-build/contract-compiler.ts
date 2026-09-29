import type { AppSpec, EntityField, ProvenanceSource } from './app-spec';
import { entityForWorkflow, workflowEntityName } from './app-spec';
import type { ArchitectureSpec } from './architecture-spec';
import type { DesignSpec } from './design-spec';

/** Database-owned identity, or a key the client sends. */
export type IdentifierGeneration = 'identity' | 'client';

export type DatabaseColumn = {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey?: boolean;
  unique?: boolean;
  references?: string;
  enumValues?: string[];
  default?: string;
  generation?: IdentifierGeneration;
  source?: ProvenanceSource;
};

export type DatabaseContract = {
  version: 2;
  engine: string | null;
  entities: string[];
  tables: Array<{
    name: string;
    columns: DatabaseColumn[];
    checks: string[];
    indexes: string[];
  }>;
  migrationStrategy: string;
};

export type ContractSchema = {
  type: string;
  items?: ContractSchema;
  format?: string;
  enum?: string[];
  default?: string;
  properties?: Record<string, ContractSchema>;
  required?: string[];
};

export type OpenApiParameter = {
  name: string;
  in: 'query' | 'path';
  required: boolean;
  schema: ContractSchema;
};

/** OpenAPI security requirement: scheme name to scopes. An empty list marks a public operation. */
export type SecurityRequirement = Record<string, string[]>;

export type SecurityScheme = { type: 'apiKey'; in: 'cookie'; name: string; description: string };

export const SESSION_SECURITY_SCHEME = 'sessionCookie';

export type OpenApiOperation = {
  operationId: string;
  security: SecurityRequirement[];
  parameters?: OpenApiParameter[];
  requestBody?: { required: boolean; content: { 'application/json': { schema: ContractSchema } } };
  responses: Record<string, { description: string; content?: { 'application/json': { schema: ContractSchema } } }>;
};

export type OpenApiContract = {
  openapi: '3.0.3';
  info: { title: string; version: string };
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: { schemas: Record<string, ContractSchema>; securitySchemes?: Record<string, SecurityScheme> };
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
  session?: {
    identityField: string;
    credentialField: 'password';
    hashAlgorithm: 'pbkdf2_sha256';
    cookieName: 'deplai_session';
    storageTable: 'auth_sessions';
    /** The OpenAPI security scheme that documents the session cookie. */
    securityScheme: typeof SESSION_SECURITY_SCHEME;
  };
};

export type UiFieldContract = {
  entity: string;
  name: string;
  values: string[];
  defaultValue?: string;
  source: ProvenanceSource;
  filters: boolean;
};

export type UiContract = {
  version: 2;
  pages: Array<{ name: string; route: string; data: string[]; apis: string[]; roles: string[]; states: string[] }>;
  navigation: string[];
  responsive: string[];
  fields: UiFieldContract[];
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
  const openapi = openApiContract(app, auth, database);
  const ui = uiContract(app, design, openapi);
  const issues = validateContractConsistency({ product: app, database, openapi, ui });
  if (auth.roles.length && !auth.session) issues.push('Role-protected operations have no session auth contract to secure them');
  if (issues.length) throw new Error(`Contract consistency failed: ${issues.join(' | ')}`);
  return { product: app, architecture, design, database, openapi, auth, ui, acceptance: app.acceptanceCriteria };
}

export function databaseContract(app: AppSpec, architecture: ArchitectureSpec): DatabaseContract {
  const engine = architecture.database.value;
  const tables = app.entities.map(entity => {
    const name = entity.plural.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
    const columns: DatabaseContract['tables'][number]['columns'] = [identifierColumn(entity)];
    if (entity.name === 'Task' && app.entities.some(item => item.name === 'Project')) {
      columns.push({ name: 'project_id', type: 'bigint', nullable: false, references: 'projects.id' });
    }
    if (entity.name === 'Assignment') {
      columns.push({ name: 'task_id', type: 'bigint', nullable: false, references: 'tasks.id' });
      columns.push({ name: 'user_id', type: 'bigint', nullable: false, references: 'users.id' });
    }
    if (entity.name === 'User') {
      columns.push({ name: 'role', type: 'text', nullable: false });
      if (app.auth.required) columns.push({ name: 'password_hash', type: 'text', nullable: false });
    }
    columns.push({ name: 'name', type: 'text', nullable: entity.name === 'Assignment' });
    const checks = entity.name === 'User' && app.roles.length ? [`role in (${app.roles.map(role => role.name).join(', ')})`] : [];
    const indexes = columns.filter(column => column.references).map(column => `index ${name}_${column.name}`);
    if (entity.name === 'User') indexes.push('unique users_name');
    const filtered = app.workflows.some(workflow => workflow.verb === 'filter' && entityForWorkflow(workflow, app.entities)?.name === entity.name);
    for (const field of entity.fields) {
      if (columns.some(column => column.name === field.name)) continue;
      if (field.type === 'enum' && field.enumValues?.length) {
        columns.push({ name: field.name, type: 'enum', nullable: !field.required, enumValues: [...field.enumValues], default: field.defaultValue });
        checks.push(`${field.name} in (${field.enumValues.map(value => `'${value}'`).join(', ')})`);
        if (filtered) indexes.push(`index ${name}_${field.name}`);
        continue;
      }
      if (field.relation) columns.push({ name: field.name, type: field.type === 'bigint' ? 'bigint' : 'text', nullable: !field.required, references: field.relation.column });
    }
    attachDeclaredEnums(columns, checks);
    return { name, columns, checks, indexes };
  });
  if (app.auth.required && tables.some(table => table.name === 'users')) {
    tables.push({
      name: 'auth_sessions',
      columns: [
        { name: 'token_hash', type: 'text', nullable: false, primaryKey: true, generation: 'client' },
        { name: 'user_id', type: 'bigint', nullable: false, references: 'users.id' },
        { name: 'expires_at', type: 'timestamptz', nullable: false },
      ],
      checks: [],
      indexes: ['index auth_sessions_user_id'],
    });
  }
  return { version: 2, engine, entities: app.entities.map(entity => entity.name), tables, migrationStrategy: 'forward-only sql migrations applied by the preview runtime' };
}

export function openApiContract(app: AppSpec, auth: AuthContract, database?: DatabaseContract): OpenApiContract {
  const session = auth.session ? [{ [auth.session.securityScheme]: [] }] : [];
  const guarded = (required: boolean): SecurityRequirement[] => (required ? session : []);
  const paths: OpenApiContract['paths'] = {
    '/health': { get: { operationId: 'health', security: [], responses: { '200': { description: 'Service is ready' } } } },
  };
  const schemas: Record<string, ContractSchema> = {};
  const creates = new Map<string, ContractSchema>();
  if (auth.session) {
    const login = { type: 'object', properties: { [auth.session.identityField]: { type: 'string' }, password: { type: 'string' } }, required: [auth.session.identityField, 'password'] } satisfies ContractSchema;
    const principal = { type: 'object', properties: { id: { type: 'integer', format: 'int64' }, [auth.session.identityField]: { type: 'string' }, role: { type: 'string', enum: auth.roles } }, required: ['id', auth.session.identityField, 'role'] } satisfies ContractSchema;
    schemas.LoginRequest = login;
    schemas.AuthPrincipal = principal;
    paths['/auth/login'] = { post: { operationId: 'login', security: [], requestBody: { required: true, content: { 'application/json': { schema: login } } }, responses: { '200': { description: 'Authenticated session', content: { 'application/json': { schema: principal } } }, '401': { description: 'Invalid credentials' } } } };
    paths['/auth/logout'] = { post: { operationId: 'logout', security: guarded(true), responses: { '204': { description: 'Session revoked' }, '401': { description: 'Unauthenticated' } } } };
    paths['/auth/me'] = { get: { operationId: 'me', security: guarded(true), responses: { '200': { description: 'Current principal', content: { 'application/json': { schema: principal } } }, '401': { description: 'Unauthenticated' } } } };
  }
  if (database) {
    for (const entity of app.entities) {
      const pair = entityApiSchemas(entity, database);
      if (!pair) continue;
      schemas[entity.name] = pair.response;
      schemas[`${entity.name}Create`] = pair.create;
      creates.set(entity.name, pair.create);
    }
  } else {
    for (const entity of app.entities) {
      const enums = entity.fields.filter(field => field.type === 'enum' && field.enumValues?.length);
      if (!enums.length) continue;
      schemas[entity.name] = {
        type: 'object',
        properties: Object.fromEntries(enums.map(field => [field.name, enumSchema(field)])),
        required: enums.filter(field => field.required).map(field => field.name),
      };
    }
  }
  if (schemas.Task && schemas.Assignment) {
    schemas.Task.properties = { ...schemas.Task.properties, assignment: schemas.Assignment };
  }
  for (const workflow of app.workflows) {
    const path = pathFor(workflow.verb, workflow.object);
    const method = /^(view|filter|list)$/.test(workflow.verb) ? 'get' : workflow.verb === 'change' || workflow.verb === 'update' ? 'patch' : 'post';
    const entity = entityForWorkflow(workflow, app.entities);
    const resultEntity = workflow.verb === 'assign'
      ? app.entities.find(item => item.name.toLowerCase() === 'assignment') ?? entity
      : entity;
    paths[path] ??= {};
    const operation: OpenApiOperation = {
      operationId: workflow.id,
      security: guarded(auth.roles.length > 0),
      responses: { '200': { description: workflow.label }, '401': { description: 'Unauthenticated' }, '403': { description: 'Forbidden' } },
    };
    if (workflow.verb === 'filter' && entity) {
      const parameters = filterParameters(entity, database);
      if (parameters.length) operation.parameters = parameters;
    }
    if (resultEntity && /^(create|add|assign)$/.test(workflow.verb)) {
      const created = creates.get(resultEntity.name) ?? null;
      const body = created && entity && resultEntity !== entity && path.includes('{id}') ? withoutPathReference(created, database, resultEntity, entity) : created;
      if (body) operation.requestBody = { required: Boolean(body.required?.length), content: { 'application/json': { schema: body } } };
    } else if (entity && /^(change|update|edit)$/.test(workflow.verb)) {
      const body = writeSchema(entity, workflow.verb, workflow.object);
      if (body) operation.requestBody = { required: body.required?.length ? true : false, content: { 'application/json': { schema: body } } };
    }
    const response = resultEntity ? schemas[resultEntity.name] : undefined;
    if (response) operation.responses['200'] = { description: workflow.label, content: { 'application/json': { schema: /^(filter|list)$/.test(workflow.verb) ? { type: 'array', items: response } : response } } };
    if (path === '/dashboard') {
      const properties: Record<string, ContractSchema> = {};
      for (const entity of app.entities.filter(item => item.name !== 'User' && item.name !== 'Assignment')) {
        properties[`total_${tableNameFor(entity)}`] = { type: 'integer' };
        for (const field of entity.fields.filter(item => item.name === 'status' && item.enumValues?.length)) {
          for (const value of field.enumValues ?? []) properties[value] = { type: 'integer' };
        }
      }
      const dashboard = { type: 'object', properties, required: Object.keys(properties) } satisfies ContractSchema;
      schemas.DashboardStats = dashboard;
      operation.responses['200'] = { description: workflow.label, content: { 'application/json': { schema: dashboard } } };
    }
    paths[path][method] = operation;
  }
  for (const workflow of app.workflows.filter(item => item.verb === 'create')) {
    const entity = entityForWorkflow(workflow, app.entities);
    if (!entity || !schemas[entity.name]) continue;
    const route = pathFor(workflow.verb, workflow.object);
    paths[route] ??= {};
    paths[route].get ??= { operationId: `list-${entity.plural.toLowerCase()}`, security: guarded(auth.roles.length > 0), responses: { '200': { description: `List ${entity.plural}`, content: { 'application/json': { schema: { type: 'array', items: schemas[entity.name] } } } }, '401': { description: 'Unauthenticated' } } };
  }
  if (auth.session && schemas.User && app.workflows.some(workflow => workflow.verb === 'assign')) {
    paths['/users'] ??= {};
    paths['/users'].get = { operationId: 'list-users-for-assignment', security: guarded(true), responses: { '200': { description: 'Assignable users', content: { 'application/json': { schema: { type: 'array', items: schemas.User } } } }, '401': { description: 'Unauthenticated' } } };
  }
  const securitySchemes = auth.session ? {
    [auth.session.securityScheme]: {
      type: 'apiKey' as const,
      in: 'cookie' as const,
      name: auth.session.cookieName,
      description: `Opaque session token set by POST /auth/login and checked against ${auth.session.storageTable}.`,
    },
  } : undefined;
  const components = Object.keys(schemas).length || securitySchemes ? { components: { schemas, ...(securitySchemes ? { securitySchemes } : {}) } } : {};
  return { openapi: '3.0.3', info: { title: app.identity.name, version: '2' }, paths, ...components };
}

export function authContract(app: AppSpec, architecture: ArchitectureSpec): AuthContract {
  const admin = app.roles.find(role => role.name === 'admin');
  const user = app.entities.find(entity => entity.name === 'User');
  const identityField = user ? 'name' : null;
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
    ...(app.auth.required && identityField ? { session: { identityField, credentialField: 'password' as const, hashAlgorithm: 'pbkdf2_sha256' as const, cookieName: 'deplai_session' as const, storageTable: 'auth_sessions' as const, securityScheme: SESSION_SECURITY_SCHEME } } : {}),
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
    fields: app.entities.flatMap(entity => entity.fields.filter(field => field.enumValues?.length).map(field => ({
      entity: entity.name,
      name: field.name,
      values: [...field.enumValues!],
      defaultValue: field.defaultValue,
      source: field.source,
      filters: app.workflows.some(workflow => workflow.verb === 'filter' && entityForWorkflow(workflow, app.entities)?.name === entity.name),
    }))),
  };
}

export function validateContractConsistency(input: { product: AppSpec; database: DatabaseContract; openapi: OpenApiContract; ui: UiContract }): string[] {
  const issues: string[] = [];
  for (const entity of input.product.entities) {
    for (const field of entity.fields) {
      if (!field.enumValues?.length) continue;
      const tableName = tableNameFor(entity);
      const column = input.database.tables.find(table => table.name === tableName)?.columns.find(item => item.name === field.name);
      if (!column) {
        issues.push(`AppSpec ${entity.name}.${field.name} is missing from DatabaseContract table ${tableName}`);
        continue;
      }
      if (!sameList(column.enumValues, field.enumValues)) {
        issues.push(`Database ${tableName}.${field.name} values ${(column.enumValues ?? []).join(', ')} disagree with AppSpec values ${field.enumValues.join(', ')}`);
      }
      if ((column.default ?? '') !== (field.defaultValue ?? '')) {
        issues.push(`Database ${tableName}.${field.name} default ${column.default ?? 'none'} disagrees with AppSpec default ${field.defaultValue ?? 'none'}`);
      }
    }
  }
  validateIdentifiers(issues, input);
  const schemas = input.openapi.components?.schemas ?? {};
  for (const [schemaName, schema] of Object.entries(schemas)) {
    const entity = entityForSchema(input.product.entities, schemaName);
    if (!entity) continue;
    const tableName = entity ? tableNameFor(entity) : `${schemaName.toLowerCase()}s`;
    for (const [prop, definition] of Object.entries(schema.properties ?? {})) {
      if (!definition.enum?.length) continue;
      compareApiEnum(issues, input.database, tableName, `${schemaName}.${prop}`, prop, definition);
    }
  }
  for (const [route, methods] of Object.entries(input.openapi.paths)) {
    const tableName = route.split('/').filter(Boolean)[0];
    if (!tableName) continue;
    for (const [method, operation] of Object.entries(methods)) {
      if (method === 'parameters') continue;
      for (const parameter of operation.parameters ?? []) {
        if (!parameter.schema.enum?.length) continue;
        compareApiEnum(issues, input.database, tableName, `${method.toUpperCase()} ${route} parameter ${parameter.name}`, parameter.name, parameter.schema);
      }
      const body = operation.requestBody?.content['application/json']?.schema;
      for (const [prop, definition] of Object.entries(body?.properties ?? {})) {
        if (!definition.enum?.length) continue;
        compareApiEnum(issues, input.database, tableName, `${method.toUpperCase()} ${route} body ${prop}`, prop, definition);
      }
    }
  }
  for (const field of input.ui.fields) {
    const entity = input.product.entities.find(item => item.name === field.entity);
    const tableName = entity ? tableNameFor(entity) : field.entity.toLowerCase();
    const column = input.database.tables.find(table => table.name === tableName)?.columns.find(item => item.name === field.name);
    if (!column) {
      issues.push(`UI ${field.entity}.${field.name} has no DatabaseContract column`);
      continue;
    }
    if (!sameList(column.enumValues, field.values)) {
      issues.push(`UI ${field.entity}.${field.name} values ${field.values.join(', ')} disagree with database values ${(column.enumValues ?? []).join(', ')}`);
    }
    if (field.filters) {
      const parameter = input.openapi.paths[`/${tableName}`]?.get?.parameters?.find(item => item.name === field.name);
      if (!parameter?.schema.enum || !sameList(parameter.schema.enum, field.values)) {
        issues.push(`UI filter ${field.entity}.${field.name} is missing from the API filter contract`);
      }
    }
  }
  return issues;
}

export function renderPostgresSchema(database: DatabaseContract): string {
  const tables = orderedTables(database.tables);
  const statements = tables.map(table => {
    const columns = table.columns.map(column => renderColumn(column));
    const inline = new Set(table.columns.filter(column => column.enumValues?.length).map(column => column.name));
    const checks = table.checks.filter(check => !inline.has(check.split(/\s+/)[0] ?? '')).map(check => renderCheck(check));
    return `CREATE TABLE ${quoteIdent(table.name)} (\n  ${[...columns, ...checks].join(',\n  ')}\n);`;
  });
  const indexes = tables.flatMap(table => table.indexes.map(index => renderIndex(table.name, index)).filter((line): line is string => Boolean(line)));
  return [...statements, ...indexes].join('\n\n') + '\n';
}

function identifierColumn(entity: AppSpec['entities'][number]): DatabaseColumn {
  const explicit = entity.fields.find(field => field.name === 'id' && (field.source === 'user-explicit' || field.source === 'user-clarified' || field.source === 'repository-existing'));
  if (explicit) {
    return {
      name: 'id',
      type: explicit.type === 'bigint' ? 'bigint' : 'text',
      nullable: false,
      primaryKey: true,
      generation: 'client',
      source: explicit.source,
      ...(explicit.enumValues?.length ? { enumValues: [...explicit.enumValues] } : {}),
    };
  }
  return { name: 'id', type: 'bigint', nullable: false, primaryKey: true, generation: 'identity', source: 'approved-default' };
}

function attachDeclaredEnums(columns: DatabaseColumn[], checks: string[]): void {
  for (const check of checks) {
    const match = /^([a-z_][a-z0-9_]*)\s+in\s*\(([^)]*)\)$/i.exec(check.trim());
    if (!match) continue;
    const column = columns.find(item => item.name === match[1]);
    if (!column || column.enumValues?.length) continue;
    const values = match[2].split(',').map(value => value.trim().replace(/^['"]|['"]$/g, '')).filter(value => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(value));
    if (values.length < 2) continue;
    column.type = 'enum';
    column.enumValues = values;
  }
}

function entityApiSchemas(entity: AppSpec['entities'][number], database: DatabaseContract): { response: ContractSchema; create: ContractSchema } | null {
  const table = database.tables.find(item => item.name === tableNameFor(entity));
  if (!table) return null;
  const responseProperties: Record<string, ContractSchema> = {};
  const createProperties: Record<string, ContractSchema> = {};
  const responseRequired: string[] = [];
  const createRequired: string[] = [];
  for (const column of table.columns) {
    if (column.name === 'password_hash') continue;
    const schema = columnSchema(column);
    responseProperties[column.name] = schema;
    if (!column.nullable || column.primaryKey) responseRequired.push(column.name);
    if (column.generation === 'identity') continue;
    createProperties[column.name] = schema;
    if (!column.nullable && !column.default) createRequired.push(column.name);
  }
  return {
    response: { type: 'object', properties: responseProperties, ...(responseRequired.length ? { required: responseRequired } : {}) },
    create: { type: 'object', properties: createProperties, ...(createRequired.length ? { required: createRequired } : {}) },
  };
}

function columnSchema(column: DatabaseColumn): ContractSchema {
  if (column.enumValues?.length) return { type: 'string', enum: [...column.enumValues], ...(column.default ? { default: column.default } : {}) };
  if (/^(bigint|integer|int|smallint)$/i.test(column.type)) return { type: 'integer', format: 'int64' };
  if (column.type === 'boolean') return { type: 'boolean' };
  return { type: 'string' };
}

function entityForSchema(entities: AppSpec['entities'], schemaName: string): AppSpec['entities'][number] | undefined {
  const direct = entities.find(item => item.name === schemaName);
  if (direct) return direct;
  if (!schemaName.endsWith('Create')) return undefined;
  return entities.find(item => item.name === schemaName.slice(0, -'Create'.length));
}

function validateIdentifiers(issues: string[], input: { product: AppSpec; database: DatabaseContract; openapi: OpenApiContract }): void {
  for (const table of input.database.tables) {
    const key = table.columns.find(column => column.primaryKey);
    if (!key) continue;
    const entity = input.product.entities.find(item => tableNameFor(item) === table.name);
    if (!entity) continue;
    const label = `${table.name}.${key.name}`;
    const creates = createSchemas(input.openapi, entity.name, table.name);
    const response = input.openapi.components?.schemas[entity.name];
    const includes = (schema: ContractSchema) => Boolean(schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, key.name));
    const requires = (schema: ContractSchema) => Boolean(schema.required?.includes(key.name));
    if (key.generation === 'identity') {
      if (creates.some(schema => includes(schema) || requires(schema))) {
        issues.push(`Create API includes ${label} while the database contract declares generation identity`);
      }
      if (response && !includes(response)) issues.push(`Response schema ${entity.name} omits database-generated ${label}`);
    } else if (key.generation === 'client') {
      if (creates.some(schema => !includes(schema) || !requires(schema))) issues.push(`Create API omits client-supplied ${label}`);
    } else if (!key.default && creates.length && creates.every(schema => !includes(schema))) {
      issues.push(`Database ${label} has no identifier generator while the create API omits it and expects a database-generated key`);
    }
  }
}

function createSchemas(openapi: OpenApiContract, entityName: string, tableName: string): ContractSchema[] {
  const found: ContractSchema[] = [];
  const named = openapi.components?.schemas[`${entityName}Create`];
  if (named) found.push(named);
  const posted = openapi.paths[`/${tableName}`]?.post?.requestBody?.content['application/json']?.schema;
  if (posted && posted !== named) found.push(posted);
  return found;
}

function enumSchema(field: EntityField): ContractSchema {
  return { type: 'string', enum: field.enumValues ? [...field.enumValues] : undefined, ...(field.defaultValue ? { default: field.defaultValue } : {}) };
}

function filterParameters(entity: AppSpec['entities'][number], database: DatabaseContract | undefined): OpenApiParameter[] {
  const table = database?.tables.find(item => item.name === tableNameFor(entity));
  const parameters: OpenApiParameter[] = [];
  for (const field of entity.fields) {
    if (!field.enumValues?.length) continue;
    parameters.push({ name: field.name, in: 'query', required: false, schema: { type: 'string', enum: [...field.enumValues] } });
  }
  for (const column of table?.columns ?? []) {
    if (!column.references || parameters.some(parameter => parameter.name === column.name)) continue;
    parameters.push({ name: column.name, in: 'query', required: false, schema: columnSchema(column) });
  }
  return parameters;
}

function writeSchema(entity: AppSpec['entities'][number], verb: string, object: string): ContractSchema | null {
  const enums = entity.fields.filter(field => field.type === 'enum' && field.enumValues?.length);
  if (!enums.length) return null;
  const stateChange = /^(change|update|edit)$/.test(verb) && /\b(status|state)s?\b/.test(object);
  const fields = stateChange ? enums.filter(field => /\b(status|state)s?\b/.test(object) && field.name === 'status') : enums;
  if (!fields.length) return null;
  return {
    type: 'object',
    properties: Object.fromEntries(fields.map(field => [field.name, enumSchema(field)])),
    required: stateChange ? fields.map(field => field.name) : [],
  };
}

function compareApiEnum(issues: string[], database: DatabaseContract, tableName: string | undefined, label: string, columnName: string, schema: ContractSchema): void {
  const column = tableName ? database.tables.find(table => table.name === tableName)?.columns.find(item => item.name === columnName) : undefined;
  if (!column) {
    issues.push(`API references ${label} but DatabaseContract has no ${tableName ?? 'table'}.${columnName}`);
    return;
  }
  if (!sameList(column.enumValues, schema.enum)) {
    issues.push(`Database ${tableName}.${columnName} values ${(column.enumValues ?? []).join(', ')} disagree with API values ${(schema.enum ?? []).join(', ')}`);
  }
  if (schema.default && column.default && schema.default !== column.default) {
    issues.push(`Database ${tableName}.${columnName} default ${column.default} disagrees with API default ${schema.default}`);
  }
}

/** A nested action route such as /tasks/{id}/assignment already names its parent, so the body must not repeat that foreign key. */
function withoutPathReference(body: ContractSchema, database: DatabaseContract | undefined, child: { plural: string }, parent: { plural: string }): ContractSchema {
  const table = database?.tables.find(item => item.name === tableNameFor(child));
  const target = `${tableNameFor(parent)}.id`;
  const dropped = new Set((table?.columns ?? []).filter(column => column.references === target).map(column => column.name));
  if (!dropped.size || !body.properties) return body;
  return {
    ...body,
    properties: Object.fromEntries(Object.entries(body.properties).filter(([name]) => !dropped.has(name))),
    required: body.required?.filter(name => !dropped.has(name)),
  };
}

function tableNameFor(entity: { plural: string }): string {
  return entity.plural.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
}

function sameList(left: string[] | undefined, right: string[] | undefined): boolean {
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function orderedTables(tables: DatabaseContract['tables']): DatabaseContract['tables'] {
  const pending = [...tables];
  const done: DatabaseContract['tables'] = [];
  const names = new Set(pending.map(table => table.name));
  while (pending.length) {
    const ready = pending.findIndex(table => table.columns.every(column => {
      const target = column.references?.split('.')[0];
      return !target || !names.has(target) || done.some(item => item.name === target);
    }));
    const [next] = pending.splice(ready === -1 ? 0 : ready, 1);
    done.push(next);
  }
  return done;
}

function renderColumn(column: DatabaseColumn): string {
  const type = column.type === 'enum' ? 'text' : column.type;
  const parts = [`${quoteIdent(column.name)} ${type}`];
  if (column.generation === 'identity') parts.push('GENERATED BY DEFAULT AS IDENTITY');
  if (column.primaryKey) parts.push('PRIMARY KEY');
  if (!column.nullable && column.generation !== 'identity') parts.push('NOT NULL');
  if (column.unique) parts.push('UNIQUE');
  if (column.default && column.generation !== 'identity') parts.push(`DEFAULT ${quoteLiteral(column.default)}`);
  const reference = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)$/i.exec(column.references ?? '');
  if (reference) parts.push(`REFERENCES ${quoteIdent(reference[1])} (${quoteIdent(reference[2])})`);
  if (column.enumValues?.length) parts.push(`CHECK (${quoteIdent(column.name)} IN (${column.enumValues.map(value => quoteLiteral(value)).join(', ')}))`);
  return parts.join(' ');
}

function renderCheck(check: string): string {
  const match = /^([a-z_][a-z0-9_]*)\s+in\s*\(([^)]*)\)$/i.exec(check.trim());
  if (!match) return `CHECK (${check})`;
  const values = match[2].split(',').map(value => value.trim().replace(/^['"]|['"]$/g, '')).filter(value => /^[a-zA-Z0-9_]+$/.test(value));
  return `CHECK (${quoteIdent(match[1])} IN (${values.map(value => quoteLiteral(value)).join(', ')}))`;
}

function renderIndex(table: string, index: string): string | null {
  const unique = /^unique\s+(\S+)$/i.exec(index);
  const plain = /^index\s+(\S+)$/i.exec(index);
  const name = unique?.[1] ?? plain?.[1];
  if (!name) return null;
  const prefix = `${table}_`;
  if (!name.toLowerCase().startsWith(prefix)) return null;
  const column = name.slice(prefix.length);
  if (!/^[a-z_][a-z0-9_]*$/i.test(column)) return null;
  return `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${quoteIdent(name)} ON ${quoteIdent(table)} (${quoteIdent(column)});`;
}

function quoteIdent(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) throw new Error(`Unsafe SQL identifier ${value}`);
  return value;
}

function quoteLiteral(value: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(value)) throw new Error(`Unsafe SQL literal ${value}`);
  return `'${value}'`;
}

function pathFor(verb: string, object: string): string {
  if (/\bdashboard\b/.test(object)) return '/dashboard';
  const named = workflowEntityName({ id: '', verb, object, label: '' });
  const noun = (named ?? object.replace(/\b(status|state|dashboard|simple)\b/g, '').trim().split(/\s+/).filter(Boolean).pop() ?? object.split(/\s+/)[0]).toLowerCase();
  const resource = noun.endsWith('s') ? noun : `${noun}s`;
  if (verb === 'assign') return `/${resource}/{id}/assignment`;
  if (verb === 'change' || verb === 'update') return `/${resource}/{id}`;
  return `/${resource}`;
}
