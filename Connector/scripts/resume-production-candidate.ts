import { loadEnvConfig } from '@next/env';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compileBuildSpec } from '../src/lib/deplai-build/build-spec';
import { createProductionBuildAgent } from '../src/lib/deplai-build/build-harness-service';
import { executeBuildTask, readWorktreeFiles } from '../src/lib/deplai-build/task-executor';
import { compileImplementationPlanFromRequest, contractFiles, specialistBriefing } from '../src/lib/deplai-build/task-compiler';
import { closeDatabase, storedCandidate } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);
const request = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

async function main(): Promise<void> {
  const stored = await storedCandidate(process.argv);
  const positional = process.argv.slice(2).filter((value, index, all) => !value.startsWith('--') && !['--execution', '--revision'].includes(all[index - 1] ?? ''));
  const workspace = stored?.workspace ?? positional[0];
  const stage = (stored ? positional[0] : positional[1]) ?? 'task-auth';
  if (!workspace) throw new Error('Pass --execution <id> [--revision <digest>] [stage] or a local failed candidate snapshot path.');
  const userId = stored?.userId ?? 'ae85e45b-e371-487c-afb8-e3c1b8cd1289';
  if (stored) process.stdout.write(`${JSON.stringify({ event: 'materialized', executionId: stored.executionId, revisionId: stored.revisionId, kind: stored.kind, workspace })}\n`);
  const spec = compileBuildSpec({ userId, interviewId: 'diagnostic-resume', request, decisions: [] });
  const plan = compileImplementationPlanFromRequest(request);
  if (process.argv.includes('--refresh-contracts')) {
    for (const [relative, contents] of Object.entries(contractFiles(plan))) {
      await writeFile(path.join(workspace, ...relative.split('/')), contents, 'utf8');
    }
  }
  const task = plan.tasks.find(item => item.id === stage);
  if (!task) throw new Error(`Unknown stage ${stage}.`);
  const files = await readWorktreeFiles(workspace);
  const digest = createHash('sha256');
  for (const name of Object.keys(files).filter(name => !name.startsWith('.deplai-runtime/') && (!name.startsWith('.deplai/') || name.startsWith('.deplai/contracts/'))).sort()) digest.update(name).update('\0').update(files[name]).update('\0');
  const agent = await createProductionBuildAgent(userId);
  const result = await executeBuildTask({
    task,
    model: agent.model,
    conversationId: 'diagnostic-resume',
    buildSpecId: spec.id,
    buildSpecVersion: spec.version,
    executionId: `diagnostic-${Date.now()}`,
    scope: { owner_user_id: userId, organization_id: agent.organizationId, project_id: spec.id, session_id: 'diagnostic-resume' },
    revision: digest.digest('hex'),
    worktreeRoot: workspace,
    briefing: specialistBriefing(task, plan),
    architectureSummary: '',
    onActivity: notice => {
      if (notice.activity !== 'requesting_model' && notice.activity !== 'model_responded') {
        process.stdout.write(`${JSON.stringify({ event: 'stage', activity: notice.activity, target: notice.target ?? null })}\n`);
      }
    },
  });
  process.stdout.write(`${JSON.stringify({ taskId: task.id, status: result.status, code: result.code, changed: result.trace.filesChanged, checks: result.trace.verificationRuns.map(item => ({ command: item.command, state: item.state, summary: (item.summary ?? '').slice(-1200) })) })}\n`);
  if (result.status !== 'completed') process.exitCode = 1;
}

void main().finally(() => closeDatabase());
