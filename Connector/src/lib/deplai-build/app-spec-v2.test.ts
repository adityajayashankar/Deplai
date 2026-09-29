import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compileAppSpec, mergeModelAppSpec, productFromAppSpec, validateAppSpec } from './app-spec';
import { compileArchitecture } from './architecture-spec';
import { compileAcceptancePlan } from './acceptance-plan';
import { NON_PROGRESS_POLICY, NON_PROGRESS_READ_WARNING, createLegacyAgentRuntime } from './agent-runtime';
import type { AgentManifest } from './agent-contract';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { designArchitecture } from './architect';
import { compileBuildSpec } from './build-spec';
import { claimJob, cancellationBlocksWrite, createJob, finishJob, heartbeatJob, requestJobCancel, type JobStore } from './build-job';
import { compileContracts } from './contract-compiler';
import { compileDesignSpec } from './design-spec';
import { browserCacheRecord, evaluateFileSave } from './file-sync';
import { draftProduct } from './product-analyst';
import { formatProgressSse } from './progress-sse';
import { generatedDatabaseUrl, planPreviewTopology, previewEnvironment, samePreviewIdentity } from './preview-sandbox';
import { attachConversation, commitWorktree, createProject, readSnapshotMarker, recordRevision, removeSnapshot, snapshotFailedWorktree } from './project-revision';
import { codeReview, criticFindsMaterialGap, evaluateReadyGate, repairTaskFor, visualReviewAllowed } from './ready-gate';
import { compileImplementationPlan } from './task-compiler';
import { buildTaskGraph } from './task-graph';
import { checkOpenApi, resolvePython, runTypedVerification, verifyPostgresFixture } from './verification-runners';
import { readFileSync } from 'node:fs';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

test('the project-management request compiles to one locked application specification', () => {
  const app = validateAppSpec(compileAppSpec({ request: REQUEST }));
  assert.equal(app.profile, 'application');
  assert.equal(app.productType, 'project-management');
  assert.deepEqual(app.audience, ['small software teams']);
  assert.equal(app.stack.frontend.value, 'nextjs');
  assert.equal(app.stack.frontend.locked, true);
  assert.equal(app.stack.frontend.source, 'user-explicit');
  assert.equal(app.stack.backend.value, 'fastapi');
  assert.equal(app.stack.backend.locked, true);
  assert.equal(app.stack.database.value, 'postgres');
  assert.equal(app.stack.database.locked, true);
  assert.deepEqual(app.roles.map(role => role.name), ['admin', 'member']);
  const entities = app.entities.map(entity => entity.name);
  assert.ok(entities.includes('Project'));
  assert.ok(entities.includes('Task'));
  assert.ok(app.workflows.some(item => /project/.test(item.object)));
  assert.ok(app.workflows.some(item => /task/.test(item.object)));
  assert.equal(app.acceptanceCriteria.some(item => item.id === 'AC-ORG-INVITE-001'), false);
  assert.equal(JSON.stringify(app).includes('Visitor'), false);
  const product = productFromAppSpec(app);
  assert.doesNotMatch(product.purpose, /daily records|Team CRM|visitor understand/i);
  assert.equal(product.acceptance_criteria.some(item => item.id === 'AC-ORG-INVITE-001'), false);
  const spec = compileBuildSpec({ userId: 'user-v2', interviewId: 'interview-v2', request: REQUEST, decisions: [] });
  assert.deepEqual(spec.product.audience, ['small software teams']);
  assert.equal(spec.capabilities.includes('public-page'), false);
  assert.equal(spec.pages.some(page => page.name === 'Home' && spec.pages.length === 1), false);
  assert.match(spec.technicalContext.framework, /nextjs/i);
  assert.match(spec.technicalContext.framework, /fastapi/);
  assert.match(spec.technicalContext.framework, /postgres/);
  const merged = mergeModelAppSpec(app, { stack: { backend: 'nextjs' } });
  assert.equal(merged.stack.backend.value, 'fastapi');
  assert.equal(merged.stack.backend.locked, true);
});

