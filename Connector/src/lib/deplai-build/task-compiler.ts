import type { ArchitectureArtifact } from './architect';
import { compileAppSpec, type AppSpec } from './app-spec';
import { compileArchitecture, publishArchitecture, type ArchitectureSpec } from './architecture-spec';
import { compileContracts, type ContractBundle } from './contract-compiler';
import { compileDesignSpec, type DesignSpec } from './design-spec';
import { resolveTaskSkills } from './skill-resolution';
import { assertKnownSkills } from './agent-context';
import { assertTaskGraph, type BuildTask } from './task-graph';

export type ImplementationPlan = {
  app: AppSpec;
  architecture: ArchitectureSpec;
  design: DesignSpec;
  contracts: ContractBundle;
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
  if (architecture.blocked) {
    return { app, architecture, design, contracts, artifact: null, tasks: [], blocked: `${architecture.blocked.code}: ${architecture.blocked.message}` };
  }
  const published = publishArchitecture(app, architecture);
  const tasks = implementationTasks(app, published.architecture, contracts);
  return { app, architecture, design, contracts, artifact: published.architecture, tasks, blocked: null };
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
  if (contracts.length) lines.push(`Read these contracts before writing: ${contracts.join(', ')}`);
  if (task.specialist === 'frontend-engineer') {
    lines.push(`Design layout: ${plan.design.layoutSystem}`);
    lines.push(`Design surfaces: ${plan.design.surfaceSystem}`);
    lines.push(`Components: ${plan.design.componentLanguage.join(', ')}`);
    lines.push(`Navigation: ${plan.design.navigation.join(', ')}`);
    lines.push(`Typography: ${plan.design.typography.scale.join(', ')}`);
    lines.push(`Empty state: ${plan.design.states.empty}`);
    lines.push(`Loading state: ${plan.design.states.loading}`);
    lines.push(`Error state: ${plan.design.states.error}`);
    lines.push('Use the DesignSpec and the OpenAPI paths. Do not invent routes or substitute a marketing brochure.');
    lines.push('Give each workflow target a visible accessible name and a stable data-testid derived from the entity name. Do not make acceptance depend on CSS classes.');
  }
  if (task.specialist === 'backend-engineer' || task.specialist === 'auth-rbac-engineer') {
    lines.push(`API style: ${plan.architecture.apiStyle}`);
    lines.push(`Tables: ${plan.contracts.database.tables.map(table => table.name).join(', ') || 'none'}`);
  }
  if (task.specialist === 'database-architect') {
    lines.push(`Entities: ${plan.contracts.database.entities.join(', ') || 'none'}`);
    lines.push(`Migration: ${plan.contracts.database.migrationStrategy}`);
  }
  return lines.join('\n');
}

