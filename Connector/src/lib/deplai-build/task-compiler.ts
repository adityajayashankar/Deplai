import type { ArchitectureArtifact } from './architect';
import { compileAppSpec, type AppSpec } from './app-spec';
import { compileArchitecture, publishArchitecture, type ArchitectureSpec } from './architecture-spec';
import { compileContracts, renderPostgresSchema, type ContractBundle } from './contract-compiler';
import { compileDesignSpec, type DesignSpec } from './design-spec';
import { resolveTaskSkills } from './skill-resolution';
import { assertKnownSkills } from './agent-context';
import { assertTaskGraph, type BuildTask } from './task-graph';
import { compileVerificationPlan, type VerificationPlan } from './verification-plan';

export type ImplementationPlan = {
  app: AppSpec;
  architecture: ArchitectureSpec;
  design: DesignSpec;
  contracts: ContractBundle;
  verification: VerificationPlan;
  artifact: ArchitectureArtifact | null;
  tasks: BuildTask[];
  blocked: string | null;
};

const RECOVERABLE = ['AGENT_NON_PROGRESS', 'VERIFICATION_FAILED', 'ITERATION_LIMIT'];

export function taskRecoveryDecision(code: string, attempt: number, maxAttempts = 1): 'retry' | 'fail' {
  if (attempt < maxAttempts && RECOVERABLE.includes(code)) return 'retry';
  return 'fail';
}

export function compileImplementationPlan(app: AppSpec): ImplementationPlan {
  const architecture = compileArchitecture(app);
  const design = compileDesignSpec(app, architecture);
  const contracts = compileContracts(app, architecture, design);
  const verification = compileVerificationPlan(contracts);
  if (architecture.blocked) {
    return { app, architecture, design, contracts, verification, artifact: null, tasks: [], blocked: `${architecture.blocked.code}: ${architecture.blocked.message}` };
  }
  const published = publishArchitecture(app, architecture);
  const tasks = implementationTasks(app, published.architecture, contracts);
  return { app, architecture, design, contracts, verification, artifact: published.architecture, tasks, blocked: null };
}

export function compileImplementationPlanFromRequest(request: string, constraints: string[] = []): ImplementationPlan {
  return compileImplementationPlan(compileAppSpec({ request, constraints }));
}