test('architecture, contracts, and tasks keep FastAPI instead of a Next.js API', () => {
  const app = compileAppSpec({ request: REQUEST });
  const architecture = compileArchitecture(app);
  assert.equal(architecture.blocked, null);
  assert.equal(architecture.frontend.value, 'nextjs');
  assert.equal(architecture.backend.value, 'fastapi');
  assert.equal(architecture.database.value, 'postgres');
  assert.equal(architecture.frontend.locked, true);
  const designed = designArchitecture({ product: draftProduct(REQUEST), policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres'] });
  assert.equal(designed.architecture.components.backend.technology, 'FastAPI');
  assert.notEqual(designed.architecture.components.backend.technology, 'Next.js');
  const legacy = buildTaskGraph(draftProduct(REQUEST), designed.architecture);
  assert.deepEqual(legacy.tasks.find(task => task.id === 'task-backend')?.expected_artifacts, ['apps/api/main.py']);
  const plan = compileImplementationPlan(app);
  assert.equal(plan.blocked, null);
  const ids = plan.tasks.map(task => task.id);
  assert.equal(ids.includes('task-product'), false);
  assert.equal(ids.includes('task-architecture'), false);
  for (const id of ['task-database', 'task-backend', 'task-auth', 'task-frontend']) assert.ok(ids.includes(id), id);
  assert.equal(ids.includes('task-browser'), false);
  const backend = plan.tasks.find(task => task.id === 'task-backend');
  assert.ok(backend);
  assert.equal(backend.specialist, 'backend-engineer');
  assert.deepEqual(backend.expected_artifacts, ['apps/api/requirements.txt', 'apps/api/main.py']);
  assert.equal(backend.expected_artifacts.includes('apps/api/route.ts'), false);
  assert.ok(backend.required_skills.includes('fastapi'));
  assert.ok(backend.required_skills.includes('api-design'));
  assert.ok(backend.required_skills.includes('postgres'));
  assert.deepEqual(backend.verification_commands, [
    ['python', '-m', 'py_compile', 'apps/api/main.py'],
    ['python-static', 'apps/api'],
    ['openapi-check', '.deplai/contracts/api.openapi.json', 'apps/api'],
  ]);
  assert.equal(backend.acceptance_criteria.includes('AC-ORG-INVITE-001'), false);
  const database = plan.tasks.find(task => task.id === 'task-database');
  const auth = plan.tasks.find(task => task.id === 'task-auth');
  const frontend = plan.tasks.find(task => task.id === 'task-frontend');
  assert.ok(database && auth && frontend);
  assert.ok(database.required_skills.includes('postgres'));
  assert.ok(auth.required_contracts?.includes('.deplai/contracts/auth.json'));
  assert.ok(auth.verification_commands.some(command => command[0] === 'postgres-api'));
  assert.ok(frontend.required_contracts?.includes('.deplai/contracts/api.openapi.json'));
  assert.ok(frontend.required_contracts?.includes('.deplai/contracts/auth.json'));
  assert.ok(backend.dependencies.includes('task-database'));
  assert.ok(frontend.dependencies.includes('task-backend'));
  assert.ok(frontend.dependencies.includes('task-auth'));
  const design = compileDesignSpec(app, architecture);
  assert.match(design.layoutSystem, /Application shell/);
  assert.equal(design.navigation.includes('Home') && design.navigation.length === 1, false);
  const contracts = compileContracts(app, architecture, design);
  assert.ok(contracts.database.tables.some(table => table.name === 'projects'));
  assert.ok(contracts.database.tables.some(table => table.name === 'tasks'));
  assert.ok(Object.keys(contracts.openapi.paths).length > 1);
  assert.deepEqual(contracts.auth.roles, ['admin', 'member']);
  assert.ok(contracts.ui.pages.length >= 2);
  const steps = compileAcceptancePlan(app);
  assert.ok(steps.some(step => /project/.test(step.action)));
  assert.ok(steps.some(step => step.id === 'reload'));
  assert.ok(steps.some(step => step.viewport === 'mobile'));
});

test('an unsupported locked backend blocks instead of being replaced', () => {
  const app = compileAppSpec({ request: 'Build an inventory application with Ruby on Rails and PostgreSQL.' });
  const architecture = compileArchitecture(app);
  assert.equal(architecture.blocked?.code, 'BLOCKED_UNSUPPORTED_ARCHITECTURE');
  assert.equal(architecture.backend.value, 'rails');
  assert.notEqual(architecture.backend.value, 'nextjs');
});

test('repeated successful reads warn and a true stuck loop stops later', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-progress-'));
  const usage = { inputTokens: 10, outputTokens: 4, cachedTokens: 0 };
  const turn = (partial: Partial<AgentModelTurn>): AgentModelTurn => ({ text: '', toolCalls: [], finishReason: 'stop', usage, ...partial });
  const manifest = (extra: Partial<AgentManifest> = {}): AgentManifest => ({
    role: 'backend-engineer', taskId: 'task-backend', model: 'glm/glm-5.3',
    scope: { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' },
    worktreeRoot: root, revision: 'a'.repeat(40), readPaths: ['apps/api'], writePaths: ['apps/api'],
    allowedTools: ['read', 'write'], forbiddenTools: [], skills: [], maxIterations: 16, timeoutMs: 20_000, tokenBudget: 200_000, toolBudget: 60,
    ...extra,
  });
  try {
    let step = 0;
    const reading: AgentModel = { async complete() {
      step += 1;
      if (step === 1) return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: 'apps/api/main.py', content: 'print("api")\n' } }] });
      if (step < 6) return turn({ toolCalls: [{ id: `r${step}`, name: 'read', arguments: { path: 'apps/api/main.py' } }] });
      return turn({ toolCalls: [{ id: 'done', name: 'complete_task', arguments: { summary: 'read the route several times', verificationEvidence: ['read'] } }] });
    } };
    const runtime = createLegacyAgentRuntime({ model: reading });
    const session = await runtime.createSession(manifest());
    const completed = await runtime.executeTask(session, 'Inspect apps/api/main.py.');
    assert.equal(completed.status, 'completed', completed.code);
    assert.notEqual(completed.code, 'AGENT_NON_PROGRESS');
    assert.match(NON_PROGRESS_READ_WARNING, /unchanged artifact/);
    assert.ok((completed.progressObservations ?? []).some(item => item.tool === 'read' && item.result === 'ok'));

    let stuck = 0;
    const looping: AgentModel = { async complete(input) {
      stuck += 1;
      if (stuck === NON_PROGRESS_POLICY.warnAt + 1) assert.match(input.messages.map(message => message.content).join('\n'), /NON_PROGRESS_DETECTED/);
      return turn({ toolCalls: [{ id: String(stuck), name: 'read', arguments: { path: 'apps/api/missing.py' } }] });
    } };
    const stuckRuntime = createLegacyAgentRuntime({ model: looping });
    const stuckSession = await stuckRuntime.createSession(manifest());
    const failed = await stuckRuntime.executeTask(stuckSession, 'Read a missing file forever.');
    assert.equal(failed.code, 'AGENT_NON_PROGRESS');
    assert.equal(failed.budget?.iterationsUsed, NON_PROGRESS_POLICY.stopAt);
    assert.ok((failed.budget?.iterationsUsed ?? 0) > 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('typed runners compile Python and check OpenAPI without a shell string', { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-py-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(root, '.deplai', 'contracts'), { recursive: true });
    const source = 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef health():\n    return {"ok": True}\n';
    await writeFile(path.join(root, 'apps', 'api', 'requirements.txt'), 'fastapi\nhttpx\n', 'utf8');
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), source, 'utf8');
    await writeFile(path.join(root, 'apps', 'api', 'test_api.py'), 'from fastapi.testclient import TestClient\nfrom main import app\n\ndef test_health():\n    assert TestClient(app).get("/health").json()["ok"] is True\n', 'utf8');
    await writeFile(path.join(root, '.deplai', 'contracts', 'api.openapi.json'), JSON.stringify({ paths: { '/health': { get: {} }, '/projects': { post: {} } } }), 'utf8');
    const python = await resolvePython();
    const compiled = await runTypedVerification(root, ['python', '-m', 'py_compile', 'apps/api/main.py'], new AbortController().signal);
    if (!python) {
      assert.equal(compiled?.disposition, 'unavailable');
      assert.match(compiled?.summary ?? '', /Python/);
    } else {
      assert.equal(compiled?.ok, true, compiled?.summary);
      const tested = await runTypedVerification(root, ['python', '-m', 'pytest', 'apps/api/test_api.py'], new AbortController().signal);
      assert.equal(tested?.ok, true, tested?.summary);
      assert.match(tested?.summary ?? '', /passed/);
    }
    const directoryCheck = await runTypedVerification(root, ['openapi-check', '.deplai/contracts/api.openapi.json', 'apps/api'], new AbortController().signal);
    assert.equal(directoryCheck?.disposition, 'ran');
    assert.match(directoryCheck?.summary ?? '', /projects/);
    const contract = await checkOpenApi(root, '.deplai/contracts/api.openapi.json', 'apps/api/main.py');
    assert.equal(contract.ok, false);
    assert.match(contract.summary, /projects/);
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), `${source}\n@app.post("/projects")\ndef create_project():\n    return {"id": "1"}\n`, 'utf8');
    const matched = await checkOpenApi(root, '.deplai/contracts/api.openapi.json', 'apps/api/main.py');
    assert.equal(matched.ok, true, matched.summary);
    const blocked = await runTypedVerification(root, ['python', '-c', 'print(1)'], new AbortController().signal);
    assert.equal(blocked, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('postgres proof uses an isolated database when Docker is available', { timeout: 180_000 }, async () => {
  const result = await verifyPostgresFixture();
  if (result.disposition === 'unavailable') {
    assert.match(result.summary, /Docker is not available/);
    return;
  }
  assert.equal(result.ok, true, result.summary);
});

test('preview topology isolates generated credentials from the control plane', () => {
  const app = compileAppSpec({ request: REQUEST });
  const architecture = compileArchitecture(app);
  const identity = { projectId: 'project-1', conversationId: 'conversation-1', executionId: 'execution-1', specVersion: 2, revisionId: 'a'.repeat(40) };
  const topology = planPreviewTopology(architecture, identity);
  assert.deepEqual(topology.services.map(service => service.id), ['postgres', 'api', 'web']);
  assert.equal(topology.services.every(service => service.mountsDockerSocket === false && service.readsHostHome === false), true);
  const generated = previewEnvironment(
    { NODE_ENV: 'test', OPENROUTER_API_KEY: 'secret', DATABASE_URL: 'mysql://root:control@localhost/deplai', DB_PASSWORD: 'control' },
    { DATABASE_URL: generatedDatabaseUrl('preview-secret'), OPENROUTER_API_KEY: 'secret', APP_NAME: 'projects' },
  );
  assert.equal(generated.OPENROUTER_API_KEY, undefined);
  assert.equal(generated.DB_PASSWORD, undefined);
  assert.match(generated.DATABASE_URL ?? '', /preview-secret/);
  assert.equal(generated.DATABASE_URL?.includes('control'), false);
  assert.equal(samePreviewIdentity(identity, { ...identity }), true);
  assert.equal(samePreviewIdentity(identity, { ...identity, executionId: 'other' }), false);
});

test('seed content, missing pixels, and contract drift cannot be Ready', () => {
  const app = compileAppSpec({ request: REQUEST });
  const findings = criticFindsMaterialGap(app, '<html><body><h1>Home</h1><button>Continue</button>DEPLAI_SEED_UNRESOLVED</body></html>');
  assert.ok(findings.length > 0);
  const repair = repairTaskFor(findings, 1);
  assert.equal(repair?.specialist, 'debug-repair');
  assert.equal(repairTaskFor(findings, 3), null);
  assert.equal(visualReviewAllowed({ desktop: false, mobile: true }).pass, false);
  const gate = evaluateReadyGate({
    app,
    files: { 'apps/web/index.html': 'DEPLAI_SEED_UNRESOLVED', 'apps/api/route.ts': 'export const route = true' },
    health: null,
    behaviorPassed: false,
    visualCaptured: false,
    visualPassed: false,
    codePassed: false,
    previewMatches: false,
    criticBlockers: findings,
  });
  assert.equal(gate.ready, false);
  assert.equal(gate.dimensions.runtime, false);
  assert.ok(codeReview(app, { 'apps/api/route.ts': 'export const route = true' }).some(item => /FastAPI/.test(item)));
});

test('a nested assignment route takes the task from its path, not a repeated body field', () => {
  const app = compileAppSpec({ request: REQUEST });
  const architecture = compileArchitecture(app);
  const contracts = compileContracts(app, architecture, compileDesignSpec(app, architecture));
  const assign = contracts.openapi.paths['/tasks/{id}/assignment']?.post;
  assert.ok(assign, 'the benchmark contract has an assignment route');
  const body = assign.requestBody?.content['application/json'].schema;
  assert.equal(Object.hasOwn(body?.properties ?? {}, 'task_id'), false);
  assert.equal(body?.required?.includes('task_id'), false);
  assert.ok(body?.required?.includes('user_id'));
  const response = assign.responses['200'].content?.['application/json'].schema;
  assert.ok(response?.required?.includes('task_id'));
});

test('the code critic flags unfinished markers but not a todo status value', () => {
  const app = compileAppSpec({ request: REQUEST });
  const unfinished = (files: Record<string, string>) => codeReview(app, files).includes('Placeholder or unfinished copy remains.');
  assert.equal(unfinished({ 'database/schema.sql': "status text CHECK (status IN ('todo', 'done'))", 'apps/api/main.py': 'class Status(str, Enum):\n    TODO = "todo"\n' }), false);
  assert.equal(unfinished({ 'apps/api/main.py': 'def create():\n    # TODO persist this\n    pass\n' }), true);
  assert.equal(unfinished({ 'apps/web/app/page.tsx': '{/* TODO: wire filters */}' }), true);
  assert.equal(unfinished({ 'apps/web/app/page.tsx': '<p>Lorem ipsum dolor</p>' }), true);
});

test('project revisions, leases, file conflicts, and progress events stay durable', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-rev-'));
  try {
    await writeFile(path.join(root, 'README.md'), 'project\n', 'utf8');
    const committed = await commitWorktree(root, 'initial');
    assert.match(committed.sha, /^[a-f0-9]{40}$/);
    let project = createProject({ id: 'project-1', ownerId: 'user-1', name: 'Projects' });
    project = attachConversation(project, 'conversation-1');
    project = attachConversation(project, 'conversation-2');
    project = recordRevision(project, { ...committed, projectId: project.id, executionId: 'execution-1', verification: 'verified' });
    assert.equal(project.canonicalRevisionId, committed.sha);
    assert.deepEqual(project.conversationIds, ['conversation-1', 'conversation-2']);
    const snap = await snapshotFailedWorktree(root, path.join(tmpdir(), 'deplai-failed-executions'), 'user-1', 'execution-9');
    assert.match(await readSnapshotMarker(snap), /not Ready/);
    await removeSnapshot(path.dirname(snap));
    const store: JobStore = new Map();
    store.set('job-1', createJob({ jobId: 'job-1', projectId: 'project-1', conversationId: 'conversation-1', executionId: 'execution-1', createdAt: 1 }));
    const first = claimJob(store, 'worker-a', 10, 50);
    const second = claimJob(store, 'worker-b', 20, 50);
    assert.equal(first?.leaseOwner, 'worker-a');
    assert.equal(second, null);
    assert.equal(heartbeatJob(store, 'job-1', 'worker-a', 30, 50), true);
    const reclaimed = claimJob(store, 'worker-b', 200, 50);
    assert.equal(reclaimed?.leaseOwner, 'worker-b');
    requestJobCancel(store, 'job-1');
    assert.equal(cancellationBlocksWrite(store.get('job-1')), true);
    assert.equal(finishJob(store, 'job-1', 'worker-b', 'completed'), false);
    assert.deepEqual(evaluateFileSave({ baseRevision: 'a', currentRevision: 'b', baseHash: '1', currentHash: '1' }), { ok: false, code: 'REVISION_CONFLICT' });
    assert.equal(browserCacheRecord({ projectId: 'project-1', revisionId: committed.sha, fileHash: '1' }).authoritative, false);
    const sse = formatProgressSse({ projectId: 'project-1', conversationId: 'conversation-1', executionId: 'execution-1', stage: 'backend', taskId: 'task-backend', specialist: 'backend-engineer' }, 4);
    assert.match(sse, /event: progress/);
    assert.match(sse, /task-backend/);
    const sql = readFileSync(path.resolve('migrations/20260926_agent_projects_v2.sql'), 'utf8');
    for (const table of ['agent_projects', 'agent_project_conversations', 'agent_project_revisions', 'agent_build_jobs']) assert.match(sql, new RegExp(table));
    assert.doesNotMatch(sql, /\bDROP\b/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
