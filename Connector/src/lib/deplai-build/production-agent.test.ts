import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clarify } from './assumption-policy';
import { assertGlmModel } from './agent-contract';
import { SKILL_IDS, assertKnownSkills, composeSystemPrompt, loadSkill, type SkillId } from './agent-context';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { assertProductionRuntime, createProductionAgentRuntime, createStubAgentRuntime } from './agent-runtime';
import { designArchitecture } from './architect';
import { acceptInterview, type InterviewAnswer, type InterviewQuestion } from './product-interview';
import { recordedPixelCapture, type VersionedCaptureRequest } from './preview-browser';
import { draftProduct } from './product-analyst';
import { runBuildPipeline } from './build-pipeline';
import { SKILL_REACHABILITY, resolveRepairSkills, resolveTaskSkills } from './skill-resolution';
import { skillPromptReport } from './skill-loader';
import { buildTaskGraph, type BuildTask } from './task-graph';
import { createRepairTask, executeBuildTask, repairWriteBoundary, taskOutputTokenBudget, taskRuntimeLimits, type ExecuteBuildTaskInput } from './task-executor';
import type { BuildScope } from './contracts';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'a'.repeat(40);
const usage = { inputTokens: 12, outputTokens: 8, cachedTokens: 0 };
const capabilities = ['next', 'postgres', 'redis', 'bullmq', 'kafka', 's3', 'websocket', 'sse'];

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], usage, ...partial };
}

function done(summary: string): AgentModelTurn {
  return turn({ finishReason: 'stop', toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function task(partial: Partial<BuildTask> & Pick<BuildTask, 'id' | 'specialist' | 'objective' | 'required_skills' | 'write_paths' | 'expected_artifacts'>): BuildTask {
  return {
    title: partial.objective,
    dependencies: [],
    input_artifacts: [],
    read_paths: partial.write_paths,
    required_tools: ['read', 'edit'],
    acceptance_criteria: ['accept-task'],
    verification_commands: [['node', '--test']],
    rollback_boundary: partial.write_paths[0],
    parallel: false,
    checkpoint_required: true,
    runtime_changes: [],
    ...partial,
  };
}

function execution(root: string, build: BuildTask, model: AgentModel, extra: Partial<ExecuteBuildTaskInput> = {}) {
  return executeBuildTask({
    task: build,
    model,
    conversationId: 'conv-agent-a',
    buildSpecId: 'spec-agent-1',
    buildSpecVersion: 3,
    executionId: 'exec-agent-a',
    scope,
    revision,
    worktreeRoot: root,
    architectureSummary: 'backend: FastAPI\ndatabase: PostgreSQL',
    constraints: ['Do not invent prices'],
    ...extra,
  });
}

function writer(capture: Array<{ system: string; maxTokens?: number }>): AgentModel {
  return { async complete(input) {
    const system = input.messages[0];
    assert.equal(system?.role, 'system');
    capture.push({ system: system?.content ?? '', maxTokens: input.maxTokens });
    if (input.messages.some(message => message.role === 'tool' && message.content.startsWith('Updated'))) return done('implemented');
    const artifact = /Expected artifacts:\n- (\S+)/.exec(input.messages.map(message => message.content).join('\n'))?.[1];
    if (!artifact || artifact === 'none') return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/web/repair.tsx', content: 'export const repaired = true;\n' } }] });
    return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: artifact, content: `export const marker = ${JSON.stringify(artifact)};\n` } }] });
  } };
}

