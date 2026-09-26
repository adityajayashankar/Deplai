import { assertKnownSkills } from './agent-context';
import { validateArtifact } from './artifacts';
import type { ArchitectureArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';
import { resolveTaskSkills } from './skill-resolution';

export const SPECIALIST_ROLES = ['repository-analyst', 'product-analyst', 'system-architect', 'architecture-critic', 'ux-director', 'frontend-engineer', 'database-architect', 'api-architect', 'backend-engineer', 'auth-rbac-engineer', 'queue-worker-engineer', 'realtime-engineer', 'storage-engineer', 'search-engineer', 'ai-systems-engineer', 'integration-engineer', 'analytics-kpi-engineer', 'runtime-engineer', 'test-engineer', 'security-engineer', 'browser-qa', 'visual-qa', 'independent-verifier', 'debug-repair'] as const;
export type SpecialistRole = typeof SPECIALIST_ROLES[number];
export type BuildTask = {
  id: string; title: string; objective: string; specialist: SpecialistRole; dependencies: string[];
  input_artifacts: string[]; read_paths: string[]; write_paths: string[]; required_skills: string[]; required_tools: string[];
  expected_artifacts: string[]; acceptance_criteria: string[]; verification_commands: string[][]; rollback_boundary: string;
  parallel: boolean; checkpoint_required: true; runtime_changes: string[];
  required_contracts?: string[];
  output_contracts?: string[];
  verification_plan?: string[];
  complexity?: string;
  recovery?: { maxAttempts: number; recoverable: string[] };
};

const tools = ['read', 'edit'];
const runtimeFile = '.deplai/runtime.yaml';

export function buildTaskGraph(product: ProductArtifact, architecture: ArchitectureArtifact) {
  const acceptance = product.acceptance_criteria.map(item => item.id);
  if (!acceptance.length) throw new Error('Task graph requires product acceptance criteria');
  const selected = architecture.components;
  const tasks: BuildTask[] = [];
  const add = (task: Omit<BuildTask, 'acceptance_criteria' | 'checkpoint_required' | 'input_artifacts' | 'required_tools' | 'required_skills'> & { acceptance_criteria?: string[]; input_artifacts?: string[] }) => {
    const required_skills = assertKnownSkills(resolveTaskSkills(architecture, task));
    tasks.push({ ...task, acceptance_criteria: [...(task.acceptance_criteria ?? [acceptance[0]])], checkpoint_required: true, input_artifacts: [...(task.input_artifacts ?? ['.deplai/product.yaml', '.deplai/architecture.yaml'])], required_tools: [...tools], read_paths: [...task.read_paths], write_paths: [...task.write_paths], required_skills, expected_artifacts: [...task.expected_artifacts], dependencies: [...task.dependencies], verification_commands: task.verification_commands.map(command => [...command]), runtime_changes: [...task.runtime_changes] });
  };
  add({ id: 'task-product', title: 'Confirm the product specification', objective: 'Keep the approved product behavior and acceptance ids available to later tasks.', specialist: 'product-analyst', dependencies: [], read_paths: ['.deplai'], write_paths: ['.deplai/product.yaml'], expected_artifacts: ['.deplai/product.yaml'], verification_commands: [['node', '--test']], rollback_boundary: '.deplai/product.yaml', parallel: false, runtime_changes: [], input_artifacts: [] });
  const brochure = !selected.database.selected && !selected.backend.selected && !selected.auth_rbac.selected && !selected.queue.selected && !selected.ai.selected;
  if (!brochure) add({ id: 'task-architecture', title: 'Record the approved architecture', objective: 'Publish the approved architecture without adding unselected systems.', specialist: 'system-architect', dependencies: ['task-product'], read_paths: ['.deplai'], write_paths: ['.deplai/architecture.yaml'], expected_artifacts: ['.deplai/architecture.yaml'], verification_commands: [['node', '--test']], rollback_boundary: '.deplai/architecture.yaml', parallel: false, runtime_changes: [] });
  const root = brochure ? ['task-product'] : ['task-architecture'];
  add({ id: 'task-ux', title: 'Define the screens', objective: 'Specify the pages and flows a person uses, without choosing extra infrastructure.', specialist: 'ux-director', dependencies: root, read_paths: ['.deplai', 'design'], write_paths: ['design/ui.md'], expected_artifacts: ['design/ui.md'], verification_commands: [['node', '--test']], rollback_boundary: 'design/ui.md', parallel: !brochure, runtime_changes: [] });
  if (selected.database.selected) add({ id: 'task-database', title: 'Finalize the data schema', objective: 'Define the relational or document schema the product records need.', specialist: 'database-architect', dependencies: root, read_paths: ['.deplai', 'database'], write_paths: ['database'], expected_artifacts: ['database/schema.sql'], verification_commands: [['node', '--test', 'database/schema.test.js']], rollback_boundary: 'database/schema.sql', parallel: true, runtime_changes: [runtimeFile] });
  if (selected.storage.selected) add({ id: 'task-storage', title: 'Add file storage', objective: 'Store generated files outside the database.', specialist: 'storage-engineer', dependencies: root, read_paths: ['.deplai', 'apps/storage'], write_paths: ['apps/storage'], expected_artifacts: ['apps/storage/storage.ts'], verification_commands: [['node', '--test']], rollback_boundary: 'apps/storage', parallel: true, runtime_changes: [runtimeFile] });
  const pythonBackend = /fastapi|django|flask/i.test(selected.backend.technology ?? '');
  const invites = /invite/.test(JSON.stringify(product).toLowerCase());
  if (selected.backend.selected || selected.database.selected) add({ id: 'task-backend', title: pythonBackend ? 'Implement the FastAPI service' : 'Implement the API', objective: pythonBackend ? 'Implement the FastAPI routes and persist records through the database contract.' : 'Expose the product actions after the shared schema is final.', specialist: 'backend-engineer', dependencies: ['task-ux', ...(selected.database.selected ? ['task-database'] : [])], read_paths: ['.deplai', 'design', 'database', 'apps/api'], write_paths: ['apps/api'], expected_artifacts: pythonBackend ? ['apps/api/main.py'] : ['apps/api/route.ts'], verification_commands: pythonBackend ? [['python', '-m', 'pytest', 'apps/api']] : [['node', '--test']], rollback_boundary: 'apps/api', parallel: true, runtime_changes: [runtimeFile] });
  if (selected.auth_rbac.selected) add({ id: 'task-auth', title: invites ? 'Add roles and invitations' : 'Enforce roles and permissions', objective: invites ? 'Enforce the product roles on the server.' : 'Enforce the approved roles and permissions on the server.', specialist: 'auth-rbac-engineer', dependencies: selected.database.selected ? ['task-database'] : root, read_paths: ['.deplai', 'database', 'apps/auth'], write_paths: ['apps/auth'], expected_artifacts: pythonBackend ? ['apps/auth/auth.py'] : ['apps/auth/roles.ts'], verification_commands: pythonBackend ? [['python', '-m', 'py_compile', 'apps/auth/auth.py']] : [['node', '--test']], rollback_boundary: 'apps/auth', parallel: true, runtime_changes: [] });
  if (selected.queue.selected || selected.workers.selected) add({ id: 'task-queue', title: 'Run background work', objective: 'Process long-running work after the request returns.', specialist: 'queue-worker-engineer', dependencies: ['task-database', ...(selected.storage.selected ? ['task-storage'] : [])], read_paths: ['.deplai', 'database', 'apps/storage', 'apps/worker'], write_paths: ['apps/worker'], expected_artifacts: ['apps/worker/worker.ts'], verification_commands: [['node', '--test']], rollback_boundary: 'apps/worker', parallel: false, runtime_changes: [runtimeFile] });
  if (selected.realtime.selected) add({ id: 'task-realtime', title: 'Add live updates', objective: 'Deliver the product realtime updates without a second application.', specialist: 'realtime-engineer', dependencies: ['task-backend'], read_paths: ['apps/api', 'apps/realtime'], write_paths: ['apps/realtime'], expected_artifacts: ['apps/realtime/socket.ts'], verification_commands: [['node', '--test']], rollback_boundary: 'apps/realtime', parallel: false, runtime_changes: [runtimeFile] });
  if (selected.ai.selected) add({ id: 'task-ai', title: 'Add the model call', objective: 'Call the required model API from the product workflow.', specialist: 'ai-systems-engineer', dependencies: root, read_paths: ['.deplai', 'apps/ai'], write_paths: ['apps/ai'], expected_artifacts: ['apps/ai/model.ts'], verification_commands: [['node', '--test']], rollback_boundary: 'apps/ai', parallel: true, runtime_changes: [] });
  const frontendDeps = ['task-ux', ...(tasks.some(task => task.id === 'task-backend') ? ['task-backend'] : []), ...(tasks.some(task => task.id === 'task-auth') ? ['task-auth'] : [])];
  add({ id: 'task-frontend', title: 'Build the interface', objective: 'Implement the approved screens against the finalized contracts.', specialist: 'frontend-engineer', dependencies: frontendDeps, read_paths: ['design', 'apps/web'], write_paths: ['apps/web'], expected_artifacts: ['apps/web/page.tsx'], verification_commands: [['node', '--test']], rollback_boundary: 'apps/web', parallel: false, runtime_changes: [runtimeFile] });
  if (brochure) {
    add({ id: 'task-browser', title: 'Check the visitor flow', objective: 'Exercise the primary pages in a browser.', specialist: 'browser-qa', dependencies: ['task-frontend'], read_paths: ['apps/web', 'testing/browser'], write_paths: ['testing/browser'], expected_artifacts: ['testing/browser/flow.spec.ts'], verification_commands: [['npx', 'playwright', 'test']], rollback_boundary: 'testing/browser', parallel: true, runtime_changes: [] });
    add({ id: 'task-visual', title: 'Check the page presentation', objective: 'Review the pages for readable structure and labels.', specialist: 'visual-qa', dependencies: ['task-frontend'], read_paths: ['apps/web', 'testing/visual'], write_paths: ['testing/visual'], expected_artifacts: ['testing/visual/review.md'], verification_commands: [['node', '--test']], rollback_boundary: 'testing/visual', parallel: true, runtime_changes: [] });
  } else {
    add({ id: 'task-browser', title: 'Check the visitor flow', objective: 'Exercise the primary pages in a browser.', specialist: 'browser-qa', dependencies: ['task-frontend'], read_paths: ['apps/web', 'testing/browser'], write_paths: ['testing/browser'], expected_artifacts: ['testing/browser/flow.spec.ts'], verification_commands: [['npx', 'playwright', 'test']], rollback_boundary: 'testing/browser', parallel: true, runtime_changes: [] });
    if (selected.queue.selected || selected.storage.selected) add({ id: 'task-runtime', title: 'Update the runtime manifest', objective: 'Declare the worker, storage, and service changes the preview must run.', specialist: 'runtime-engineer', dependencies: ['task-queue', ...(selected.storage.selected ? ['task-storage'] : [])], read_paths: ['.deplai', 'apps/worker', 'apps/storage'], write_paths: [runtimeFile], expected_artifacts: [runtimeFile], verification_commands: [['node', '--test']], rollback_boundary: runtimeFile, parallel: false, runtime_changes: [runtimeFile] });
    add({ id: 'task-test', title: 'Cover the acceptance checks', objective: 'Add tests for the product acceptance ids.', specialist: 'test-engineer', dependencies: ['task-frontend'], read_paths: ['apps', 'testing/unit'], write_paths: ['testing/unit'], expected_artifacts: ['testing/unit/accept.test.ts'], verification_commands: [['node', '--test']], rollback_boundary: 'testing/unit', parallel: false, runtime_changes: [] });
    add({ id: 'task-verify', title: 'Verify the completed build', objective: 'Check the acceptance ids against the finished tasks.', specialist: 'independent-verifier', dependencies: ['task-test'], read_paths: ['testing/unit', '.deplai'], write_paths: ['verification/report.md'], expected_artifacts: ['verification/report.md'], acceptance_criteria: acceptance, verification_commands: [['node', '--test']], rollback_boundary: 'verification/report.md', parallel: false, runtime_changes: [] });
  }
  assertTaskGraph(tasks);
  const graph = validateArtifact('task-graph.json', { schema_version: 1, tasks });
  return { tasks, roles: [...new Set(tasks.map(task => task.specialist))], graph };
}

export function readyTasks(tasks: BuildTask[], passed: ReadonlySet<string>) {
  return tasks.filter(task => !passed.has(task.id) && task.dependencies.every(id => passed.has(id))).map(task => task.id);
}

export function assertTaskGraph(tasks: BuildTask[]) {
  const ids = new Set(tasks.map(task => task.id));
  if (ids.size !== tasks.length) throw new Error('Duplicate task id');
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byId = new Map(tasks.map(task => [task.id, task]));
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error('Task graph has a cycle');
    if (done.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error('Task dependency is missing');
    visiting.add(id);
    task.dependencies.forEach(visit);
    visiting.delete(id);
    done.add(id);
  };
  tasks.forEach(task => visit(task.id));
  const reaches = (from: string, target: string): boolean => from === target || (byId.get(from)?.dependencies.some(id => reaches(id, target)) ?? false);
  for (const left of tasks) for (const right of tasks) {
    if (left.id >= right.id || !left.parallel || !right.parallel) continue;
    if (reaches(left.id, right.id) || reaches(right.id, left.id)) continue;
    if (overlaps(left.write_paths, right.write_paths)) throw new Error(`Parallel tasks overlap: ${left.id} and ${right.id}`);
  }
  for (const task of tasks) {
    if (task.specialist !== 'runtime-engineer' && (task.write_paths.includes(runtimeFile) || task.runtime_changes.length) && task.runtime_changes.length === 0) throw new Error('Runtime-affecting task must declare runtime.yaml changes');
    if (!SPECIALIST_ROLES.includes(task.specialist) || !task.title || !task.objective || !task.rollback_boundary || !task.checkpoint_required) throw new Error('Task contract is incomplete');
  }
}

function overlaps(left: string[], right: string[]) {
  return left.some(a => right.some(b => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}
