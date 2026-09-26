import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compileAcceptancePlan } from './acceptance-plan';
import { compileAppSpec } from './app-spec';
import { browserRuntimeAvailable, executeAcceptancePlan, launchPreviewProbe, openBrowserCount } from './browser-acceptance';
import { compileBuildSpec } from './build-spec';
import { directionFromSpec } from './design-direction';
import { critiqueRenderedPixels } from './pixel-critic';
import { replaceExecutionShots } from './preview-browser';
import { dockerAvailable, dockerListArgs, runDocker } from './preview-docker';
import { cleanupOrphans, PreviewRuntimeManager, stopAllActive } from './preview-runtime';
import { runtimeIsReady, runtimeRepairTask } from './preview-runtime-types';
import type { PreviewIdentity } from './preview-sandbox';
import { codeReview, reviewRuntimeEvidence } from './ready-gate';
import { copyFixture, projectManagementAdapter, readFixtureFiles } from './runtime-fixture';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const OWNER = 'runtime-proof';
const CACHE = { pip: 'deplai-proof-pip', npm: 'deplai-proof-npm' };
const CONTROL = {
  OPENROUTER_API_KEY: 'openrouter-proof-sentinel',
  AI_CREDENTIAL_ENCRYPTION_KEY: 'encryption-proof-sentinel',
  MYSQL_PASSWORD: 'mysql-proof-sentinel',
  MYSQL_ROOT_PASSWORD: 'mysql-root-proof-sentinel',
  AWS_ACCESS_KEY_ID: 'aws-access-proof-sentinel',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-proof-sentinel',
  AWS_SESSION_TOKEN: 'aws-session-proof-sentinel',
  GITHUB_TOKEN: 'github-proof-sentinel',
  GH_TOKEN: 'gh-proof-sentinel',
  DATABASE_URL: 'mysql://root:control-plane-secret@127.0.0.1/deplai',
};