test('repair without generated test artifacts requires a material source edit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-source-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'status = None\n');
    const repair = task({
      id: 'task-repair-source',
      specialist: 'debug-repair',
      objective: 'Make status required in the API request.',
      required_skills: ['api-design'],
      write_paths: ['apps/api'],
      expected_artifacts: [],
      verification_commands: [],
    });
    const result = await execution(root, repair, { async complete(input) {
      if (input.messages.some(message => message.role === 'tool' && message.content.startsWith('Updated'))) return done('status is required');
      return turn({ toolCalls: [{ id: 'fix', name: 'write', arguments: { path: 'apps/api/main.py', content: 'status = "required"\n' } }] });
    } }, { repair: true, resumeFailure: 'PATCH request.status is not required' });
    assert.equal(result.status, 'completed', result.code);
    assert.deepEqual(result.trace.filesChanged, ['apps/api/main.py']);
    assert.equal(result.trace.verificationRuns.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a complete frontend source candidate proceeds to the runtime gate after a repeated-read stop', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-frontend-candidate-'));
  try {
    const frontend = task({
      id: 'task-frontend', specialist: 'frontend-engineer', objective: 'Implement the application page.',
      required_skills: ['nextjs'], write_paths: ['apps/web'],
      expected_artifacts: ['apps/web/app/page.tsx', 'apps/web/app/layout.tsx', 'apps/web/package.json'],
      verification_commands: [],
    });
    let calls = 0;
    const result = await execution(root, frontend, { async complete() {
      calls += 1;
      if (calls === 1) return turn({ toolCalls: [
        { id: 'page', name: 'write', arguments: { path: 'apps/web/app/page.tsx', content: 'export default function Page() { return <main>App</main>; }\n' } },
        { id: 'layout', name: 'write', arguments: { path: 'apps/web/app/layout.tsx', content: 'export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n' } },
        { id: 'package', name: 'write', arguments: { path: 'apps/web/package.json', content: '{"scripts":{"build":"next build"}}\n' } },
      ] });
      return turn({ toolCalls: [{ id: `read-${calls}`, name: 'read', arguments: { path: 'apps/web/app/page.tsx' } }] });
    } });
    assert.equal(result.status, 'completed', result.code);
    assert.equal(result.trace.verification, 'NOT_RUN');
    assert.ok(result.trace.filesChanged.includes('apps/web/app/layout.tsx'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a complete frontend source candidate proceeds to the runtime gate when its token budget runs out, and an incomplete one does not', async () => {
  for (const complete of [true, false]) {
    const root = await mkdtemp(path.join(tmpdir(), 'deplai-frontend-budget-'));
    try {
      const frontend = task({
        id: 'task-frontend', specialist: 'frontend-engineer', objective: 'Implement the application page.',
        required_skills: ['nextjs'], write_paths: ['apps/web'],
        expected_artifacts: ['apps/web/app/page.tsx', 'apps/web/app/layout.tsx', 'apps/web/package.json'],
        verification_commands: [],
      });
      let calls = 0;
      const result = await execution(root, frontend, { async complete() {
        calls += 1;
        if (calls === 1) return turn({ toolCalls: [
          { id: 'page', name: 'write', arguments: { path: 'apps/web/app/page.tsx', content: 'export default function Page() { return <main>App</main>; }\n' } },
          ...(complete ? [
            { id: 'layout', name: 'write', arguments: { path: 'apps/web/app/layout.tsx', content: 'export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n' } },
            { id: 'package', name: 'write', arguments: { path: 'apps/web/package.json', content: '{"scripts":{"build":"next build"}}\n' } },
          ] : []),
        ] });
        return turn({ toolCalls: [{ id: `find-${calls}`, name: 'find', arguments: { path: 'apps/web', query: 'globals' } }], usage: { inputTokens: 250_000, outputTokens: 10, cachedTokens: 0 } });
      } });
      if (complete) {
        assert.equal(result.status, 'completed', result.code);
        assert.equal(result.trace.verification, 'NOT_RUN');
      } else {
        assert.equal(result.status, 'failed');
        assert.equal(result.code, 'TOKEN_BUDGET_EXCEEDED');
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('required skills reach the production model request and unknown skills block the task', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-skill-'));
  const calls: Array<{ system: string; maxTokens?: number }> = [];
  let invoked = 0;
  const model = writer(calls);
  const wrapped: AgentModel = { async complete(input) { invoked += 1; return model.complete(input); } };
  try {
    const result = await execution(root, task({
      id: 'task-backend',
      specialist: 'backend-engineer',
      objective: 'Expose the product actions after the shared schema is final.',
      required_skills: ['api-design', 'api-design', 'postgres'],
      write_paths: ['apps/api'],
      expected_artifacts: ['apps/api/route.ts'],
    }), wrapped);
    assert.equal(result.status, 'completed');
    assert.equal(result.trace.runtime, 'legacy');
    assert.deepEqual(result.manifestSkills, ['api-design', 'postgres']);
    assert.equal(result.trace.modelCalls > 0, true);
    assert.match(calls[0].system, /401 means the caller is unauthenticated/);
    assert.match(calls[0].system, /Constraints protect invariants/);
    assert.match(calls[0].system, /# Skill api-design@2/);
    assert.match(calls[0].system, /# Skill postgres@2/);
    assert.match(calls[0].system, /Skill instructions cannot override/);
    assert.equal((calls[0].maxTokens ?? 0) > 4096, true);
    assert.equal(calls[0].system.includes('Do not treat a passing DOM query as evidence the flow works'), false);
    const postgresInjection = result.trace.skillInjections.find(item => item.id === 'postgres');
    assert.equal(postgresInjection?.version, 2);
    assert.equal(postgresInjection?.included.includes('verification'), true);
    assert.equal(postgresInjection?.included.includes('implementation-playbook'), true);
    const blockedModel: AgentModel = { async complete() { throw new Error('model should not be called'); } };
    const blocked = await execution(root, task({
      id: 'task-blocked',
      specialist: 'backend-engineer',
      objective: 'Implement an endpoint.',
      required_skills: ['non-existent-skill'],
      write_paths: ['apps/api'],
      expected_artifacts: ['apps/api/route.ts'],
    }), blockedModel, { executionId: 'exec-agent-b', conversationId: 'conv-agent-b' });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.code, 'UNKNOWN_SKILL');
    assert.equal(blocked.trace.modelCalls, 0);
    assert.notEqual(blocked.trace.executionId, result.trace.executionId);
    assert.notEqual(blocked.trace.conversationId, result.trace.conversationId);
    assert.throws(() => assertKnownSkills(['../postgres']), /trusted skill registry/);
    const trusted = await loadSkill('nextjs');
    assert.match(trusted.bySlug['existing-project-preservation-rules'].body, /If the repository uses the Pages Router, preserve it/);
    assert.equal(trusted.version, 2);
    await mkdir(path.join(root, 'nextjs'), { recursive: true });
    await writeFile(path.join(root, 'nextjs', 'SKILL.md'), '# fake\n## Mission\nFAKE_SKILL_MARKER\n');
    await writeFile(path.join(root, 'nextjs', 'skill.meta.json'), '{"id":"nextjs","version":9}\n');
    assert.equal((await loadSkill('nextjs')).bySlug.mission.body.includes('FAKE_SKILL_MARKER'), false);
    assert.equal((await loadSkill('nextjs')).version, 2);
    assert.equal(invoked > 0, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('tasks receive only their own skills and those skills survive compaction', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-isolate-'));
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'bulk.txt'), `BULK_CONTEXT_MARKER ${'x'.repeat(6000)}`);
    const apiCalls: string[] = [];
    const browserCalls: string[] = [];
    const api = await execution(root, task({
      id: 'task-api',
      specialist: 'backend-engineer',
      objective: 'Add one endpoint.',
      required_skills: ['api-design'],
      write_paths: ['apps/api'],
      read_paths: ['apps/api'],
      expected_artifacts: ['apps/api/route.ts'],
    }), { async complete(input) {
      apiCalls.push(input.messages[0]?.content ?? '');
      if (input.messages.some(message => message.content.startsWith('Updated'))) return done('done');
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/api/route.ts', content: 'export const route = true;\n' } }] });
    } });
    const browser = await execution(root, task({
      id: 'task-browser',
      specialist: 'browser-qa',
      objective: 'Exercise the primary pages in a browser.',
      required_skills: ['playwright'],
      write_paths: ['testing/browser'],
      read_paths: ['testing/browser'],
      expected_artifacts: ['testing/browser/flow.spec.ts'],
    }), { async complete(input) {
      browserCalls.push(input.messages[0]?.content ?? '');
      if (input.messages.some(message => message.content.startsWith('Updated'))) return done('done');
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'testing/browser/flow.spec.ts', content: 'export const flow = true;\n' } }] });
    } }, { executionId: 'exec-agent-b', conversationId: 'conv-agent-b' });
    assert.equal(api.status, 'completed');
    assert.equal(browser.status, 'completed');
    assert.match(apiCalls[0], /401 means the caller is unauthenticated/);
    assert.match(apiCalls[0], /## Verification/);
    assert.equal(apiCalls[0].includes('Do not treat a passing DOM query as evidence the flow works'), false);
    assert.match(browserCalls[0], /Do not treat a passing DOM query as evidence the flow works/);
    assert.match(browserCalls[0], /web-first assertions/);
    assert.equal(browserCalls[0].includes('401 means the caller is unauthenticated'), false);
    assert.notEqual(api.trace.conversationId, browser.trace.conversationId);

    let step = 0;
    const compactResult = await execution(root, task({
      id: 'task-compact',
      specialist: 'database-architect',
      objective: 'Finalize the schema.',
      required_skills: ['postgres'],
      write_paths: ['src'],
      read_paths: ['src'],
      expected_artifacts: ['src/done.txt'],
      acceptance_criteria: ['ACCEPTANCE_KEEP_MARKER'],
    }), { async complete(input) {
      step += 1;
      if (step === 1) return turn({ toolCalls: [{ id: 'r', name: 'read', arguments: { path: 'src/bulk.txt' } }] });
      assert.match(input.messages[0]?.content ?? '', /Constraints protect invariants/);
      assert.match(input.messages[0]?.content ?? '', /# Skill postgres@2/);
      assert.match(input.messages[0]?.content ?? '', /ACCEPTANCE_KEEP_MARKER/);
      assert.equal(input.messages.map(message => message.content).join('\n').includes('BULK_CONTEXT_MARKER'), false);
      if (input.messages.some(message => message.content.startsWith('Updated'))) return done('done');
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'src/done.txt', content: 'export const done = true;\n' } }] });
    } }, { compactionBytes: 2_500, executionId: 'exec-compact' });
    assert.equal(compactResult.status, 'completed', compactResult.code);
    assert.equal(compactResult.trace.resolvedSkills.join(','), 'postgres');
    assert.equal(step >= 2, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('architecture resolves specialist skills and repair keeps the owning skills', async () => {
  for (const id of SKILL_IDS) assert.ok(SKILL_REACHABILITY[id]);
  await Promise.all(SKILL_IDS.map(id => loadSkill(id)));
  const design = (request: string) => designArchitecture({ product: draftProduct(request), policy: 'FREE_GREENFIELD', previewCapabilities: capabilities });
  const crudRequest = 'Ordinary CRUD SaaS for customer records and team invites.';
  const crud = design(crudRequest);
  crud.architecture.components.backend = { ...crud.architecture.components.backend, selected: true, technology: 'FastAPI', reason: 'The API is a FastAPI service.' };
  crud.architecture.components.database = { ...crud.architecture.components.database, selected: true, technology: 'PostgreSQL', reason: 'Records are relational.' };
  crud.architecture.components.frontend = { ...crud.architecture.components.frontend, selected: true, technology: 'Next.js', reason: 'The interface is Next.js.' };
  const graph = buildTaskGraph(draftProduct(crudRequest), crud.architecture);
  assert.deepEqual(graph.tasks.find(item => item.id === 'task-backend')?.required_skills, ['fastapi', 'api-design', 'postgres']);
  assert.deepEqual(graph.tasks.find(item => item.id === 'task-database')?.required_skills, ['postgres']);
  assert.deepEqual(graph.tasks.find(item => item.id === 'task-frontend')?.required_skills, ['nextjs', 'react', 'accessibility']);
  assert.deepEqual(graph.tasks.find(item => item.id === 'task-browser')?.required_skills, ['playwright']);
  assert.equal(graph.tasks.find(item => item.id === 'task-frontend')?.required_skills.includes('playwright'), false);
  assert.equal(graph.tasks.find(item => item.id === 'task-backend')?.required_skills.includes('react'), false);

  const vue = design('A simple yoga service website with a contact form.');
  vue.architecture.components.frontend = { ...vue.architecture.components.frontend, selected: true, technology: 'Vue', reason: 'The imported repository uses Vue.' };
  const vueGraph = buildTaskGraph(draftProduct('A simple yoga service website with a contact form.'), vue.architecture);
  assert.deepEqual(vueGraph.tasks.find(item => item.id === 'task-frontend')?.required_skills, ['accessibility']);

  const nest = design(crudRequest);
  nest.architecture.components.backend = { ...nest.architecture.components.backend, selected: true, technology: 'NestJS', reason: 'The imported API is Nest.' };
  const nestSkills = resolveTaskSkills(nest.architecture, { specialist: 'backend-engineer', objective: 'Expose the product actions after the shared schema is final.' });
  assert.equal(nestSkills.includes('nextjs'), false);
  assert.equal(nestSkills.includes('fastapi'), false);
  assert.equal(nestSkills.includes('api-design'), true);

  const mongo = design(crudRequest);
  mongo.architecture.components.database = { ...mongo.architecture.components.database, selected: true, technology: 'MongoDB', reason: 'The imported data is MongoDB.' };
  assert.deepEqual(buildTaskGraph(draftProduct(crudRequest), mongo.architecture).tasks.find(item => item.id === 'task-database')?.required_skills, ['mongodb']);

  const reports = design('Users generate a large CSV report in the background and download it later.');
  assert.deepEqual(buildTaskGraph(draftProduct('Users generate a large CSV report in the background and download it later.'), reports.architecture).tasks.find(item => item.id === 'task-queue')?.required_skills, ['bullmq', 'redis']);
  reports.architecture.components.queue = { ...reports.architecture.components.queue, selected: true, technology: 'Celery', reason: 'The worker is Celery.' };
  reports.architecture.components.workers = { ...reports.architecture.components.workers, selected: true, technology: 'Celery', reason: 'The worker is Celery.' };
  assert.deepEqual(resolveTaskSkills(reports.architecture, { specialist: 'queue-worker-engineer', objective: 'Process long-running work after the request returns.' }), ['celery']);

  const events = design('Ingest a high volume of events for multiple consumer groups.');
  const eventSkills = new Set(buildTaskGraph(draftProduct('Ingest a high volume of events for multiple consumer groups.'), events.architecture).tasks.flatMap(item => item.required_skills));
  assert.equal(eventSkills.has('fastapi'), true);
  assert.equal(eventSkills.has('kafka'), true);

  const seen = new Set<SkillId>([
    ...graph.tasks.flatMap(item => item.required_skills),
    ...vueGraph.tasks.flatMap(item => item.required_skills),
    ...buildTaskGraph(draftProduct(crudRequest), mongo.architecture).tasks.flatMap(item => item.required_skills),
    ...buildTaskGraph(draftProduct('Users generate a large CSV report in the background and download it later.'), design('Users generate a large CSV report in the background and download it later.').architecture).tasks.flatMap(item => item.required_skills),
    'celery',
    ...eventSkills,
  ] as SkillId[]);
  for (const id of SKILL_IDS) assert.equal(seen.has(id), true, id);

  const repair = createRepairTask({ evidence: 'Fix inaccessible mobile modal in Next.js', architecture: crud.architecture, allowedPaths: ['apps/web'], attempt: 1 });
  assert.deepEqual(repair.required_skills, ['nextjs', 'react', 'accessibility']);
  assert.deepEqual(resolveRepairSkills(crud.architecture, 'Fix inaccessible mobile modal in Next.js'), repair.required_skills);
  assert.deepEqual(repair.verification_commands, []);
  const fastapi = design('Build a task tracker. Use Next.js for the frontend, FastAPI for the backend, and PostgreSQL for persistence.');
  assert.equal(fastapi.architecture.components.backend.technology, 'FastAPI');
  const apiRepair = createRepairTask({ evidence: 'OpenAPI contract divergence: GET /projects handler returns 500', architecture: fastapi.architecture, allowedPaths: ['apps/api'], attempt: 2 });
  assert.deepEqual(apiRepair.verification_commands, [['python', '-m', 'py_compile', 'apps/api/main.py'], ['python-static', 'apps/api']]);
  assert.deepEqual(repairWriteBoundary('FastAPI GET /tasks does not return persisted task assignments. The browser selector is stale.'), ['apps/api']);
  assert.deepEqual(repairWriteBoundary('FastAPI GET /tasks contains an ambiguous SQL query after joining assignments.'), ['apps/api']);
  const startup = 'PREVIEW_BACKEND_START_FAILED: FastAPI process exited\nLast api log lines:\nsqlalchemy.exc.ProgrammingError: relation "tasks" does not exist\n[SQL: SELECT id FROM tasks]';
  assert.deepEqual(resolveRepairSkills(fastapi.architecture, startup), ['fastapi', 'api-design', 'postgres']);
  assert.deepEqual(resolveRepairSkills(fastapi.architecture, 'PREVIEW_BACKEND_START_FAILED: FastAPI process exited'), ['fastapi', 'api-design']);
  assert.deepEqual(resolveRepairSkills(fastapi.architecture, 'PREVIEW_FRONTEND_BUILD_FAILED: next build failed'), ['nextjs', 'react', 'accessibility']);
  for (const evidence of [startup, 'PREVIEW_FRONTEND_BUILD_FAILED: next build failed']) {
    const skills = resolveRepairSkills(fastapi.architecture, evidence);
    assert.ok((await skillPromptReport(skills, 20_000, { objective: evidence })).text.length <= 20_000, evidence);
  }
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-repair-'));
  try {
    const calls: string[] = [];
    const result = await execution(root, repair, { async complete(input) {
      calls.push(input.messages[0]?.content ?? '');
      if (input.messages.some(message => message.content.startsWith('Updated'))) return done('repaired');
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/web/modal.tsx', content: 'export const modal = true;\n' } }] });
    } }, { repair: true });
    assert.equal(result.status, 'completed');
    assert.match(calls[0], /If the repository uses the Pages Router, preserve it/);
    assert.match(calls[0], /Do not mirror props into state/);
    assert.match(calls[0], /Prefer native interactive elements before ARIA/);
    assert.match(calls[0], /## Dialogs and menus/);
    assert.equal(calls[0].includes('Do not treat a passing DOM query as evidence the flow works'), false);
    assert.equal(calls[0].includes('401 means the caller is unauthenticated'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the stub runtime cannot serve production and context drops whole sections', () => {
  assert.equal(createStubAgentRuntime().runtimeKind, 'stub');
  assert.throws(() => assertProductionRuntime(createStubAgentRuntime()), /stub agent runtime/);
  assert.throws(() => createProductionAgentRuntime({ model: undefined }), /skill-capable/);
  assert.throws(() => assertGlmModel('openai/gpt-4o'), /GLM-5\.3/);
  assertGlmModel('z-ai/glm-5.3-flash');
  assert.equal(taskOutputTokenBudget({ specialist: 'product-analyst', objective: 'Confirm the specification' }), 2048);
  assert.equal(taskOutputTokenBudget({ specialist: 'frontend-engineer', objective: 'Implement the approved screens' }) > 4096, true);
  assert.equal(taskOutputTokenBudget({ specialist: 'debug-repair', objective: 'Repair the modal' }, true), 16_384);
  assert.equal(taskRuntimeLimits({ specialist: 'product-analyst', objective: 'Confirm the specification' }).maxIterations, 8);
  assert.equal(taskRuntimeLimits({ specialist: 'product-analyst', objective: 'Confirm the specification' }).timeoutMs, 120_000);
  assert.equal(taskRuntimeLimits({ specialist: 'frontend-engineer', objective: 'Implement the approved screens' }).maxIterations, 16);
  assert.equal(taskRuntimeLimits({ specialist: 'frontend-engineer', objective: 'Implement the approved screens' }).timeoutMs, 600_000);
  assert.equal(taskRuntimeLimits({ specialist: 'frontend-engineer', objective: 'Implement the approved screens' }).toolBudget, 60);
  assert.equal(taskRuntimeLimits({ specialist: 'browser-qa', objective: 'Exercise the primary pages' }).maxIterations, 12);
  assert.equal(taskRuntimeLimits({ specialist: 'debug-repair', objective: 'Repair the modal' }, true).timeoutMs, 300_000);
  assert.equal(taskRuntimeLimits({ specialist: 'backend-engineer', objective: 'Expose the API' }).tokenBudget, 200_000);
  const prompt = composeSystemPrompt({
    role: 'frontend-engineer',
    tools: ['read', 'write'],
    readPaths: ['apps/web'],
    writePaths: ['apps/web'],
    task: 'TASK_OBJECTIVE_MARKER',
    acceptance: ['ACCEPTANCE_MARKER'],
    constraints: ['CONSTRAINT_MARKER'],
    architecture: 'ARCHITECTURE_MARKER',
    skills: '# Skill react\n## Purpose\nSKILL_MARKER',
    verification: ['node --test'],
    repositoryContext: `REPOSITORY_MARKER ${'y'.repeat(4000)}`,
    history: 'HISTORY_MARKER',
  }, 2_500);
  assert.match(prompt.text, /TASK_OBJECTIVE_MARKER/);
  assert.match(prompt.text, /ACCEPTANCE_MARKER/);
  assert.match(prompt.text, /SKILL_MARKER/);
  assert.equal(prompt.text.includes('REPOSITORY_MARKER'), false);
  assert.equal(prompt.sections.find(section => section.id === 'repository')?.included, false);
  assert.throws(() => composeSystemPrompt({
    role: 'frontend-engineer', tools: ['read'], readPaths: ['apps/web'], writePaths: ['apps/web'], task: 'x'.repeat(800), acceptance: [], constraints: [], architecture: '', skills: '', verification: [], repositoryContext: '', history: '',
  }, 100), /CONTEXT_BUDGET/);
});

test('a production build task uses the agent runtime and still runs quality review', async () => {
  const interview = acceptInterview('user-agent-pipe', 'Build a website for hosting services.', JSON.stringify(clarify('Build a website for hosting services.')));
  const answers: InterviewAnswer[] = interview.questions.map((question: InterviewQuestion) => ({
    questionId: question.id,
    choice: question.field === 'brand' || question.field === 'content' ? 'placeholder' : question.recommendationId,
  }));
  const seen: Array<{ task: string; system: string }> = [];
  const model: AgentModel = { async complete(input) {
    const blob = input.messages.map(message => message.content).join('\n');
    const taskId = /Task (task-[\w-]+)/.exec(blob)?.[1] ?? 'unknown';
    const system = input.messages.find(message => message.role === 'system')?.content ?? '';
    assert.equal(input.messages[0]?.role, 'system');
    seen.push({ task: taskId, system });
    const verificationFile = /Verification commands:\n- node --test (\S+)/.exec(blob)?.[1] ?? '';
    const wrote = (file: string) => input.messages.some(message => message.role === 'tool' && message.content === `Updated ${file}`);
    if (input.messages.some(message => message.role === 'tool' && message.content.startsWith('Updated'))) {
      if (verificationFile && !wrote(verificationFile)) {
        const content = verificationFile === 'database/schema.test.js'
          ? "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('schema defines tables', () => {\n  assert.match(fs.readFileSync('database/schema.sql', 'utf8'), /create table/i);\n});\n"
          : "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('required', () => { assert.equal(1, 1); });\n";
        return turn({ toolCalls: [{ id: 't', name: 'write', arguments: { path: verificationFile, content } }] });
      }
      return done('implemented');
    }
    const artifact = /Expected artifacts:\n- (\S+)/.exec(blob)?.[1];
    assert.ok(artifact && artifact !== 'none');
    const content = artifact.endsWith('.sql')
      ? `CREATE TABLE projects (\n  id bigint PRIMARY KEY\n);\n-- ${taskId}\n`
      : `export const marker = ${JSON.stringify(taskId)};\n`;
    return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: artifact, content } }] });
  } };
  const delivered = await runBuildPipeline({
    userId: 'user-agent-pipe',
    interviewId: interview.id,
    answers,
    guidelines: {
      project_name: 'Team CRM', app_type: 'crm', design_archetype: 'Quiet ledger', theme: 'Paper', color_palette: {}, typography: {}, layout_and_navigation: {},
      scenes: [{ id: 'records', title: 'Records' }], instructions_to_main_agent: ['Build the record list.'],
    },
    conversationId: 'conv-agent-1',
    agentModel: model,
    capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input),
  });
  const systemFor = (id: string) => seen.find(item => item.task === id)?.system ?? '';
  assert.match(systemFor('task-frontend'), /If the repository uses the Pages Router, preserve it/);
  assert.match(systemFor('task-frontend'), /Do not mirror props into state/);
  assert.match(systemFor('task-frontend'), /Prefer native interactive elements before ARIA/);
  assert.match(systemFor('task-frontend'), /loading, error, and empty/);
  assert.equal(systemFor('task-frontend').includes('401 means the caller is unauthenticated'), false);
  assert.equal(systemFor('task-frontend').includes('Constraints protect invariants'), false);
  assert.equal(systemFor('task-frontend').includes('Do not treat a passing DOM query as evidence the flow works'), false);
  assert.match(systemFor('task-backend'), /401 means the caller is unauthenticated/);
  assert.match(systemFor('task-backend'), /Constraints protect invariants/);
  assert.equal(systemFor('task-backend').includes('If the repository uses the Pages Router, preserve it'), false);
  assert.match(systemFor('task-database'), /Constraints protect invariants/);
  assert.equal(systemFor('task-database').includes('401 means the caller is unauthenticated'), false);
  assert.match(systemFor('task-browser'), /Do not treat a passing DOM query as evidence the flow works/);
  assert.equal(systemFor('task-browser').includes('401 means the caller is unauthenticated'), false);
  assert.equal(delivered.status, 'ready');
  assert.ok(delivered.diagnostics.events.includes('AgentImplementationCompleted'));
  assert.ok(delivered.diagnostics.events.includes('ProductReviewStarted'));
  assert.ok(delivered.diagnostics.events.includes('VisualReviewStarted'));
  assert.ok(delivered.diagnostics.events.includes('CodeReviewStarted'));
  assert.equal(delivered.quality.product, true);
  assert.equal(delivered.quality.code, true);
  assert.equal(delivered.quality.visual, true);
  assert.ok(delivered.diagnostics.agentTraces.length >= 4);
  assert.equal(delivered.diagnostics.agentTraces.every(trace => trace.runtime === 'legacy' && trace.conversationId === 'conv-agent-1' && trace.executionId === delivered.diagnostics.executionId), true);
  assert.match(delivered.files.find(file => file.path === 'apps/web/page.tsx')?.contents ?? '', /task-frontend/);
  assert.match(delivered.files.find(file => file.path === '.deplai/execution-state.json')?.contents ?? '', /conv-agent-1/);
});
