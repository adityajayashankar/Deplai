import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compileAcceptancePlan } from './acceptance-plan';
import { compileAppSpec } from './app-spec';
import { openBrowserCount } from './browser-acceptance';
import { reduceProgress, runtimeStageNotice, RUNTIME_STAGE_LABELS, seedExecutionProgress, signalFromNotice } from './execution-progress';
import { previewFramePolicy } from './preview-frame';
import { dockerListArgs, dockerRunArgs } from './preview-docker';
import { previewOriginFor, runtimeRepairTask } from './preview-runtime-types';
import { dependencyProblems, schemaTableNames } from './preview-runtime';
import { applicationRuntimeGaps, codeReview, evaluateReadyGate } from './ready-gate';
import { projectManagementAdapter, readFixtureFiles } from './runtime-fixture';
import { isTypedVerificationArgv, runTypedVerification } from './verification-runners';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

test('preview arguments stay on the Deplai image and loopback policy', () => {
  const labels = { 'deplai.preview': 'true', 'deplai.execution': 'execution-1' };
  const base = { name: 'preview-api', image: 'python:3.12-slim' as const, network: 'dp-test', memoryMb: 512, cpus: 1, pids: 128, env: {}, command: ['python'], labels, mounts: [] };
  const api = dockerRunArgs(base);
  assert.equal(api.some(arg => arg.includes('docker.sock') || arg === '-p'), false);
  assert.ok(api.includes('--memory') && api.includes('512m'));
  const router = dockerRunArgs({ ...base, name: 'preview-edge', image: 'node:22-alpine', publish: { hostIp: '127.0.0.1', hostPort: 4100, containerPort: 3000 } });
  assert.ok(router.includes('127.0.0.1:4100:3000'));
  assert.throws(() => dockerRunArgs({ ...base, env: { OPENROUTER_API_KEY: 'openrouter-secret' } }), /Control-plane secret/);
  assert.throws(() => dockerRunArgs({ ...base, publish: { hostIp: '0.0.0.0' as '127.0.0.1', hostPort: 80, containerPort: 3000 } }), /loopback/);
  assert.throws(() => dockerListArgs('container', ['name=preview']), /unfiltered/);
});

test('iframe policy keeps application previews off the control origin', () => {
  const control = 'http://localhost:3000';
  const relative = previewFramePolicy('/api/build/preview/one', control);
  assert.equal(relative.mount, true);
  assert.equal(relative.sandbox, 'allow-forms allow-same-origin allow-scripts');
  const separate = previewFramePolicy('http://127.0.0.1:4100/', control);
  assert.equal(separate.mount, true);
  assert.equal(separate.separateOrigin, true);
  assert.equal(separate.sandbox, 'allow-scripts allow-forms allow-same-origin');
  const same = previewFramePolicy('http://localhost:3000/api/build/preview/one', control);
  assert.equal(same.mount, false);
});

test('application ready logic requires runtime evidence and rejects static HTML', async () => {
  const app = compileAppSpec({ request: REQUEST });
  const files = await readFixtureFiles();
  assert.deepEqual(codeReview(app, files), []);
  assert.ok(codeReview(app, { 'apps/api/route.ts': 'export const route = true' }).some(item => /FastAPI/.test(item)));
  const health = {
    database: true,
    backend: true,
    frontend: true,
    migrationPassed: true,
    browserPassed: true,
    desktopScreenshot: true,
    mobileScreenshot: true,
    staticHtml: false,
    revisionMatches: true,
    executionId: 'execution-1',
    revisionId: 'a'.repeat(40),
  };
  const input = {
    app,
    files,
    health,
    behaviorPassed: true,
    visualCaptured: true,
    visualPassed: true,
    accessibilityPassed: true,
    securityPassed: true,
    codePassed: true,
    previewMatches: true,
    criticBlockers: [],
  };
  const ready = evaluateReadyGate(input);
  assert.equal(ready.ready, true, ready.reasons.join('; '));
  assert.equal(evaluateReadyGate({ ...input, accessibilityPassed: undefined }).ready, false);
  assert.equal(evaluateReadyGate({ ...input, securityPassed: false }).ready, false);
  assert.equal(evaluateReadyGate({ ...input, health: { ...health, staticHtml: true } }).ready, false);
  assert.equal(evaluateReadyGate({ ...input, health: { ...health, browserPassed: false } }).dimensions.runtime, false);
  assert.equal(evaluateReadyGate({ ...input, health: { ...health, desktopScreenshot: false } }).ready, false);
  assert.equal(evaluateReadyGate({ ...input, health: { ...health, mobileScreenshot: false } }).ready, false);
  assert.equal(evaluateReadyGate({ ...input, health: { ...health, revisionMatches: false } }).ready, false);
  assert.ok(applicationRuntimeGaps({ profile: 'application', health: null }).includes('Full-stack preview health is missing.'));
  const plan = compileAcceptancePlan(app);
  const handlers = projectManagementAdapter('nonce');
  for (const step of plan) assert.equal(typeof handlers[step.id], 'function', step.id);
});