test('full-stack preview runtime proves persistence, authorization, and cleanup', { timeout: 2_700_000 }, async () => {
  if (!(await dockerAvailable())) assert.fail('Docker is not available. The three-service runtime was not started.');
  const chromium = await browserRuntimeAvailable();
  if (!chromium.ok) assert.fail(`Chromium did not launch. ${chromium.summary}`);
  const manager = new PreviewRuntimeManager();
  const workspaces: string[] = [];
  const runtimes: string[] = [];
  const summary: Record<string, string> = {};
  let failure: unknown = null;
  try {
    await cleanupOrphans({ owner: OWNER, olderThanMs: 0, activeExecutionIds: [] });
    console.log('runtime-proof phase migration');
    const migration = await boot(manager, workspaces, runtimes, 'mig', async workspace => {
      await writeFile(path.join(workspace, 'database', 'schema.sql'), 'CREATE TABLE (\n', 'utf8');
    });
    assert.equal(migration.record.failure?.code, 'PREVIEW_MIGRATION_FAILED', migration.record.failure?.message);
    assert.notEqual(migration.record.health.backend.status, 'healthy');
    assert.equal(runtimeRepairTask(migration.record.failure?.code ?? '', 1)?.id, 'migration-repair');
    assert.equal(runtimeIsReady(migration.record), false);
    await assertGone(migration.record.identity.executionId);
    summary.migration = 'failed-and-cleaned';
    console.log('runtime-proof phase backend-failure');
    const backend = await boot(manager, workspaces, runtimes, 'api', async workspace => {
      await writeFile(path.join(workspace, 'apps', 'api', 'main.py'), 'from fastapi import FastAPI\napp = FastAPI()\ndef broken(\n', 'utf8');
    });
    assert.equal(backend.record.failure?.code, 'PREVIEW_BACKEND_START_FAILED', `${backend.record.failure?.message}\n${backend.record.logs.api}`);
    assert.match(`${backend.record.logs.api}\n${backend.record.failure?.message}`, /SyntaxError|Error/);
    assert.equal(runtimeRepairTask('INFRASTRUCTURE_UNAVAILABLE', 1), null);
    assert.equal(runtimeIsReady(backend.record), false);
    await assertGone(backend.record.identity.executionId);
    summary.backendFailure = 'failed-and-cleaned';
    console.log('runtime-proof phase full-stack');
    const app = compileAppSpec({ request: REQUEST });
    const spec = compileBuildSpec({ userId: 'user-proof', interviewId: 'interview-proof', request: REQUEST, decisions: [] });
    const live = await boot(manager, workspaces, runtimes, 'live');
    assert.equal(live.record.status, 'healthy', [live.record.failure?.code, live.record.failure?.message, live.record.logs.router, live.record.logs.web, live.record.logs.api].filter(Boolean).join('\n').slice(-2000));
    assert.equal(live.record.migration.ok, true, live.record.migration.summary);
    assert.equal(live.record.health.database.status, 'healthy');
    assert.equal(live.record.health.backend.status, 'healthy');
    assert.equal(live.record.health.frontend.status, 'healthy');
    assert.ok(live.stages.includes('Preparing preview environment'));
    assert.ok(live.stages.includes('Pulling runtime image'));
    assert.ok(live.stages.includes('Preview ready'));
    const isolation = await manager.isolationReport(live.record.runtimeId);
    assert.equal(isolation.ok, true, isolation.reasons.join('; '));
    assert.equal(isolation.socketAbsent && isolation.databasePrivate && isolation.apiPrivate && isolation.routerLoopback, true);
    await assertNoSecrets(live.record.names.api, 'python');
    await assertNoSecrets(live.record.names.web, 'node');
    await assertNoSecrets(live.record.names.postgres, 'sh');
    const plan = compileAcceptancePlan(app);
    const nonce = `p${Date.now().toString(36)}`;
    const acceptance = await executeAcceptancePlan({
      plan,
      origin: live.record.origin ?? '',
      previewId: live.record.previewId,
      executionId: live.record.identity.executionId,
      revisionId: live.record.identity.revisionId,
      conversationId: live.record.identity.conversationId,
      buildSpecId: spec.id,
      buildSpecVersion: spec.version,
      handlers: projectManagementAdapter(nonce),
    });
    assert.equal(acceptance.ok, true, acceptance.steps.map(step => `${step.id}: ${step.detail}`).concat(acceptance.consoleErrors).join('\n'));
    assert.equal(acceptance.requests.some(request => request.status === 403), true);
    assert.ok(acceptance.shots.some(shot => shot.viewport === 'desktop' && shot.executionId === live.record.identity.executionId));
    assert.ok(acceptance.shots.some(shot => shot.viewport === 'mobile' && !shot.overflow));
    assert.equal(manager.attachBrowser(live.record.runtimeId, 'revision-does-not-match', { ok: true, desktop: true, mobile: true }), false);
    assert.equal(manager.attachBrowser(live.record.runtimeId, live.record.identity.revisionId, { ok: true, desktop: true, mobile: true }), true);
    assert.equal(runtimeIsReady(live.record), true);
    assert.equal(manager.retarget(live.record.identity.executionId, 'b'.repeat(40)), false);
    const probe = await launchPreviewProbe(live.record.previewId);
    assert.equal(probe.ok, true, probe.summary);
    const other = identity('other');
    const otherWorkspace = await mkdtemp(path.join(tmpdir(), 'deplai-preview-'));
    workspaces.push(otherWorkspace);
    const prepared = await manager.prepare({ identity: other, ownerUserId: 'user-proof', ownerLabel: OWNER, workspace: otherWorkspace, controlEnv: CONTROL });
    runtimes.push(prepared.runtimeId);
    assert.equal(prepared.origin, null);
    const foreign = await launchPreviewProbe(prepared.previewId);
    assert.equal(foreign.launched, false);
    assert.throws(() => replaceExecutionShots(other.executionId, acceptance.shots));
    assert.equal(manager.status(live.record.identity.executionId, { userId: 'other-user' }), null);
    assert.equal(manager.status(live.record.identity.executionId, { userId: 'user-proof' })?.origin, live.record.origin);
    const critic = critiqueRenderedPixels({
      spec,
      assumptions: spec.assumptions,
      direction: directionFromSpec(spec),
      shots: acceptance.shots,
      previousFindings: [],
      executionId: live.record.identity.executionId,
      conversationId: live.record.identity.conversationId,
    });
    const passedPixels = await critic;
    assert.equal(passedPixels.pass, true, passedPixels.findings.join('; '));
    assert.deepEqual(codeReview(app, await readFixtureFiles()), []);
    assert.deepEqual(reviewRuntimeEvidence(app, { executionId: live.record.identity.executionId, acceptance: acceptance.flows, health: { database: true, backend: true, frontend: true }, screenshots: acceptance.shots }), []);
    summary.acceptance = 'passed';
    console.log('runtime-proof phase repair');
    const cssPath = path.join(live.workspace, 'apps', 'web', 'app', 'globals.css');
    const originalCss = await readFile(cssPath, 'utf8');
    const before = { postgres: live.record.containerIds.postgres, api: live.record.containerIds.api };
    await writeFile(cssPath, `${originalCss}\nmain{min-width:1800px}\n`, 'utf8');
    await manager.restartService(live.record.runtimeId, 'web');
    assert.equal(live.record.containerIds.postgres, before.postgres);
    assert.equal(live.record.containerIds.api, before.api);
    const broken = await executeAcceptancePlan({
      plan,
      origin: live.record.origin ?? '',
      previewId: live.record.previewId,
      executionId: live.record.identity.executionId,
      revisionId: live.record.identity.revisionId,
      conversationId: live.record.identity.conversationId,
      buildSpecId: spec.id,
      buildSpecVersion: spec.version,
      handlers: projectManagementAdapter(`${nonce}b`),
    });
    assert.equal(broken.ok, false);
    const brokenPixels = await critiqueRenderedPixels({
      spec,
      assumptions: spec.assumptions,
      direction: directionFromSpec(spec),
      shots: broken.shots,
      previousFindings: [],
      executionId: live.record.identity.executionId,
      conversationId: live.record.identity.conversationId,
    });
    assert.equal(brokenPixels.pass, false);
    assert.ok(brokenPixels.findings.some(finding => /overflow/i.test(finding)));
    assert.ok(reviewRuntimeEvidence(app, { executionId: live.record.identity.executionId, acceptance: broken.flows, health: { database: true, backend: true, frontend: true }, screenshots: broken.shots }).length > 0);
    await writeFile(cssPath, originalCss, 'utf8');
    await manager.restartService(live.record.runtimeId, 'web');
    assert.equal(live.record.containerIds.postgres, before.postgres);
    assert.equal(live.record.containerIds.api, before.api);
    const repaired = await executeAcceptancePlan({
      plan,
      origin: live.record.origin ?? '',
      previewId: live.record.previewId,
      executionId: live.record.identity.executionId,
      revisionId: live.record.identity.revisionId,
      conversationId: live.record.identity.conversationId,
      buildSpecId: spec.id,
      buildSpecVersion: spec.version,
      handlers: projectManagementAdapter(`${nonce}c`),
    });
    assert.equal(repaired.ok, true, repaired.steps.map(step => `${step.id}: ${step.detail}`).concat(repaired.consoleErrors).join('\n'));
    const beforeHash = broken.shots.find(shot => shot.viewport === 'mobile')?.sha256;
    const afterHash = repaired.shots.find(shot => shot.viewport === 'mobile')?.sha256;
    assert.ok(beforeHash && afterHash && beforeHash !== afterHash);
    const repairedPixels = await critiqueRenderedPixels({
      spec,
      assumptions: spec.assumptions,
      direction: directionFromSpec(spec),
      shots: repaired.shots,
      previousFindings: brokenPixels.findings,
      executionId: live.record.identity.executionId,
      conversationId: live.record.identity.conversationId,
    });
    assert.equal(repairedPixels.pass, true, repairedPixels.findings.join('; '));
    summary.repair = 'rebuilt-web-and-passed';
    await manager.cleanup(live.record.runtimeId);
    await assertGone(live.record.identity.executionId);
    console.log('runtime-proof phase frontend-failure');
    const frontend = await boot(manager, workspaces, runtimes, 'web', async workspace => {
      await writeFile(path.join(workspace, 'apps', 'web', 'package.json'), '{', 'utf8');
    });
    assert.equal(frontend.record.failure?.code, 'PREVIEW_FRONTEND_BUILD_FAILED', frontend.record.failure?.message);
    assert.match(frontend.record.logs.web, /JSON|package\.json|npm/i);
    assert.equal(runtimeIsReady(frontend.record), false);
    await assertGone(frontend.record.identity.executionId);
    summary.frontendFailure = 'failed-and-cleaned';
    console.log('runtime-proof phase cancel');
    const cancelController = new AbortController();
    const cancel = await boot(manager, workspaces, runtimes, 'stop', undefined, cancelController.signal, stage => {
      if (stage === 'Starting Next.js') setTimeout(() => cancelController.abort(), 8_000);
    });
    assert.notEqual(cancel.record.status, 'healthy');
    assert.equal(runtimeIsReady(cancel.record), false);
    assert.equal(manager.attachBrowser(cancel.record.runtimeId, cancel.record.identity.revisionId, { ok: true, desktop: true, mobile: true }), false);
    await assertGone(cancel.record.identity.executionId);
    summary.cancel = cancel.record.cancelled ? 'cancelled-and-cleaned' : 'stopped-and-cleaned';
    console.log(JSON.stringify({ runtimeProof: summary }));
  } catch (error) {
    failure = error;
  } finally {
    for (const runtimeId of runtimes) await manager.cleanup(runtimeId).catch(() => undefined);
    await cleanupOrphans({ owner: OWNER, olderThanMs: 0, activeExecutionIds: [] });
    await runDocker(['volume', 'rm', '-f', CACHE.pip, CACHE.npm], { timeoutMs: 30_000 });
    for (const workspace of workspaces) await rm(workspace, { recursive: true, force: true });
    const left = await runDocker(dockerListArgs('container', ['label=deplai.preview=true', `label=deplai.owner=${OWNER}`]), { timeoutMs: 20_000 });
    const networks = await runDocker(dockerListArgs('network', ['label=deplai.preview=true', `label=deplai.owner=${OWNER}`]), { timeoutMs: 20_000 });
    const volumes = await runDocker(dockerListArgs('volume', ['label=deplai.preview=true', `label=deplai.owner=${OWNER}`]), { timeoutMs: 20_000 });
    assert.equal(left.text.trim(), '');
    assert.equal(networks.text.trim(), '');
    assert.equal(volumes.text.trim(), '');
    assert.equal(openBrowserCount(), 0);
    if (!failure) await stopAllActive();
  }
  if (failure) throw failure;
});