export function specialistBriefing(task: BuildTask, plan: ImplementationPlan): string {
  const lines = [
    `Product type: ${plan.app.productType}`,
    `Audience: ${plan.app.audience.join(', ')}`,
    `Locked frontend: ${plan.architecture.frontend.value ?? 'unspecified'} (${plan.architecture.frontend.source}, locked=${plan.architecture.frontend.locked})`,
    `Locked backend: ${plan.architecture.backend.value ?? 'unspecified'} (${plan.architecture.backend.source}, locked=${plan.architecture.backend.locked})`,
    `Locked database: ${plan.architecture.database.value ?? 'unspecified'} (${plan.architecture.database.source}, locked=${plan.architecture.database.locked})`,
    'Do not replace a locked technology.',
    `Workflows: ${plan.app.workflows.map(item => item.label).join('; ') || 'none'}`,
    `Acceptance: ${task.acceptance_criteria.join(' | ')}`,
  ];
  const contracts = task.required_contracts ?? [];
  if (contracts.length && task.specialist === 'backend-engineer') {
    lines.push(`Write the expected API files on the first editing turn. These contracts are already summarized here; do not read them before that write: ${contracts.join(', ')}`);
    lines.push(apiWriteBriefing(plan.contracts));
  } else if (contracts.length && task.specialist === 'frontend-engineer') {
    lines.push('Write apps/web/app/page.tsx on the first editing turn. Build the actual login and workflow page before package setup or further contract reads. The contract shapes are summarized below; read the full files only after the first page edit if needed.');
    lines.push(apiWriteBriefing(plan.contracts));
  } else if (contracts.length) lines.push(`Read these contracts before writing: ${contracts.join(', ')}`);
  const stateLine = persistedStateLine(plan.app);
  if (stateLine && (task.specialist === 'backend-engineer' || task.specialist === 'database-architect' || task.specialist === 'frontend-engineer')) {
    lines.push(stateLine);
  }
  if (task.specialist === 'frontend-engineer') {
    if (plan.architecture.frontend.value === 'nextjs') {
      lines.push('Write apps/web/app/page.tsx first, then apps/web/app/layout.tsx and apps/web/package.json. Next App Router requires a root layout with html and body. A static apps/web/index.html does not satisfy this application.');
    }
    lines.push(`Design layout: ${plan.design.layoutSystem}`);
    lines.push(`Design surfaces: ${plan.design.surfaceSystem}`);
    lines.push(`Components: ${plan.design.componentLanguage.join(', ')}`);
    lines.push(`Navigation: ${plan.design.navigation.join(', ')}`);
    lines.push(`Typography: ${plan.design.typography.scale.join(', ')}`);
    lines.push(`Empty state: ${plan.design.states.empty}`);
    lines.push(`Loading state: ${plan.design.states.loading}`);
    lines.push(`Error state: ${plan.design.states.error}`);
    lines.push('Use the DesignSpec and the OpenAPI paths. Do not invent routes or substitute a marketing brochure.');
    lines.push('Use relative /backend API requests through the preview origin, with credentials included. Do not call localhost:8000 from browser code. Match request and response field names in api.openapi.json exactly; for example, a Task contract with name must use name, not title. Do not swallow failed API reads as empty arrays.');
    if (plan.contracts.auth.session) lines.push(`Show a labeled ${plan.contracts.auth.session.identityField} and password sign-in form before protected content. POST /backend/auth/login with credentials included; use /backend/auth/me to restore the session after reload. Never send a client-chosen user ID or role header. Show the role after successful authentication and provide logout.`);
    lines.push('Browser acceptance uses accessible labels: Project name, Task name, Task Project selector, task-row, task assignment selector, row status selector, status filter, and Dashboard action. Use a select for assignment, never window.prompt. GET /backend/users supplies assignable identities. The create buttons are named Create project and Create task. Render live dashboard counts with data-testid dashboard-<response-key>.');
    lines.push('Give each workflow target a visible accessible name and a stable data-testid derived from the entity name. Do not make acceptance depend on CSS classes.');
    lines.push('On a failed submit, set a named error and leave the typed field values in place. Call setValues({}) only after await onSubmit(values) succeeds.');
    lines.push('The control plane verifies form behavior in the running browser. Generated source-string tests are optional.');
  }
  if (task.specialist === 'backend-engineer' || task.specialist === 'auth-rbac-engineer') {
    lines.push(`API style: ${plan.architecture.apiStyle}`);
    lines.push(`Tables: ${plan.contracts.database.tables.map(table => table.name).join(', ') || 'none'}`);
    lines.push(`OpenAPI paths: ${Object.keys(plan.contracts.openapi.paths).join(', ') || 'none'}`);
    lines.push(`Auth roles: ${plan.contracts.auth.roles.join(', ') || 'none'}`);
    if (plan.contracts.openapi.components?.schemas.Task?.properties?.assignment) lines.push('GET /tasks must include the current persisted assignment for each task in Task.assignment, with its user_id, so the assignee selector remains correct after reload. POST /tasks/{id}/assignment must persist the selection. A successful POST alone does not prove the read path.');
  }
  if (task.specialist === 'backend-engineer' || task.specialist === 'database-architect') {
    lines.push(identifierBriefing(plan.contracts.database, /postgres/i.test(plan.architecture.database.value ?? '')));
  }
  if ((task.specialist === 'backend-engineer' || task.specialist === 'database-architect') && /postgres/i.test(plan.architecture.database.value ?? '')) {
    lines.push('PostgreSQL is required production persistence.');
    lines.push('Do not implement a production fallback that allows the application to appear successful without PostgreSQL.');
    lines.push('Production code reads DATABASE_URL only. Tests read TEST_DATABASE_URL only. TEST_DATABASE_URL is an isolated database, not the runtime database.');
    lines.push('Do not read DATABASE_URL_TEST or any other database variable name.');
    lines.push('Deplai verifies schema and application writes against isolated PostgreSQL. Generated pytest is optional.');
    lines.push('Production startup must fail clearly when DATABASE_URL is absent instead of switching to an in-memory database.');
    lines.push('The PostgreSQL API check builds each mutating request from the live OpenAPI schema: example, then default, then enum, then a deterministic value, including required parameters and declared header parameters. That request must insert a row. Validate database-bound strings, including login identity, so malformed input such as NUL gets a 4xx response instead of a PostgreSQL exception and HTTP 500.');
    if (task.specialist === 'backend-engineer') {
      lines.push('Before those requests, the check inserts one verification user into the isolated database from the auth and database contracts, with a contract role. The auth dependency must reject an identity that is not in the database with 401 or 403. The auth specialist will wire durable cookie sessions after the initial API implementation.');
      lines.push('When a header, query parameter, or body field accepts only a finite set of values, such as roles or statuses, declare it with typing.Literal or an Enum so the live OpenAPI publishes the enum. Do not accept a plain str and reject other values inside the handler.');
    lines.push('Production get_db reads DATABASE_URL and must still fail when that variable is absent. Keep 401 for an unknown identity. Commit every successful write before the HTTP response is sent: the browser immediately reads created projects, tasks, assignments, statuses, and sessions after a 2xx. A yield dependency that commits only after sending the response creates a visibility race.');
    }
  }
  if (task.specialist === 'backend-engineer' && plan.architecture.backend.value === 'fastapi') {
    lines.push('Write apps/api/requirements.txt. A FastAPI service is not implementation-complete without that dependency manifest.');
    if (plan.contracts.auth.session) lines.push('Implement the OpenAPI /auth/login, /auth/logout, /auth/me, and /users routes. Never return password_hash in API responses. The /users list is for task assignment. The auth specialist will integrate its session code into apps/api/main.py. Protected routes must use the resulting session dependency before final acceptance.');
  }
  if (task.specialist === 'auth-rbac-engineer' && plan.contracts.auth.session) {
    const session = plan.contracts.auth.session;
    lines.push(`Edit apps/api/main.py as the first source change. The authenticated API behavior is owned there; a standalone apps/auth/auth.py does not pass verification unless the API imports and uses it. Identity field ${session.identityField}; users.password_hash stores pbkdf2_sha256$260000$<padded URL-safe Base64 salt>$<padded URL-safe Base64 derived key>. To verify, split on "$", decode the salt and key fields with base64.urlsafe_b64decode, and compare secrets.compare_digest(hashlib.pbkdf2_hmac('sha256', password.encode(), decoded_salt, 260000, dklen=32), decoded_key). The salt is the decoded bytes, never the Base64 text encoded again. To hash, use secrets.token_bytes(16) and store both fields with base64.urlsafe_b64encode. Never store plaintext credentials.`);
    lines.push(`On login, validate password against users, create an opaque random session token, store its SHA-256 hex hash in auth_sessions with user_id and expires_at, commit that insert before returning HTTP 200, and set HttpOnly SameSite=Lax cookie ${session.cookieName}. On every protected request, hash the cookie token, query auth_sessions joined to users, check expiry, and derive role only from PostgreSQL. Logout deletes and commits that session row before returning 204 and clears the cookie. Session rows must survive API restarts. Do not accept X-User-Id or caller-supplied role as authentication.`);
    lines.push('Set the cookie Secure flag from the request scheme: take request: Request in the login route and pass secure=(request.url.scheme == "https") to set_cookie and delete_cookie. HTTPS deployments, including a TLS proxy with uvicorn --proxy-headers, get Secure cookies; the isolated HTTP preview and verifier client must receive the cookie back. Do not gate the flag on an environment variable. Make /auth/me return the authenticated user id, name, and role. On a missing, expired, or unknown cookie return 401; denied permissions return 403. Wire every protected route through this dependency, including /users. Add protected GET /projects for the project list, and return HTTP 204 for POST /auth/logout. Add required imports and dependencies to the API package so FastAPI startup works.');
    lines.push(`The live OpenAPI must publish the contracted security scheme ${session.securityScheme}: an apiKey in cookie ${session.cookieName}. Import Security from fastapi (from fastapi import Security); import APIKeyCookie from fastapi.security (from fastapi.security import APIKeyCookie). Declare session_cookie = APIKeyCookie(name="${session.cookieName}", auto_error=False) and read the token in the session dependency with Security(session_cookie), raising 401 yourself when it is missing. Every protected operation then lists that requirement. Keep /health and /auth/login free of it.`);
    lines.push('Reject NUL in login identity and other database-bound user text with HTTP 422 before PostgreSQL. With Pydantic v2, import field_validator from pydantic and use @field_validator("name") on a class method; Field.field_validator and BaseModel.field_validator do not exist. The deterministic auth probe sends a NUL identity and requires a 4xx, never 500.');
  }
  if (task.specialist === 'database-architect') {
    lines.push(`Entities: ${plan.contracts.database.entities.join(', ') || 'none'}`);
    lines.push(`Migration: ${plan.contracts.database.migrationStrategy}`);
    lines.push('Write database/schema.sql from this contracted PostgreSQL. Include every column, default, and CHECK. Do not add a state column the contract omits, and do not omit a state column the contract includes.');
    lines.push(renderPostgresSchema(plan.contracts.database));
  }
  return lines.join('\n');
}

