import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { clarify } from './assumption-policy';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { BuildBlocked, runBuildPipeline } from './build-pipeline';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService } from './conversation-service';
import { ConversationAccessError, type ExecutionProgress } from './conversation-types';
import { parseExecutionProgress, reduceProgress, type ProgressSignal } from './execution-progress';
import { bindExecutionRecorder, type ExecutionCheckpoint } from './execution-diagnostics';
import { acceptInterview, type InterviewAnswer } from './product-interview';
import { dockerListArgs, runDocker } from './preview-docker';
import { previewMountDecision } from './preview-frame';
import { getRuntimeByPreview, listRuntimes } from './preview-registry';
import { PreviewRuntimeManager } from './preview-runtime';
import { copyFixture, readFixtureFiles } from './runtime-fixture';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const executions: string[] = [];
const worktrees: string[] = [];

test('a production application build reaches runtime, browser acceptance, and the ready gate', { timeout: 2_700_000 }, async () => {
  const fixture = await readFixtureFiles();
  const userId = 'user-prod-preview';
  const service = createConversationService(createMemoryConversationDatabase());
  const conversation = await service.create(userId);
  const interview = acceptInterview(userId, REQUEST, JSON.stringify(clarify(REQUEST)));
  const answers: InterviewAnswer[] = interview.questions.map(question => ({ questionId: question.id, choice: question.recommendationId }));
  await service.beginRequest(userId, conversation.id, REQUEST);
  await service.saveClarification(userId, conversation.id, interview, REQUEST);
  await service.beginRun(userId, conversation.id, interview.id, answers);
  let progress: ExecutionProgress | null = null;
  const stages: string[] = [];
  const delivered = await runBuildPipeline({
    userId,
    interviewId: interview.id,
    answers,
    guidelines: {},
    conversationId: conversation.id,
    agentModel: stubModel(fixture),
    recordExecution: async (checkpoint) => {
      executions.push(checkpoint.executionId);
      await bindExecutionRecorder(service)(checkpoint);
    },
    applyProgress: async (signal) => {
      if (signal.kind === 'progress' && signal.taskTitle) stages.push(signal.taskTitle);
      const reduced = reduceProgress(progress, signal);
      progress = reduced.progress;
    },
    onWorktree: async (root) => {
      worktrees.push(root);
      await copyFixture(root);
    },
  });
  assert.equal(delivered.status, 'ready');
  assert.match(delivered.preview.url, /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.match(delivered.preview.url, new RegExp(`#execution=${delivered.diagnostics.executionId}`));
  const revision = new URL(delivered.preview.url).hash.match(/revision=([A-Za-z0-9]+)/)?.[1] ?? '';
  assert.ok(revision.length >= 8);
  assert.equal(previewMountDecision({ previewUrl: delivered.preview.url, executionId: delivered.diagnostics.executionId }).mount, true);
  assert.equal(previewMountDecision({ previewUrl: delivered.preview.url, executionId: 'execution-late' }).mount, false);
  assert.equal(delivered.quality.runtime, true);
  assert.equal(delivered.quality.visual, true);
  assert.equal(delivered.quality.code, true);
  assert.equal(delivered.quality.product, true);
  const health = jsonFile(delivered, '.deplai/runtime-health.json');
  assert.equal(health.staticHtml, false);
  assert.equal(health.migrationPassed, true);
  assert.equal(health.browserPassed, true);
  assert.equal(health.desktopScreenshot, true);
  assert.equal(health.mobileScreenshot, true);
  assert.equal(health.revisionMatches, true);
  assert.equal(health.isolationOk, true);
  assert.equal(JSON.stringify(health).includes('admin-preview'), false);
  assert.equal(JSON.stringify(health).includes('postgresql://'), false);
  const acceptance = jsonFile(delivered, '.deplai/acceptance-report.json');
  const steps = acceptance.steps as Array<{ id: string; status: string }>;
  assert.equal(acceptance.ok, true);
  for (const id of ['auth-context', 'reload', 'role-boundary', 'mobile']) {
    assert.equal(steps.find(step => step.id === id)?.status, 'passed', id);
  }
  assert.ok(steps.some(step => step.id.includes('create') && step.status === 'passed'));
  assert.ok(delivered.diagnostics.screenshots.some(shot => shot.viewport === 'desktop' && shot.byteLength > 32));
  assert.ok(delivered.diagnostics.screenshots.some(shot => shot.viewport === 'mobile' && shot.byteLength > 32));
  assert.equal(delivered.diagnostics.events.includes('ProductReviewStarted'), true);
  assert.equal(delivered.diagnostics.events.includes('VisualReviewStarted'), true);
  assert.equal(delivered.diagnostics.events.includes('CodeReviewStarted'), true);
  const restored = parseExecutionProgress(JSON.parse(JSON.stringify(progress)));
  assert.ok(restored?.history.some(item => item.label === 'Starting FastAPI'));
  assert.ok(restored?.history.some(item => item.label === 'Running browser checks'));
  assert.ok(stages.includes('Starting FastAPI'));
  assert.ok(stages.includes('Running browser checks'));
  const runtime = getRuntimeByPreview(delivered.preview.id);
  assert.equal(runtime?.status, 'healthy');
  const origin = runtime?.origin ?? '';
  await service.remove(userId, conversation.id);
  await assert.rejects(() => service.workspace(userId, conversation.id), (error: unknown) => error instanceof ConversationAccessError && error.status === 404);
  assert.notEqual(getRuntimeByPreview(delivered.preview.id)?.status, 'healthy');
  assert.equal(new PreviewRuntimeManager().attachBrowser(runtime?.runtimeId ?? 'missing', revision, { ok: true, desktop: true, mobile: true }), false);
  await assertGone(delivered.diagnostics.executionId);
  await assert.rejects(() => fetch(`${origin}/health`));
  assert.equal(previewMountDecision({ previewUrl: delivered.preview.url, executionId: delivered.diagnostics.executionId }).mount, true);
});

test('cancelling a production application build during preview startup cleans the runtime', { timeout: 1_200_000 }, async () => {
  const fixture = await readFixtureFiles();
  const userId = 'user-prod-cancel';
  const service = createConversationService(createMemoryConversationDatabase());
  const conversation = await service.create(userId);
  const interview = acceptInterview(userId, REQUEST, JSON.stringify(clarify(REQUEST)));
  const answers: InterviewAnswer[] = interview.questions.map(question => ({ questionId: question.id, choice: question.recommendationId }));
  await service.beginRequest(userId, conversation.id, REQUEST);
  await service.saveClarification(userId, conversation.id, interview, REQUEST);
  await service.beginRun(userId, conversation.id, interview.id, answers);
  const controller = new AbortController();
  const statuses: string[] = [];
  let executionId = '';
  let progress: ExecutionProgress | null = null;
  await assert.rejects(() => runBuildPipeline({
    userId,
    interviewId: interview.id,
    answers,
    guidelines: {},
    conversationId: conversation.id,
    agentModel: stubModel(fixture),
    signal: controller.signal,
    recordExecution: async (checkpoint: ExecutionCheckpoint) => {
      executionId = checkpoint.executionId;
      executions.push(checkpoint.executionId);
      statuses.push(checkpoint.status);
      await bindExecutionRecorder(service)(checkpoint);
    },
    applyProgress: async (signal: ProgressSignal) => {
      if (signal.kind === 'progress' && signal.taskTitle === 'Starting PostgreSQL') controller.abort();
      const reduced = reduceProgress(progress, signal);
      progress = reduced.progress;
    },
    onWorktree: async (root) => {
      worktrees.push(root);
      await copyFixture(root);
    },
  }), (error: unknown) => error instanceof BuildBlocked && error.code === 'AGENT_CANCELLED');
  assert.equal(statuses.includes('ready'), false);
  assert.equal(statuses.includes('blocked'), true);
  const restored = parseExecutionProgress(JSON.parse(JSON.stringify(progress)));
  assert.ok(restored?.history.some(item => item.label === 'Starting PostgreSQL'));
  assert.notEqual(restored?.checkpoint, 'ready');
  await assertGone(executionId);
  const loaded = await service.workspace(userId, conversation.id);
  assert.equal(loaded.executions.some(item => item.status === 'ready'), false);
  assert.equal(loaded.executions.some(item => item.status === 'blocked'), true);
});

after(async () => {
  const manager = new PreviewRuntimeManager();
  for (const runtime of listRuntimes()) {
    if (executions.includes(runtime.identity.executionId)) await manager.cleanup(runtime.runtimeId).catch(() => undefined);
  }
  for (const executionId of executions) await removeExecution(executionId).catch(() => undefined);
  for (const root of worktrees) await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

function stubModel(fixture: Record<string, string>): AgentModel {
  return { async complete(input) {
    const blob = input.messages.map(message => message.content).join('\n');
    const wrote = (file: string) => input.messages.some(message => message.role === 'tool' && message.content === `Updated ${file}`);
    const expected = listed(blob, 'Expected artifacts:', 'Acceptance:').filter(item => item !== 'none');
    const pending = expected.find(file => !wrote(file));
    if (pending) return write(pending, contentsFor(pending, fixture));
    const verification = listed(blob, 'Verification commands:', 'The runtime executes').flatMap(command => command.split(' ').filter(part => /\.[A-Za-z0-9]+$/.test(part)));
    const missing = verification.find(file => !wrote(file) && !expected.includes(file));
    if (missing) return write(missing, contentsFor(missing, fixture));
    return done('implemented');
  } };
}

function write(file: string, content: string): AgentModelTurn {
  return { text: '', toolCalls: [{ id: 'w', name: 'write', arguments: { path: file, content } }], usage: { inputTokens: 20, outputTokens: 20, cachedTokens: 0 } };
}

function done(summary: string): AgentModelTurn {
  return { text: '', finishReason: 'stop', toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }], usage: { inputTokens: 20, outputTokens: 8, cachedTokens: 0 } };
}

function listed(blob: string, start: string, end: string): string[] {
  const section = blob.split(start)[1]?.split(end)[0] ?? '';
  return [...section.matchAll(/^- (.+)$/gm)].map(match => match[1].trim());
}

function contentsFor(file: string, fixture: Record<string, string>): string {
  if (fixture[file]) return fixture[file];
  if (file.endsWith('schema.test.js') || file.endsWith('page.test.js')) {
    return "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst fs = require('node:fs');\ntest('artifact exists', () => {\n  assert.equal(fs.existsSync('database/schema.sql') || fs.existsSync('apps/web/app/page.tsx'), true);\n});\n";
  }
  if (file.endsWith('test_api.py')) return 'def test_api_file_exists():\n    from pathlib import Path\n    assert Path("apps/api/main.py").exists()\n';
  if (file.endsWith('auth.py')) return 'def require_role(role: str, allowed: str) -> bool:\n    return role == allowed\n';
  if (file.endsWith('accept.test.ts')) return "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('acceptance file is present', () => { assert.equal(1, 1); });\n";
  if (file.endsWith('runtime.yaml')) return 'services:\n  - postgres\n  - api\n  - web\n';
  if (file.endsWith('flow.spec.ts')) return 'export const flow = "runtime-acceptance";\n';
  if (file.endsWith('.tsx') || file.endsWith('.ts')) return 'export const marker = "generated";\n';
  return 'generated\n';
}

function jsonFile(delivered: { files: Array<{ path: string; contents: string }> }, filePath: string): Record<string, unknown> {
  const file = delivered.files.find(item => item.path === filePath);
  assert.ok(file, filePath);
  return JSON.parse(file.contents) as Record<string, unknown>;
}

async function removeExecution(executionId: string): Promise<void> {
  for (const kind of ['container', 'network', 'volume'] as const) {
    const listed = await runDocker(dockerListArgs(kind, ['label=deplai.preview=true', `label=deplai.execution=${executionId}`]), { timeoutMs: 20_000 });
    const ids = listed.text.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    if (!ids.length) continue;
    const args = kind === 'container' ? ['rm', '-f', ...ids] : kind === 'network' ? ['network', 'rm', ...ids] : ['volume', 'rm', ...ids];
    await runDocker(args, { timeoutMs: 30_000 });
  }
}

async function assertGone(executionId: string): Promise<void> {
  if (!executionId) return;
  for (const kind of ['container', 'network', 'volume'] as const) {
    const listed = await runDocker(dockerListArgs(kind, ['label=deplai.preview=true', `label=deplai.execution=${executionId}`]), { timeoutMs: 20_000 });
    assert.equal(listed.text.trim(), '', `${kind} remained for ${executionId}: ${listed.text}`);
  }
}