async function boot(
  manager: PreviewRuntimeManager,
  workspaces: string[],
  runtimes: string[],
  suffix: string,
  mutate?: (workspace: string) => Promise<void>,
  signal?: AbortSignal,
  onStage?: (stage: string) => void,
) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'deplai-preview-'));
  workspaces.push(workspace);
  await copyFixture(workspace);
  if (mutate) await mutate(workspace);
  const stages: string[] = [];
  const record = await manager.start({
    identity: identity(suffix),
    ownerUserId: 'user-proof',
    ownerLabel: OWNER,
    workspace,
    signal,
    controlEnv: CONTROL,
    cache: CACHE,
    onCheckpoint: notice => {
      if (notice.taskTitle) stages.push(notice.taskTitle);
      onStage?.(notice.taskTitle ?? '');
    },
  });
  runtimes.push(record.runtimeId);
  return { record, stages, workspace };
}

function identity(suffix: string): PreviewIdentity {
  const token = `proof${suffix}`.replace(/[^A-Za-z0-9]/g, '').slice(0, 20);
  return {
    projectId: `project-${token}`,
    conversationId: `conversation-${token}`,
    executionId: `execution-${token}`,
    specVersion: 1,
    revisionId: `${token}${'abc123def456abc123def456abc123def456abcd'}`.slice(0, 40),
  };
}

