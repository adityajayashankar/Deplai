import { agentConversations } from './agent-conversations';
import { beginConversationWork, conversationClosed, rejectIfClosed } from './conversation-activity';
import { harnessGuidelines } from './build-harness';
import { completeBuildStageDetailed, completeHarness, createProductionBuildAgent } from './build-harness-service';
import { BuildBlocked, BuildPaused, runBuildPipelineWithModel, type ModifySeed } from './build-pipeline';
import { PRODUCT_SPEC_ARTIFACT } from './v1/pipeline';
import { bindExecutionRecorder, sanitizeDiagnostics } from './execution-diagnostics';
import { specHistory } from './build-spec';
import { conversationError } from './conversation-http';
import { retainConversationRun } from './conversation-runs';
import { ConversationAccessError, ConversationRequestError } from './conversation-types';
import { acceptedAnswers } from './conversation-view';
import { restoreInterview, takeAnswers, type InterviewAnswer } from './product-interview';
import { productionRevisionStore } from './revision-store';
import { composeFixSeed } from './fix-seed';
import { executeChat } from '@/lib/ai-platform/gateway';
import { gatewayEvaluatorModel } from './critics/evaluators';
import { evaluationRecorder, taskTelemetryRecorder } from './v1/telemetry-store';

type ConversationService = ReturnType<typeof agentConversations>;

/** nextjs-v1 is the default builder. DEPLAI_BUILD_STACK=legacy keeps the previous multi-service path. */
export function buildStack(env: NodeJS.ProcessEnv = process.env): 'nextjs-v1' | 'legacy' {
  return env.DEPLAI_BUILD_STACK === 'legacy' ? 'legacy' : 'nextjs-v1';
}
type BegunRun = Awaited<ReturnType<ConversationService['beginRun']>>;

export async function executeBuild(userId: string, conversationId: string, interviewId: string, answers: InterviewAnswer[], options: { retry?: boolean; fixOf?: string } = {}) {
  const service = agentConversations();
  let started = false;
  try {
    const begun = await service.beginRun(userId, conversationId, interviewId, answers, options);
    started = true;
    const replayed = options.retry || begun.fixTarget ? acceptedAnswers(begun.clarification) : answers;
    return await finishAcceptedBuild(service, userId, conversationId, interviewId, replayed, begun);
  } catch (error) {
    return failedBuild(service, userId, conversationId, error, started);
  }
}

/** Applies one change request to a finished nextjs-v1 build, seeded from that build's final revision. */
export async function executeModify(userId: string, conversationId: string, executionId: string, request: string) {
  const service = agentConversations();
  let started = false;
  try {
    if (buildStack() !== 'nextjs-v1') throw new ConversationRequestError(409, 'Changing a finished build needs the Next.js builder.');
    const begun = await service.beginModify(userId, conversationId, executionId, request);
    started = true;
    const target = begun.modifyTarget.execution;
    const revisions = productionRevisionStore();
    const head = (await revisions.heads([target.id]))[target.id];
    if (!head) throw new BuildBlocked('This build has no stored source revision, so it cannot be changed in place. Send a new request instead.');
    if (!(await revisions.readArtifact(userId, target.id, PRODUCT_SPEC_ARTIFACT))) {
      throw new BuildBlocked('This build was made by the previous builder and cannot be changed in place. Send a new request instead.');
    }
    const modifySeed: ModifySeed = { parentExecutionId: target.id, projectId: head.projectId, seedRevisionId: head.revisionId, request: begun.modifyTarget.request };
    return await finishAcceptedBuild(service, userId, conversationId, begun.clarification.id, acceptedAnswers(begun.clarification), begun, modifySeed);
  } catch (error) {
    return failedBuild(service, userId, conversationId, error, started);
  }
}

/** Continue a build that has already entered `writing`. The caller returns the writing workspace. */
export function continueResolvedBuild(userId: string, conversationId: string, interviewId: string, answers: InterviewAnswer[], begun: BegunRun) {
  const service = agentConversations();
  void retainConversationRun(conversationId, (async () => {
    try {
      await finishAcceptedBuild(service, userId, conversationId, interviewId, answers, begun);
    } catch (error) {
      await failedBuild(service, userId, conversationId, error, true);
    }
  })());
}

