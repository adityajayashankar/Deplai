import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clarify } from './assumption-policy';
import { compileAppSpec } from './app-spec';
import { compileArchitecture } from './architecture-spec';
import { ApplicationPreviewError, runApplicationPreviewGate } from './application-preview-gate';
import { BuildBlocked, runBuildPipeline } from './build-pipeline';
import { compileBuildSpec } from './build-spec';
import { compileContracts } from './contract-compiler';
import { compileDesignSpec } from './design-spec';
import { parseExecutionProgress, reduceProgress, runtimeStageNotice, seedExecutionProgress, signalFromNotice } from './execution-progress';
import { acceptInterview, type InterviewAnswer } from './product-interview';
import { previewEnvironment } from './preview-sandbox';
import { previewMountDecision, runtimePreviewUrl } from './preview-frame';
import { evaluateReadyGate } from './ready-gate';
import { FIXTURE_ROOT, readFixtureFiles } from './runtime-fixture';
import { frontendApiGaps, isRuntimeFixtureDirectory, openApiMaterialGaps, runtimePreconditions } from './production-acceptance';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const ROOT = path.dirname(fileURLToPath(import.meta.url));

test('production build sources cannot copy the runtime fixture', async () => {
  const files = await productionSources(ROOT);
  assert.ok(files.length > 10);
  const offenders = files.filter(file => /copyFixture|projectManagementAdapter|runtime-fixture/.test(file.source));
  assert.deepEqual(offenders.map(file => file.name), []);
  assert.equal(isRuntimeFixtureDirectory(FIXTURE_ROOT), true);
  assert.equal(isRuntimeFixtureDirectory(path.join(ROOT, 'not-the-fixture')), false);
  await assert.rejects(() => runApplicationPreviewGate({
    userId: 'user-prod-preview',
    conversationId: 'conversation-fixture-block',
    executionId: 'execution-fixture-block',
    spec: compileBuildSpec({ userId: 'user-prod-preview', interviewId: 'interview-fixture-block', request: REQUEST, decisions: [] }),
    decisions: [],
    workspace: FIXTURE_ROOT,
    revisionId: 'a'.repeat(40),
  }), (error: unknown) => error instanceof ApplicationPreviewError && error.code === 'FIXTURE_NOT_PRODUCTION');
});

test('compiled OpenAPI accepts the generated service shape without a fixture handler', async () => {
  const app = compileAppSpec({ request: REQUEST });
  const architecture = compileArchitecture(app);
  const design = compileDesignSpec(app, architecture);
  const contract = compileContracts(app, architecture, design).openapi;
  const live = [
    { path: '/health', method: 'get' },
    { path: '/login', method: 'post' },
    { path: '/auth/login', method: 'post' },
    { path: '/auth/logout', method: 'post' },
    { path: '/auth/me', method: 'get' },
    { path: '/users', method: 'get' },
    { path: '/projects', method: 'get' },
    { path: '/projects', method: 'post' },
    { path: '/tasks', method: 'get' },
    { path: '/tasks', method: 'post' },
    { path: '/tasks/{task_id}/assign', method: 'post' },
    { path: '/tasks/{task_id}/status', method: 'post' },
    { path: '/dashboard', method: 'get' },
  ];
  assert.deepEqual(openApiMaterialGaps(contract, live), [], JSON.stringify(app.workflows));
  const files = await readFixtureFiles();
  const source = Object.entries(files).filter(([item]) => item.startsWith('apps/web/') && /\.(tsx|ts|jsx|js)$/.test(item)).map(([, contents]) => contents).join('\n');
  assert.deepEqual(frontendApiGaps(source, live), []);
  assert.deepEqual(runtimePreconditions({
    'database/schema.sql': 'create table projects (id int);',
    'apps/api/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'apps/api/requirements.txt': 'fastapi\n',
    'apps/web/package.json': '{"dependencies":{"next":"15.5.4"}}',
    'apps/web/app/page.tsx': 'export default function Page(){ return null }\n',
  }, architecture), []);
  assert.deepEqual(runtimePreconditions({}, architecture), ['database/schema.sql', 'apps/api/main.py', 'apps/api/requirements.txt', 'apps/web/package.json', 'apps/web/app/page.tsx']);
});