function implementationTasks(app: AppSpec, architecture: ArchitectureArtifact, contracts: ContractBundle): BuildTask[] {
  const python = /fastapi|django|flask/i.test(architecture.components.backend.technology ?? '');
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
      expected_artifacts: ['database/schema.sql', 'database/schema.test.js'],
      acceptance_criteria: relevant(/PERSIST|CREATE|PROJECT|TASK/),
      verification_commands: [['node', '--test', 'database/schema.test.js'], ['postgres-schema', 'database/schema.sql']],
      verification_plan: ['Static schema test', 'Ephemeral PostgreSQL migration, constraints, and a sample write'],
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
        ? 'Implement the FastAPI routes from the OpenAPI contract against the finalized database contract. Persist records and enforce authentication.'
        : 'Expose the product actions after the shared schema is final.',
      specialist: 'backend-engineer',
      dependencies: architecture.components.database.selected ? ['task-database'] : [],
      input_artifacts: ['.deplai/contracts/database.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
      read_paths: ['.deplai/contracts', 'database', 'apps/api'],
      write_paths: ['apps/api'],
      expected_artifacts: python ? ['apps/api/main.py', 'apps/api/test_api.py'] : ['apps/api/route.ts'],
      acceptance_criteria: relevant(/CREATE|FILTER|PERSIST|AUTH|STATUS|ASSIGN/),
      verification_commands: python ? [['python', '-m', 'pytest', 'apps/api']] : [['node', '--test']],
      verification_plan: python ? ['Python import', 'pytest with FastAPI TestClient', 'OpenAPI path check'] : ['Node test'],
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
      objective: `Enforce ${contracts.auth.roles.join(' and ') || 'the approved roles'} on the server using the auth contract. Do not invent an invite flow unless the contract lists one.`,
      specialist: 'auth-rbac-engineer',
      dependencies: architecture.components.database.selected ? ['task-database'] : [],
      input_artifacts: ['.deplai/contracts/auth.json', '.deplai/contracts/database.json'],
      read_paths: ['.deplai/contracts', 'database', 'apps/auth'],
      write_paths: ['apps/auth'],
      expected_artifacts: python ? ['apps/auth/auth.py'] : ['apps/auth/roles.ts'],
      acceptance_criteria: relevant(/AUTH|ROLE/),
      verification_commands: python ? [['python', '-m', 'py_compile', 'apps/auth/auth.py']] : [['node', '--test']],
      verification_plan: ['Role checks for protected routes'],
      rollback_boundary: 'apps/auth',
      parallel: true,
      runtime_changes: [],
      required_contracts: ['.deplai/contracts/auth.json'],
      output_contracts: ['.deplai/contracts/auth.json'],
      complexity: 'medium',
    });
  }
  const frontendDeps = [
    ...(tasks.some(task => task.id === 'task-backend') ? ['task-backend'] : []),
    ...(tasks.some(task => task.id === 'task-auth') ? ['task-auth'] : []),
  ];
  add({
    id: 'task-frontend',
    title: 'Build the application interface',
    objective: 'Implement the design specification pages against the OpenAPI and auth contracts. Include loading, empty, and error states.',
    specialist: 'frontend-engineer',
    dependencies: frontendDeps,
    input_artifacts: ['.deplai/contracts/design.json', '.deplai/contracts/ui.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
    read_paths: ['.deplai/contracts', 'apps/web'],
    write_paths: ['apps/web'],
    expected_artifacts: ['apps/web/page.tsx'],
    acceptance_criteria: relevant(/DASHBOARD|RESPONSIVE|CREATE|FILTER|VIEW/),
    verification_commands: [['node', '--test', 'apps/web/page.test.js']],
    verification_plan: ['Component test', 'Typecheck and production build in the preview runtime'],
    rollback_boundary: 'apps/web',
    parallel: false,
    runtime_changes: [],
    required_contracts: ['.deplai/contracts/design.json', '.deplai/contracts/ui.json', '.deplai/contracts/api.openapi.json', '.deplai/contracts/auth.json'],
    output_contracts: ['.deplai/contracts/ui.json'],
    complexity: 'large',
  });
  add({
    id: 'task-integration',
    title: 'Cover workflow acceptance',
    objective: 'Add API and UI checks for the application acceptance criteria.',
    specialist: 'test-engineer',
    dependencies: ['task-frontend', ...(tasks.some(task => task.id === 'task-backend') ? ['task-backend'] : [])],
    input_artifacts: ['.deplai/contracts/acceptance.json'],
    read_paths: ['apps', 'testing/integration'],
    write_paths: ['testing/integration'],
    expected_artifacts: ['testing/integration/accept.test.ts'],
    acceptance_criteria: acceptance,
    verification_commands: [['node', '--test', 'testing/integration/accept.test.ts']],
    verification_plan: ['Acceptance checks derived from the application specification'],
    rollback_boundary: 'testing/integration',
    parallel: false,
    runtime_changes: [],
    required_contracts: ['.deplai/contracts/acceptance.json'],
    output_contracts: [],
    complexity: 'medium',
  });
  add({
    id: 'task-preview',
    title: 'Prepare the preview runtime',
    objective: 'Record the service topology the isolated preview must run. Do not treat static HTML as the running stack.',
    specialist: 'runtime-engineer',
    dependencies: ['task-integration'],
    input_artifacts: ['.deplai/contracts/architecture.json'],
    read_paths: ['.deplai/contracts', 'apps'],
    write_paths: ['.deplai/runtime.yaml'],
    expected_artifacts: ['.deplai/runtime.yaml'],
    acceptance_criteria: acceptance.slice(0, 3),
    verification_commands: [['node', '--test']],
    verification_plan: ['Runtime manifest matches the architecture topology'],
    rollback_boundary: '.deplai/runtime.yaml',
    parallel: false,
    runtime_changes: ['.deplai/runtime.yaml'],
    required_contracts: ['.deplai/contracts/architecture.json'],
    output_contracts: [],
    complexity: 'medium',
  });
  add({
    id: 'task-browser',
    title: 'Exercise the product workflows',
    objective: 'Run the compiled browser acceptance plan against the preview, including persistence, roles, and mobile layout.',
    specialist: 'browser-qa',
    dependencies: ['task-preview'],
    input_artifacts: ['.deplai/contracts/acceptance.json', '.deplai/contracts/ui.json'],
    read_paths: ['apps/web', 'testing/browser'],
    write_paths: ['testing/browser'],
    expected_artifacts: ['testing/browser/flow.spec.ts'],
    acceptance_criteria: acceptance,
    verification_commands: [['npx', 'playwright', 'test']],
    verification_plan: ['Playwright desktop and mobile workflows'],
    rollback_boundary: 'testing/browser',
    parallel: false,
    runtime_changes: [],
    required_contracts: ['.deplai/contracts/acceptance.json', '.deplai/contracts/ui.json'],
    output_contracts: [],
    complexity: 'medium',
  });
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