function implementationTasks(app: AppSpec, architecture: ArchitectureArtifact, contracts: ContractBundle): BuildTask[] {
  const python = /fastapi|django|flask/i.test(architecture.components.backend.technology ?? '');
  const next = /next/i.test(architecture.components.frontend.technology ?? '');
  const postgres = /postgres/i.test(architecture.components.database.technology ?? '');
  const acceptance = app.acceptanceCriteria.map(item => item.id);
  const relevant = (pattern: RegExp) => {
    const picked = acceptance.filter(id => pattern.test(id));
    return picked.length ? picked : acceptance.slice(0, 4);
  };
  const tasks: BuildTask[] = [];
  const add = (task: Omit<BuildTask, 'checkpoint_required' | 'required_skills' | 'required_tools'> & { required_tools?: string[] }) => {
    const required_skills = assertKnownSkills(resolveTaskSkills(architecture, task));
    tasks.push({
      ...task,
      checkpoint_required: true,
      required_skills,
      required_tools: task.required_tools ?? ['read', 'edit'],
      recovery: { maxAttempts: 1, recoverable: [...RECOVERABLE] },
    });
  };
  if (architecture.components.database.selected) {
    add({
      id: 'task-database',
      title: 'Create the database schema',
      objective: `Persist ${contracts.database.entities.join(', ') || 'the product records'} with keys, foreign keys, and constraints from the database contract.`,
      specialist: 'database-architect',
      dependencies: [],
      input_artifacts: ['.deplai/contracts/product.json', '.deplai/contracts/database.json'],
      read_paths: ['.deplai/contracts', 'database'],
      write_paths: ['database'],
      expected_artifacts: ['database/schema.sql'],
      acceptance_criteria: relevant(/PERSIST|CREATE|PROJECT|TASK/),
      verification_commands: [['postgres-schema', 'database/schema.sql']],
      verification_plan: ['Ephemeral PostgreSQL migration, constraints, and a sample write'],
      rollback_boundary: 'database/schema.sql',
      parallel: true,
      runtime_changes: [],
      required_contracts: ['.deplai/contracts/database.json'],
      output_contracts: ['.deplai/contracts/database.json'],
      complexity: 'large',
    });
  }
  if (architecture.components.backend.selected || architecture.components.database.selected) {
    add({
      id: 'task-backend',
      title: python ? 'Implement the FastAPI service' : 'Implement the API',
      objective: python
        ? 'Implement the FastAPI routes from the OpenAPI contract against the finalized database contract. Persist records through the locked database and enforce authentication. Include apps/api/requirements.txt.'
        : 'Expose the product actions after the shared schema is final.',
      specialist: 'backend-engineer',
      dependencies: architecture.components.database.selected ? ['task-database'] : [],
      input_artifacts: ['.deplai/contracts/database.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
      read_paths: ['.deplai/contracts', 'database', 'apps/api'],
      write_paths: ['apps/api'],
      expected_artifacts: python ? ['apps/api/requirements.txt', 'apps/api/main.py'] : ['apps/api/route.ts'],
      acceptance_criteria: relevant(/CREATE|FILTER|PERSIST|AUTH|STATUS|ASSIGN/),
      verification_commands: python ? [
        ['python', '-m', 'py_compile', 'apps/api/main.py'],
        ['python-static', 'apps/api'],
        ['openapi-check', '.deplai/contracts/api.openapi.json', 'apps/api'],
        ...(postgres && !contracts.auth.session ? [['postgres-api', 'apps/api', 'database/schema.sql'] as string[]] : []),
      ] : [['node', '--test']],
      verification_plan: python ? ['Python compile', 'Dependency integrity and Ruff correctness checks', 'OpenAPI contract check', ...(postgres && !contracts.auth.session ? ['PostgreSQL-backed API persistence check'] : [])] : ['Node test'],
      rollback_boundary: 'apps/api',
      parallel: false,
      runtime_changes: [],
      required_contracts: ['.deplai/contracts/database.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
      output_contracts: ['.deplai/contracts/api.openapi.json'],
      complexity: 'large',
    });
  }
  if (architecture.components.auth_rbac.selected) {
    add({
      id: 'task-auth',
      title: 'Enforce roles and permissions',
      objective: `Edit apps/api/main.py to enforce ${contracts.auth.roles.join(' and ') || 'the approved roles'} through durable database-backed session cookies. Do not accept caller-chosen user IDs or roles. Do not invent an invite flow unless the contract lists one.`,
      specialist: 'auth-rbac-engineer',
      dependencies: tasks.some(task => task.id === 'task-backend') ? ['task-backend'] : [],
      input_artifacts: ['.deplai/contracts/auth.json', '.deplai/contracts/database.json'],
      read_paths: ['.deplai/contracts', 'database', 'apps/auth', 'apps/api'],
      write_paths: python ? ['apps/auth', 'apps/api'] : ['apps/auth'],
      expected_artifacts: python ? ['apps/api/main.py'] : ['apps/auth/roles.ts'],
      acceptance_criteria: relevant(/AUTH|ROLE/),
      verification_commands: python ? [['python', '-m', 'py_compile', 'apps/api/main.py'], ['python-static', 'apps/api'], ['openapi-check', '.deplai/contracts/api.openapi.json', 'apps/api'], ...(postgres ? [['postgres-api', 'apps/api', 'database/schema.sql'] as string[]] : [])] : [['node', '--test']],
      verification_plan: ['Python compile and live API contract', ...(postgres ? ['PostgreSQL-backed authenticated API write'] : []), 'Role checks for protected routes'],
      rollback_boundary: python ? 'apps/api' : 'apps/auth',
      parallel: true,
      runtime_changes: [],
      required_contracts: ['.deplai/contracts/auth.json'],
      output_contracts: ['.deplai/contracts/auth.json'],
      complexity: python && contracts.auth.session ? 'large' : 'medium',
    });
  }
  const frontendDeps = [
    ...(tasks.some(task => task.id === 'task-backend') ? ['task-backend'] : []),
    ...(tasks.some(task => task.id === 'task-auth') ? ['task-auth'] : []),
  ];
  add({
    id: 'task-frontend',
    title: 'Build the application interface',
    objective: next
      ? 'Write apps/web/app/page.tsx first: implement Next.js login, project, task, assignment, status, filter, and dashboard flows against the OpenAPI and auth contracts. Then add apps/web/package.json and loading, empty, and error states.'
      : 'Implement the design specification pages against the OpenAPI and auth contracts. Include loading, empty, and error states.',
    specialist: 'frontend-engineer',
    dependencies: frontendDeps,
    input_artifacts: ['.deplai/contracts/design.json', '.deplai/contracts/ui.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
    read_paths: ['.deplai/contracts', 'apps/web'],
    write_paths: ['apps/web'],
    expected_artifacts: next ? ['apps/web/app/page.tsx', 'apps/web/app/layout.tsx', 'apps/web/package.json'] : ['apps/web/page.tsx'],
    acceptance_criteria: relevant(/DASHBOARD|RESPONSIVE|CREATE|FILTER|VIEW/),
    verification_commands: [],
    verification_plan: ['Typecheck and production build in the preview runtime', 'Compiled Playwright acceptance after runtime startup'],
    rollback_boundary: 'apps/web',
    parallel: false,
    runtime_changes: [],
    required_contracts: ['.deplai/contracts/design.json', '.deplai/contracts/ui.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
    output_contracts: ['.deplai/contracts/ui.json'],
    complexity: 'large',
  });
  // Integration, runtime, and browser acceptance are control-plane checks run
  // against the exact generated revision after these implementation tasks.
  assertTaskGraph(tasks);
  return tasks;
}

export function contractFiles(plan: ImplementationPlan): Record<string, string> {
  return {
    '.deplai/contracts/product.json': json(plan.app),
    '.deplai/contracts/architecture.json': json(plan.architecture),
    '.deplai/contracts/design.json': json(plan.design),
    '.deplai/contracts/database.json': json(plan.contracts.database),
    '.deplai/contracts/api.openapi.json': json(plan.contracts.openapi),
    '.deplai/contracts/auth.json': json(plan.contracts.auth),
    '.deplai/contracts/ui.json': json(plan.contracts.ui),
    '.deplai/contracts/acceptance.json': json(plan.contracts.acceptance),
  };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function apiWriteBriefing(contracts: ContractBundle): string {
  const schemas = contracts.openapi.components?.schemas ?? {};
  const shapes = Object.entries(schemas).slice(0, 16).map(([name, schema]) => {
    const props = Object.keys(schema.properties ?? {}).join(',') || 'none';
    const required = schema.required?.join(',') || 'none';
    return `${name}[${props}] required=${required}`;
  });
  const routes = Object.entries(contracts.openapi.paths).flatMap(([route, methods]) =>
    Object.keys(methods).filter(method => method !== 'parameters' && !method.startsWith('x-')).map(method => `${method.toUpperCase()} ${route}`),
  ).slice(0, 24);
  return `API shapes: ${shapes.join('; ') || 'none'}. Routes: ${routes.join(', ') || 'none'}. Create bodies omit database-owned ids. Responses include them. Implement these in the expected API files.`;
}

function identifierBriefing(database: ContractBundle['database'], postgres: boolean): string {
  const owned: string[] = [];
  const supplied: string[] = [];
  for (const table of database.tables) {
    for (const column of table.columns) {
      const label = `${table.name}.${column.name}`;
      if (column.generation === 'identity') owned.push(label);
      else if (column.generation === 'client' && column.primaryKey) supplied.push(label);
    }
  }
  const retrieval = postgres
    ? 'Create operations insert the other columns and read the generated key with INSERT ... RETURNING.'
    : 'Create operations insert the other columns and read the generated key from the database.';
  return `Identifier generation comes from the database contract. Database-owned keys (${owned.join(', ') || 'none'}) are not client input. ${retrieval} Do not allocate those keys in application code. Client-supplied keys (${supplied.join(', ') || 'none'}) are stored as provided. Create request schemas omit database-owned keys and response schemas include them. A child row stores the parent key returned by the parent insert.`;
}

function persistedStateLine(app: AppSpec): string | null {
  const fields = app.entities.flatMap(entity => entity.fields.filter(field => field.enumValues?.length).map(field =>
    `${entity.name}.${field.name} source=${field.source} allowed=${field.enumValues!.join('|')} default=${field.defaultValue ?? 'none'}`,
  ));
  if (!fields.length) return null;
  return `Authoritative persisted state: ${fields.join('; ')}. Use this domain exactly. Do not invent a different set of values.`;
}
