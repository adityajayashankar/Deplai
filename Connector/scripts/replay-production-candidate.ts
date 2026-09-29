import { loadEnvConfig } from '@next/env';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compileBuildSpec } from '../src/lib/deplai-build/build-spec';
import { runApplicationPreviewGate } from '../src/lib/deplai-build/application-preview-gate';
import { compileImplementationPlanFromRequest, contractFiles } from '../src/lib/deplai-build/task-compiler';
import { createProductionBuildAgent } from '../src/lib/deplai-build/build-harness-service';
import type { TaskAgentTrace } from '../src/lib/deplai-build/task-executor';
import { closeDatabase, storedCandidate } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);

const request = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';
const DEFAULT_USER = 'ae85e45b-e371-487c-afb8-e3c1b8cd1289';

async function main() {
const stored = await storedCandidate(process.argv);
const workspace = stored?.workspace ?? (process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null);
if (!workspace) throw new Error('Pass --execution <id> [--revision <digest>] or the path to a local failed candidate snapshot.');
const userId = stored?.userId ?? DEFAULT_USER;
const spec = compileBuildSpec({ userId, interviewId: 'diagnostic-replay', request, decisions: [] });
if (stored) process.stdout.write(`${JSON.stringify({ event: 'materialized', executionId: stored.executionId, revisionId: stored.revisionId, kind: stored.kind, workspace })}\n`);
const traces: TaskAgentTrace[] = [];
try {
  const plan = compileImplementationPlanFromRequest(request);
  if (process.argv.includes('--refresh-contracts')) {
    const contract = contractFiles(plan)['.deplai/contracts/api.openapi.json'];
    await writeFile(path.join(workspace, '.deplai', 'contracts', 'api.openapi.json'), contract, 'utf8');
  }
  const repair = process.argv.includes('--repair') ? await createProductionBuildAgent(userId) : null;
  const executionId = `replay-${Date.now()}`;
  const result = await runApplicationPreviewGate({
    userId,
    conversationId: 'diagnostic-replay',
    executionId,
    spec,
    decisions: [],
    workspace,
    revisionId: stored?.revisionId ?? 'a'.repeat(64),
    controlEnv: process.env,
    traces,
    onNotice: notice => {
      if (notice.taskId?.startsWith('task-repair-') && notice.activity !== 'requesting_model' && notice.activity !== 'model_responded') {
        process.stdout.write(`${JSON.stringify({ event: 'diagnostic-repair', activity: notice.activity, target: notice.target ?? null })}\n`);
      }
    },
    ...(repair && plan.artifact ? {
      model: repair.model,
      architectureArtifact: plan.artifact,
      scope: { owner_user_id: userId, organization_id: repair.organizationId, project_id: spec.id, session_id: executionId },
    } : {}),
  });
  process.stdout.write(`${JSON.stringify({ ready: true, revisionId: result.revisionId, acceptance: result.acceptance, dimensions: result.dimensions, traces: traces.map(trace => ({ taskId: trace.taskId, status: trace.status, code: trace.code, filesChanged: trace.filesChanged })) })}\n`);
} catch (error) {
  const failure = error as { code?: string; message?: string };
  process.stderr.write(`${JSON.stringify({ ready: false, code: failure.code ?? null, message: failure.message ?? 'Preview failed.', traces: traces.map(trace => ({ taskId: trace.taskId, status: trace.status, code: trace.code, filesRead: trace.filesRead, filesChanged: trace.filesChanged, modelCalls: trace.modelCalls, toolCallsUsed: trace.toolCallsUsed, finishReasons: trace.finishReasonsSeen, iterationsUsed: trace.iterationsUsed })) })}\n`);
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
}

void main();