test('runtime stage labels enter execution history', () => {
  let current = seedExecutionProgress({
    executionId: 'execution-1',
    conversationId: 'conversation-1',
    specId: 'spec-1',
    specVersion: 1,
    at: '2026-09-26T12:00:00.000Z',
    workerId: 'worker-1',
  });
  for (const stage of RUNTIME_STAGE_LABELS) {
    const reduced = reduceProgress(current, signalFromNotice(current, runtimeStageNotice(stage), '2026-09-26T12:00:01.000Z', 'worker-1'));
    assert.ok(reduced.progress);
    current = reduced.progress;
  }
  for (const stage of RUNTIME_STAGE_LABELS) assert.ok(current.history.some(item => item.label === stage), stage);
});

test('runtime failure classification and preview origins stay explicit', () => {
  const schema = 'CREATE TABLE projects (id int);\nCREATE TABLE tasks (id int);';
  assert.deepEqual(schemaTableNames(schema), ['projects', 'tasks']);
  assert.equal(dependencyProblems('fastapi==0.115.12\n', '{"dependencies":{"next":"15.5.4"}}'), null);
  assert.match(dependencyProblems('../secret\n', '{}') ?? '', /requirements/);
  assert.equal(runtimeRepairTask('PREVIEW_MIGRATION_FAILED', 1)?.id, 'migration-repair');
  assert.equal(runtimeRepairTask('PREVIEW_BACKEND_START_FAILED', 1)?.id, 'backend-runtime-repair');
  assert.equal(runtimeRepairTask('PREVIEW_FRONTEND_BUILD_FAILED', 1)?.id, 'frontend-build-repair');
  assert.equal(runtimeRepairTask('INFRASTRUCTURE_UNAVAILABLE', 1), null);
  assert.equal(runtimeRepairTask('PREVIEW_BACKEND_START_FAILED', 3), null);
  const origin = previewOriginFor({ mode: 'preview-host', previewId: 'preview-1' });
  assert.equal(origin, 'https://preview-1.preview.deplai.local');
  assert.notEqual(previewOriginFor({ mode: 'local-loopback', previewId: 'preview-1', port: 4100 }), 'http://localhost:3000');
});

test('typed runners execute typecheck, health, and refuse unregistered browsers', async () => {
  assert.equal(isTypedVerificationArgv(['npx', 'playwright', 'test']), false);
  assert.equal(isTypedVerificationArgv(['python', '-c', 'print(1)']), false);
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-runner-'));
  const signal = new AbortController().signal;
  try {
    await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2020', module: 'esnext', moduleResolution: 'bundler', skipLibCheck: true }, include: ['ok.ts'] }), 'utf8');
    await writeFile(path.join(root, 'ok.ts'), 'export const value = 1;\n', 'utf8');
    const typed = await runTypedVerification(root, ['tsc', '--noEmit'], signal);
    assert.equal(typed?.ok, true, typed?.summary);
    await writeFile(path.join(root, 'bad.ts'), 'export const value: number = "no";\n', 'utf8');
    await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'ES2020', module: 'esnext', moduleResolution: 'bundler', skipLibCheck: true }, include: ['bad.ts'] }), 'utf8');
    const invalid = await runTypedVerification(root, ['tsc', '--noEmit'], signal);
    assert.equal(invalid?.ok, false);
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { typecheck: 'echo hack', build: 'next build' } }), 'utf8');
    const blocked = await runTypedVerification(root, ['npm', 'run', 'typecheck'], signal);
    assert.equal(blocked?.ok, false);
    assert.match(blocked?.summary ?? '', /not an allowed/);
    const next = await runTypedVerification(root, ['next-build'], signal);
    assert.equal(next?.disposition, 'unavailable');
    const server = createServer((_req, response) => { response.writeHead(200); response.end('ok'); });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const health = await runTypedVerification(root, ['http-health', `http://127.0.0.1:${port}/health`, '200'], signal);
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.equal(health?.ok, true, health?.summary);
    const before = openBrowserCount();
    const browser = await runTypedVerification(root, ['playwright', 'preview', 'missing-preview'], signal);
    assert.match(browser?.summary ?? '', /not registered/);
    assert.equal(openBrowserCount(), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fixture marker stays out of the compiler request', async () => {
  const marker = await readFile(path.join('src', 'lib', 'deplai-build', 'fixtures', 'runtime-stack', 'FIXTURE_MARKER'), 'utf8');
  assert.match(marker, /runtime-proof-fixture/);
  assert.equal(REQUEST.includes('runtime-proof-fixture'), false);
});