async function finishAcceptedBuild(service: ConversationService, userId: string, conversationId: string, interviewId: string, answers: InterviewAnswer[], begun: BegunRun, modifySeed?: ModifySeed) {
  const work = beginConversationWork(conversationId);
  try {
  if (work.signal.aborted || conversationClosed(conversationId)) throw new ConversationAccessError(404);
  restoreInterview(userId, {
    id: begun.clarification.id,
    understanding: begun.clarification.understanding,
    questions: begun.clarification.questions,
  }, begun.clarification.requestText);
  const confirmed = takeAnswers(userId, interviewId, answers);
  const guidelines = await rejectIfClosed(conversationId, work.signal, harnessGuidelines({ request: confirmed.request, decisions: confirmed.decisions }, (call) => completeHarness(userId, call)));
  const agent = await rejectIfClosed(conversationId, work.signal, createProductionBuildAgent(userId));
  const revisions = productionRevisionStore();
  const fixSeed = begun.fixTarget ? await composeFixSeed(revisions, userId, begun.fixTarget) : undefined;
  const codebase = await runBuildPipelineWithModel({
    userId,
    interviewId,
    answers,
    guidelines,
    conversationId,
    organizationId: agent.organizationId,
    agentModel: agent.model,
    complete: (call) => completeBuildStageDetailed(userId, call),
    recordExecution: bindExecutionRecorder(service),
    applyProgress: async (signal) => { await service.applyProgress(userId, signal); },
    signal: work.signal,
    onWorktree: (root) => work.trackWorktree(root),
    onPreview: (id) => work.trackPreview(id),
    revisions,
    fixSeed,
    modifySeed,
    stack: buildStack(),
    evaluator: gatewayEvaluatorModel(executeChat, { userId, organizationId: agent.organizationId }),
    v1Telemetry: (executionId) => ({ recordTask: taskTelemetryRecorder(executionId), recordEvaluation: evaluationRecorder(executionId) }),
  });
  if (work.signal.aborted || conversationClosed(conversationId)) throw new ConversationAccessError(404);
  const spec = specHistory(userId, interviewId).at(-1);
  if (!spec) throw new Error('Build specification was not recorded.');
  await service.completeRun({
    userId,
    conversationId,
    clarificationId: interviewId,
    spec: spec as unknown as Record<string, unknown>,
    executionId: codebase.diagnostics.executionId,
    previewId: codebase.preview.id,
    previewUrl: codebase.preview.url,
    note: codebase.note,
    summary: codebase.diagnostics.plannerSummary,
    quality: Object.fromEntries(Object.entries(codebase.quality).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')),
    events: codebase.diagnostics.events,
    decisions: codebase.decisions,
    codebaseId: codebase.diagnostics.codebaseId,
    filePaths: codebase.files.map((file) => file.path),
    diagnostics: sanitizeDiagnostics(null, codebase.diagnostics.agentTraces, false),
  });
  const workspace = await service.workspace(userId, conversationId);
  if (workspace.conversation.status !== 'done') return { status: 409, body: { error: 'Stopped.', status: 'blocked' as const, workspace } };
  return { status: 200, body: { codebase, workspace, model: 'z-ai/glm-5.3-flash' } };
  } finally {
    work.release();
  }
}

async function failedBuild(service: ConversationService, userId: string, conversationId: string, error: unknown, started: boolean) {
  const message = error instanceof Error ? error.message : 'The codebase could not be written.';
  const paused = error instanceof BuildPaused;
  if (started && !(error instanceof ConversationAccessError) && !(error instanceof ConversationRequestError && error.status === 409)) {
    await service.failRequest(userId, conversationId, message, paused ? 'paused' : 'blocked').catch(() => undefined);
  }
  const workspace = started ? await service.workspace(userId, conversationId).catch(() => null) : null;
  const body = conversationError(error, 'The codebase could not be written.');
  const state = paused ? 'paused' as const : error instanceof BuildBlocked ? 'blocked' as const : undefined;
  return { status: paused ? 409 : body.status, body: { error: body.error, ...(state ? { status: state } : {}), ...(workspace ? { workspace } : {}) } };
}