async function assertGone(executionId: string): Promise<void> {
  for (const kind of ['container', 'network', 'volume'] as const) {
    const listed = await runDocker(dockerListArgs(kind, ['label=deplai.preview=true', `label=deplai.execution=${executionId}`]), { timeoutMs: 20_000 });
    assert.equal(listed.text.trim(), '', `${kind} remained for ${executionId}`);
  }
}

async function assertNoSecrets(name: string, shell: 'python' | 'node' | 'sh'): Promise<void> {
  const command = shell === 'python'
    ? ['python', '-c', 'import os; banned=["OPENROUTER_API_KEY","AI_CREDENTIAL_ENCRYPTION_KEY","MYSQL_PASSWORD","MYSQL_ROOT_PASSWORD","AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","GITHUB_TOKEN","GH_TOKEN"]; print("KEYS", ",".join(k for k in banned if k in os.environ)); print("SOCKET", os.path.exists("/var/run/docker.sock"))']
    : shell === 'node'
      ? ['node', '-e', 'const fs=require("fs"); const banned=["OPENROUTER_API_KEY","AI_CREDENTIAL_ENCRYPTION_KEY","MYSQL_PASSWORD","MYSQL_ROOT_PASSWORD","AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","GITHUB_TOKEN","GH_TOKEN"]; console.log("KEYS", banned.filter(k=>process.env[k]).join(",")); console.log("SOCKET", fs.existsSync("/var/run/docker.sock") ? "True" : "False");']
      : ['sh', '-c', 'if [ -S /var/run/docker.sock ]; then echo SOCKET True; else echo SOCKET False; fi; echo KEYS $(env | cut -d= -f1 | grep -E "OPENROUTER_API_KEY|AI_CREDENTIAL_ENCRYPTION_KEY|MYSQL_PASSWORD|MYSQL_ROOT_PASSWORD|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN" || true)'];
  const result = await runDocker(['exec', name, ...command], { timeoutMs: 20_000 });
  assert.equal(result.ok, true, result.text);
  const keys = result.text.split(/\r?\n/).find(line => line.startsWith('KEYS')) ?? 'KEYS missing';
  assert.equal(keys.replace(/^KEYS/, '').trim(), '');
  assert.match(result.text, /SOCKET False/);
}