test('application profile cannot become Ready from static HTML or a missing generated revision', async () => {
  const app = compileAppSpec({ request: REQUEST });
  const blocked = evaluateReadyGate({
    app,
    files: { 'apps/web/index.html': '<html><h1>Seed</h1></html>', '.deplai/runtime-health.json': JSON.stringify({ database: true, backend: true, frontend: true, staticHtml: true, migrationPassed: true, browserPassed: true, desktopScreenshot: true, mobileScreenshot: true, revisionMatches: true }) },
    health: { database: true, backend: true, frontend: true, staticHtml: true, migrationPassed: true, browserPassed: true, desktopScreenshot: true, mobileScreenshot: true, revisionMatches: true },
    behaviorPassed: true,
    visualCaptured: true,
    visualPassed: true,
    codePassed: true,
    previewMatches: true,
    criticBlockers: [],
  });
  assert.equal(blocked.dimensions.runtime, false);
  const hosting = compileBuildSpec({ userId: 'user-brochure', interviewId: 'interview-brochure', request: 'Build a website for hosting services.', decisions: [] });
  assert.equal(hosting.appSpec, undefined);
  const interview = acceptInterview('user-static-preview', REQUEST, JSON.stringify(clarify(REQUEST)));
  const answers: InterviewAnswer[] = interview.questions.map(question => ({ questionId: question.id, choice: question.recommendationId }));
  await assert.rejects(() => runBuildPipeline({
    userId: 'user-static-preview',
    interviewId: interview.id,
    answers,
    guidelines: {},
  }), (error: unknown) => error instanceof BuildBlocked && error.code === 'MISSING_GENERATED_REVISION');
});

test('preview identity is restored from progress and refuses a late execution', () => {
  let current = seedExecutionProgress({
    executionId: 'execution-progress',
    conversationId: 'conversation-progress',
    specId: 'spec-progress',
    specVersion: 1,
    at: '2026-09-26T12:00:00.000Z',
    workerId: 'worker-progress',
  });
  for (const stage of ['Starting FastAPI', 'Running browser checks'] as const) {
    const reduced = reduceProgress(current, signalFromNotice(current, runtimeStageNotice(stage), '2026-09-26T12:00:01.000Z', 'worker-progress'));
    assert.ok(reduced.progress);
    current = reduced.progress;
  }
  const restored = parseExecutionProgress(JSON.parse(JSON.stringify(current)));
  assert.ok(restored?.history.some(item => item.label === 'Starting FastAPI'));
  assert.ok(restored?.history.some(item => item.label === 'Running browser checks'));
  const repairing = reduceProgress(current, signalFromNotice(current, { checkpoint: 'repairing', activity: 'repairing', taskTitle: 'Repairing issues' }, '2026-09-26T12:00:02.000Z', 'worker-progress'));
  const repaired = parseExecutionProgress(JSON.parse(JSON.stringify(repairing.progress)));
  assert.equal(repaired?.checkpoint, 'repairing');
  assert.ok(repaired?.history.some(item => item.label === 'Fixing issues found during review'));
  const origin = runtimePreviewUrl('http://127.0.0.1:4100', 'execution-a', 'a'.repeat(40));
  assert.equal(previewMountDecision({ previewUrl: origin, executionId: 'execution-a' }).mount, true);
  assert.equal(previewMountDecision({ previewUrl: origin, executionId: 'execution-b' }).mount, false);
  const brochure = previewMountDecision({ previewUrl: '/api/build/preview/doc', executionId: 'execution-a' });
  assert.equal(brochure.mount, true);
  assert.match(brochure.src, /execution=execution-a/);
  const env = previewEnvironment({
    OPENROUTER_API_KEY: 'sk-test-openrouter',
    AI_CREDENTIAL_ENCRYPTION_KEY: 'encryption-test',
    MYSQL_PASSWORD: 'control-db',
    AWS_ACCESS_KEY_ID: 'AKIATEST',
    AWS_SECRET_ACCESS_KEY: 'secret-test',
    GITHUB_TOKEN: 'gh-test',
    DATABASE_URL: 'mysql://control',
  } as unknown as NodeJS.ProcessEnv, { DATABASE_URL: 'postgresql://preview:generated@postgres:5432/preview', APP_SESSION_SECRET: 'generated-session' });
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(env.AI_CREDENTIAL_ENCRYPTION_KEY, undefined);
  assert.equal(env.MYSQL_PASSWORD, undefined);
  assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.match(env.DATABASE_URL ?? '', /^postgresql:\/\/preview:/);
});

async function productionSources(root: string): Promise<Array<{ name: string; source: string }>> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: Array<{ name: string; source: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.integration.ts') || entry.name === 'runtime-fixture.ts') continue;
    files.push({ name: entry.name, source: await readFile(path.join(root, entry.name), 'utf8') });
  }
  return files;
}
