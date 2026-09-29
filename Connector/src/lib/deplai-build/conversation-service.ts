import { randomUUID } from 'node:crypto';
import { cancelConversationWork, conversationClosed, discardTrackedWorktrees, forgetConversationRuntime, sealConversation, trackedPreviews } from './conversation-activity';
import { conversationEvent } from './conversation-log';
import type { ConversationDatabase, ConversationTx } from './conversation-memory';
import { clearExecutionShots } from './preview-browser';
import { revokePreview } from './preview-app';
import { conversationTitle } from './conversation-view';
import { failureCodeFromMessage, taskIdFromMessage } from './execution-failure';
import { leaseOwned } from './execution-lease';
import { abandonStaleProgress, closeProgress, reduceProgress, type ProgressSignal } from './execution-progress';
import type {
  ClarificationRecord,
  CodeFile,
  ConversationAnswer,
  ConversationQuestion,
  ConversationRecord,
  ConversationStatus,
  ConversationWorkspace,
  ExecutionDiagnostics,
  ExecutionProgress,
  ExecutionRecord,
  MessageKind,
  MessageRecord,
  SpecRecord,
} from './conversation-types';
import { ConversationAccessError, ConversationRequestError } from './conversation-types';
import type { RevisionStore } from './revision-store';
import { executionBaselineFile, executionRevisionArchive, executionRevisionFile, executionRevisionView, revisionSummaries, type ExecutionRevisionView, type RevisionArchive, type RevisionFileContent } from './revision-view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const MESSAGE_LIMIT = 400;

type Log = (event: string, fields?: Record<string, string | number | null>) => void;

type ServiceOptions = {
  now?: () => string;
  id?: () => string;
  /** Legacy `.build-codebases` copy, read only when an execution has no durable revision. */
  readFiles?: (userId: string, codebaseId: string) => CodeFile[];
  hasFiles?: (userId: string, codebaseId: string) => boolean;
  writeFiles?: (userId: string, codebaseId: string, files: CodeFile[]) => void;
  onFiles?: (userId: string, execution: ExecutionRecord, files: CodeFile[]) => void;
  onDelete?: (plan: ConversationDeletion) => Promise<void>;
  revisions?: RevisionStore;
  log?: Log;
};

export type ConversationDeletion = {
  userId: string;
  conversationId: string;
  hadActiveExecution: boolean;
  executions: ExecutionRecord[];
  exclusiveCodebases: string[];
};

export type ClarificationInput = {
  id: string;
  understanding: string;
  questions: ConversationQuestion[];
};

export type RecordedExecution = {
  userId: string;
  conversationId: string;
  clarificationId: string;
  executionId: string;
  spec: Record<string, unknown>;
  summary: string;
  decisions: Array<{ question: string; answer: string }>;
  events: string[];
  status: 'running' | 'blocked' | 'failed' | 'paused';
  diagnostics: ExecutionDiagnostics | null;
  progress?: ExecutionProgress | null;
};

export type CompletedExecution = {
  userId: string;
  conversationId: string;
  clarificationId: string;
  spec: Record<string, unknown>;
  executionId: string;
  previewId: string | null;
  previewUrl: string | null;
  note: string;
  summary: string;
  quality: Record<string, boolean> | null;
  events: string[];
  decisions: Array<{ question: string; answer: string }>;
  codebaseId: string;
  filePaths: string[];
  /** Sanitized task traces and verification runs of the Ready build. */
  diagnostics?: ExecutionDiagnostics | null;
};

export function createConversationService(db: ConversationDatabase, options: ServiceOptions = {}) {
  const now = options.now ?? (() => new Date().toISOString());
  const id = options.id ?? (() => randomUUID());
  const log = options.log ?? conversationEvent;
  const readFiles = options.readFiles ?? (() => []);
  const hasFiles = options.hasFiles ?? ((userId: string, codebaseId: string) => readFiles(userId, codebaseId).length > 0);
  const writeFiles = options.writeFiles;
  const onFiles = options.onFiles;
  const onDelete = options.onDelete;
  const revisions = options.revisions;
  const restoredPreviews = new Set<string>();

  function closed(conversationId: string) {
    return db.sealed(conversationId) || conversationClosed(conversationId);
  }

  async function owned(tx: ConversationTx, userId: string, conversationId: string) {
    const row = await tx.lock(conversationId);
    if (!row) throw new ConversationAccessError(404);
    if (row.userId !== userId) throw new ConversationAccessError(403);
    if (closed(conversationId)) throw new ConversationAccessError(404);
    return row;
  }

  async function snapshot(tx: ConversationTx, conversation: ConversationRecord): Promise<Omit<ConversationWorkspace, 'revisions'>> {
    const [messages, clarifications, specs, executions] = await Promise.all([
      tx.messages(conversation.id),
      tx.clarifications(conversation.id),
      tx.specs(conversation.id),
      tx.executions(conversation.id),
    ]);
    return { conversation, messages, clarifications, specs, executions };
  }

  function legacyFiles(userId: string, execution: ExecutionRecord): CodeFile[] {
    try {
      return readFiles(userId, execution.codebaseId).filter((file) => SAFE_PATH.test(file.path)).slice(0, 200);
    } catch {
      return [];
    }
  }

  function hasLegacyFiles(userId: string, execution: ExecutionRecord) {
    try {
      return hasFiles(userId, execution.codebaseId);
    } catch {
      return false;
    }
  }

  async function ownedExecution(userId: string, conversationId: string, executionId: string) {
    if (!UUID.test(executionId)) throw new ConversationAccessError(404);
    return db.transaction(async (tx) => {
      await owned(tx, userId, conversationId);
      const executions = [...await tx.executions(conversationId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const index = executions.findIndex((item) => item.id === executionId.toLowerCase());
      const execution = executions[index];
      if (!execution || execution.userId !== userId) throw new ConversationAccessError(404);
      return { execution, previous: index > 0 ? executions[index - 1] : null };
    });
  }

  /** A document preview lives in process memory; after a restart it is rebuilt once from the durable preview artifact. */
  async function restorePreviews(userId: string, executions: ExecutionRecord[]) {
    if (!onFiles) return;
    for (const execution of executions) {
      if (!execution.previewId || restoredPreviews.has(execution.previewId)) continue;
      restoredPreviews.add(execution.previewId);
      const html = revisions ? await revisions.readArtifact(userId, execution.id, 'preview.html').catch(() => null) : null;
      const files = html ? [{ path: '.deplai/preview.html', contents: html }] : legacyFiles(userId, execution);
      if (files.length) onFiles(userId, execution, files);
    }
  }

  async function workspace(userId: string, conversationId: string): Promise<ConversationWorkspace> {
    log('conversation.selected', { conversationId, userId });
    log('conversation.hydration.started', { conversationId, userId });
    try {
      const loaded = await db.transaction(async (tx) => snapshot(tx, await reconcileStale(tx, await owned(tx, userId, conversationId))));
      await restorePreviews(userId, loaded.executions);
      const summaries = await revisionSummaries(revisions, loaded.executions, (execution) => hasLegacyFiles(userId, execution));
      log('conversation.hydration.completed', { conversationId, userId, messages: loaded.messages.length, executions: loaded.executions.length });
      return { ...loaded, revisions: summaries };
    } catch (error) {
      log('conversation.hydration.failed', { conversationId, userId });
      throw error;
    }
  }

  async function append(tx: ConversationTx, conversation: ConversationRecord, role: MessageRecord['role'], kind: MessageKind, body: string, refId: string | null) {
    const messages = await tx.messages(conversation.id);
    if (messages.length >= MESSAGE_LIMIT) throw new ConversationRequestError(409, 'This conversation has reached its message limit.');
    const sequence = messages.reduce((max, message) => Math.max(max, message.sequence), 0) + 1;
    const message: MessageRecord = {
      id: id(),
      conversationId: conversation.id,
      sequence,
      role,
      kind,
      body: body.slice(0, 20000),
      refId,
      createdAt: now(),
    };
    await tx.insertMessage(message);
    log('message.persisted', { conversationId: conversation.id, messageId: message.id, kind, sequence });
    return message;
  }

  function touch(conversation: ConversationRecord, status: ConversationStatus): ConversationRecord {
    return { ...conversation, status, updatedAt: now() };
  }

  async function ensureSpec(tx: ConversationTx, spec: NonNullable<ReturnType<typeof normalizeSpec>>, conversationId: string, clarificationId: string, userId: string) {
    const specs = await tx.specs(conversationId);
    if (specs.some((item) => item.specId === spec.id && item.version === spec.version)) return;
    const record: SpecRecord = {
      specId: spec.id,
      version: spec.version,
      conversationId,
      clarificationId,
      userId,
      originalRequest: spec.originalRequest,
      spec: spec.raw,
      createdAt: now(),
    };
    await tx.insertSpec(record);
  }

  function executionRow(input: RecordedExecution, spec: NonNullable<ReturnType<typeof normalizeSpec>>, createdAt: string, updatedAt: string): ExecutionRecord {
    const failure = input.diagnostics?.failure;
    return {
      id: input.executionId,
      conversationId: input.conversationId,
      specId: spec.id,
      specVersion: spec.version,
      clarificationId: input.clarificationId,
      userId: input.userId,
      previewId: null,
      previewUrl: null,
      codebaseId: input.executionId,
      status: input.status,
      note: input.status === 'running' ? '' : (failure?.message || 'The build stopped.').slice(0, 2000),
      summary: input.summary.slice(0, 2000),
      quality: null,
      events: input.events.filter((item) => typeof item === 'string').slice(0, 80),
      decisions: input.decisions.filter((item) => item && typeof item.question === 'string' && typeof item.answer === 'string').slice(0, 20),
      diagnostics: input.status === 'running' ? null : input.diagnostics,
      progress: input.status === 'running'
        ? input.progress ?? null
        : closeProgress(input.progress ?? null, {
          executionId: input.executionId,
          conversationId: input.conversationId,
          specId: spec.id,
          specVersion: spec.version,
          status: input.status,
          at: updatedAt,
          failure: input.diagnostics?.failure ? {
            code: input.diagnostics.failure.code,
            message: input.diagnostics.failure.message,
            taskId: input.diagnostics.failure.taskId,
            specialist: input.diagnostics.failure.specialist,
            lastActivity: input.progress?.activityTarget ?? input.progress?.failure?.lastActivity ?? null,
          } : input.progress?.failure ?? null,
        }),
      createdAt,
      updatedAt,
    };
  }

  async function reconcileStale(tx: ConversationTx, conversation: ConversationRecord): Promise<ConversationRecord> {
    if (conversation.status !== 'writing') return conversation;
    const executions = await tx.executions(conversation.id);
    const stamp = now();
    let paused: ExecutionRecord | null = null;
    for (const execution of executions) {
      if (execution.status !== 'running' || !execution.progress) continue;
      const next = abandonStaleProgress(execution.progress, stamp, leaseOwned(execution.id, Date.parse(stamp)));
      if (!next) continue;
      paused = {
        ...execution,
        status: 'paused',
        note: next.failure?.message || execution.note,
        progress: next,
        updatedAt: stamp,
      };
      await tx.updateExecution(paused);
      log('execution.recovery_required', { conversationId: conversation.id, executionId: execution.id, code: 'RECOVERY_REQUIRED' });
    }
    if (!paused) return conversation;
    await append(tx, conversation, 'assistant', 'error', paused.note || 'The build worker stopped sending heartbeats.', paused.id);
    const next = touch(conversation, 'paused');
    await tx.updateConversation(next);
    log('conversation.stream.detached', { conversationId: conversation.id, userId: conversation.userId, phase: 'paused' });
    return next;
  }

  return {
    async create(userId: string): Promise<ConversationRecord> {
      const created = now();
      const conversation: ConversationRecord = { id: id(), userId, title: 'New conversation', status: 'idle', createdAt: created, updatedAt: created };
      await db.transaction(async (tx) => { await tx.insertConversation(conversation); });
      log('conversation.created', { conversationId: conversation.id, userId });
      return conversation;
    },

    list(userId: string) {
      return db.list(userId);
    },

    workspace,

    /** Durable source view of one build. Checks session ownership and that the build belongs to the conversation. */
    async executionRevision(userId: string, conversationId: string, executionId: string, revisionId?: string | null): Promise<ExecutionRevisionView> {
      const { execution, previous } = await ownedExecution(userId, conversationId, executionId);
      return executionRevisionView({ store: revisions, userId, execution, previous, revisionId, readLegacy: (item) => legacyFiles(userId, item) });
    },

    async executionFile(userId: string, conversationId: string, executionId: string, revisionId: string, path: string): Promise<RevisionFileContent | null> {
      const { execution } = await ownedExecution(userId, conversationId, executionId);
      return executionRevisionFile({ store: revisions, userId, execution, revisionId, path, readLegacy: (item) => legacyFiles(userId, item) });
    },

    async executionBaselineFile(userId: string, conversationId: string, executionId: string, revisionId: string, path: string): Promise<RevisionFileContent | null> {
      const { execution, previous } = await ownedExecution(userId, conversationId, executionId);
      return executionBaselineFile({ store: revisions, userId, execution, previous, revisionId, path });
    },

    async executionArchive(userId: string, conversationId: string, executionId: string, revisionId: string | null): Promise<RevisionArchive | null> {
      const { execution } = await ownedExecution(userId, conversationId, executionId);
      return executionRevisionArchive({ store: revisions, userId, execution, revisionId });
    },

    async beginRequest(userId: string, conversationId: string, text: string) {
      const request = text.trim();
      if (request.length < 8 || request.length > 2000) throw new ConversationRequestError(400, 'Describe the product in one specific request.');
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        if (conversation.status === 'preparing' || conversation.status === 'writing') {
          throw new ConversationRequestError(409, 'This conversation is still working. Wait for it to finish before sending another request.');
        }
        const clarifications = await tx.clarifications(conversationId);
        if (conversation.status === 'asking' && clarifications.some((item) => item.status === 'open' && item.questions.length > 0)) {
          throw new ConversationRequestError(409, 'Answer the open questions before starting another request.');
        }
        await append(tx, conversation, 'user', 'request', request, null);
        const next = touch({ ...conversation, title: conversation.title === 'New conversation' ? conversationTitle(request) : conversation.title }, 'preparing');
        await tx.updateConversation(next);
        log('conversation.stream.attached', { conversationId, userId, phase: 'preparing' });
        return snapshot(tx, next);
      });
    },

    async saveClarification(userId: string, conversationId: string, interview: ClarificationInput, requestText: string) {
      const questions = normalizeQuestions(interview.questions);
      if (!UUID.test(interview.id)) throw new ConversationRequestError(400, 'Clarification identity is invalid.');
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        if (conversation.status !== 'preparing') return snapshot(tx, conversation);
        const created = now();
        const choices: Record<string, string> = {};
        for (const question of questions) choices[question.id] = question.recommendationId;
        const resolved = questions.length === 0;
        const clarification: ClarificationRecord = {
          id: interview.id,
          conversationId,
          userId,
          requestText: requestText.trim().slice(0, 2000),
          understanding: interview.understanding.slice(0, 600),
          questions,
          choices,
          custom: {},
          status: resolved ? 'accepted' : 'open',
          createdAt: created,
          updatedAt: created,
        };
        await tx.insertClarification(clarification);
        await append(tx, conversation, 'assistant', 'understanding', clarification.understanding, clarification.id);
        if (questions.length) await append(tx, conversation, 'assistant', 'clarification', 'Waiting for answers', clarification.id);
        const next = touch(conversation, resolved ? 'idle' : 'asking');
        await tx.updateConversation(next);
        log('conversation.stream.detached', { conversationId, userId, phase: resolved ? 'idle' : 'asking' });
        return snapshot(tx, next);
      });
    },

    async failRequest(userId: string, conversationId: string, message: string, status: 'blocked' | 'paused' = 'blocked') {
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        if (conversation.status !== 'preparing' && conversation.status !== 'writing') return snapshot(tx, conversation);
        const executions = await tx.executions(conversationId);
        const failedAt = now();
        const running = executions.find((item) => item.status === 'running');
        for (const execution of executions) {
          if (execution.status !== 'running') continue;
          await tx.updateExecution({
            ...execution,
            status,
            note: message.slice(0, 2000),
            updatedAt: failedAt,
            diagnostics: execution.diagnostics?.failure ? execution.diagnostics : incompleteDiagnostics(message, failedAt),
            progress: closeProgress(execution.progress, {
              executionId: execution.id,
              conversationId,
              specId: execution.specId,
              specVersion: execution.specVersion,
              status,
              at: failedAt,
              failure: {
                code: failureCodeFromMessage(message),
                message: message.slice(0, 500),
                taskId: execution.progress?.activeTask?.id ?? taskIdFromMessage(message),
                specialist: execution.progress?.activeTask?.specialist ?? null,
                lastActivity: execution.progress?.activityTarget ?? null,
              },
            }),
          });
          log('execution.blocked', { conversationId, executionId: execution.id, code: failureCodeFromMessage(message), status });
        }
        await append(tx, conversation, 'assistant', 'error', message.slice(0, 2000), running?.id ?? null);
        const next = touch(conversation, status);
        await tx.updateConversation(next);
        log('conversation.stream.detached', { conversationId, userId, phase: status });
        return snapshot(tx, next);
      });
    },

    async saveChoices(userId: string, conversationId: string, clarificationId: string, choices: Record<string, string>, custom: Record<string, string>) {
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        const clarifications = await tx.clarifications(conversationId);
        const clarification = clarifications.find((item) => item.id === clarificationId && item.userId === userId);
        if (!clarification || clarification.status !== 'open') throw new ConversationRequestError(409, 'These questions are no longer waiting for answers.');
        const nextClarification: ClarificationRecord = {
          ...clarification,
          choices: stringMap(choices),
          custom: stringMap(custom),
          updatedAt: now(),
        };
        await tx.updateClarification(nextClarification);
        const next = touch(conversation, conversation.status);
        await tx.updateConversation(next);
        return snapshot(tx, next);
      });
    },

    async beginRun(userId: string, conversationId: string, clarificationId: string, answers: ConversationAnswer[], options: { retry?: boolean; fixOf?: string } = {}) {
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        const clarifications = await tx.clarifications(conversationId);
        const clarification = clarifications.find((item) => item.id === clarificationId && item.userId === userId);
        if (!clarification) throw new ConversationRequestError(409, 'These questions are no longer waiting for answers.');
        let fixTarget: ExecutionRecord | null = null;
        if (options.fixOf !== undefined) {
          if (!UUID.test(options.fixOf)) throw new ConversationRequestError(400, 'Choose a build to fix.');
          const target = await tx.findExecution(options.fixOf.toLowerCase());
          if (!target || target.userId !== userId || target.conversationId !== conversationId) throw new ConversationAccessError(404);
          if (target.status !== 'blocked' && target.status !== 'failed') throw new ConversationRequestError(409, 'Only a failed or stopped build can be fixed.');
          if (target.clarificationId !== clarification.id) throw new ConversationRequestError(409, 'This build belongs to an earlier request. Retry the latest request instead.');
          fixTarget = target;
        }
        if (options.retry || fixTarget) {
          if (conversation.status !== 'blocked' && conversation.status !== 'paused') {
            throw new ConversationRequestError(409, 'Only a stopped or paused build can be retried.');
          }
          const latest = [...clarifications].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).at(-1);
          if (latest?.id !== clarification.id) throw new ConversationRequestError(409, 'Only the latest request can be retried.');
          const messages = await tx.messages(conversationId);
          const specified = messages.find((item) => item.kind === 'understanding' && item.refId === clarification.id)?.sequence ?? 0;
          if (messages.some((item) => item.kind === 'request' && item.sequence > specified)) {
            throw new ConversationRequestError(409, 'The latest request did not reach a specification. Send it again instead of retrying.');
          }
          if (clarification.status !== 'accepted' && clarification.questions.length > 0) {
            throw new ConversationRequestError(409, 'Answer the open questions before retrying.');
          }
          const accepted = { ...clarification, status: 'accepted' as const };
          if (clarification.status !== 'accepted') await tx.updateClarification({ ...accepted, updatedAt: now() });
          await append(tx, conversation, 'assistant', 'milestone', fixTarget
            ? `Fixing build ${fixTarget.id.slice(0, 8)} from its failed revision. Completed tasks are reused when their contracts are unchanged; the failed step runs again with its verifier evidence.`
            : 'Retrying the build from the accepted specification.', clarification.id);
          const next = touch(conversation, 'writing');
          await tx.updateConversation(next);
          log('conversation.stream.attached', { conversationId, userId, phase: 'writing', clarificationId, retry: 1, fixOf: fixTarget?.id ?? null });
          return { ...(await snapshot(tx, next)), clarification: accepted, fixTarget };
        }
        const hasQuestions = clarification.questions.length > 0;
        if (hasQuestions) {
          if (clarification.status !== 'open') throw new ConversationRequestError(409, 'These questions are no longer waiting for answers.');
          if (conversation.status !== 'asking' && conversation.status !== 'blocked' && conversation.status !== 'paused') {
            throw new ConversationRequestError(409, 'This conversation is not waiting for answers.');
          }
        } else if (conversation.status !== 'idle' && conversation.status !== 'asking' && conversation.status !== 'blocked' && conversation.status !== 'paused') {
          throw new ConversationRequestError(409, 'This conversation is not waiting for answers.');
        }
        const applied = { ...(hasQuestions ? applyAnswers(clarification, answers) : clarification), status: 'accepted' as const };
        await tx.updateClarification({ ...applied, updatedAt: now() });
        if (hasQuestions) {
          const lines = applied.questions.map((question) => {
            const custom = applied.custom[question.id]?.trim();
            const choice = applied.choices[question.id];
            const label = custom || question.options.find((option) => option.id === choice)?.label || choice || '';
            return `${question.prompt}: ${label}`;
          });
          await append(tx, conversation, 'user', 'answers', lines.join('\n') || 'Accepted the recommended answers.', clarification.id);
        }
        await append(tx, conversation, 'assistant', 'milestone', 'Specifying the product, implementing it, and checking it against the request.', clarification.id);
        const next = touch(conversation, 'writing');
        await tx.updateConversation(next);
        log('conversation.stream.attached', { conversationId, userId, phase: 'writing', clarificationId });
        return { ...(await snapshot(tx, next)), clarification: applied, fixTarget: null };
      });
    },

    /** Starts a build that edits a finished build's final revision with one requested change. */
    async beginModify(userId: string, conversationId: string, executionId: string, text: string) {
      const request = text.trim();
      if (request.length < 8 || request.length > 2000) throw new ConversationRequestError(400, 'Describe the change in one specific request.');
      if (!UUID.test(executionId)) throw new ConversationRequestError(400, 'Choose a finished build to change.');
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        if (conversation.status !== 'done' && conversation.status !== 'blocked' && conversation.status !== 'paused') {
          throw new ConversationRequestError(409, 'This conversation is still working. Wait for it to finish before changing the app.');
        }
        const target = await tx.findExecution(executionId.toLowerCase());
        if (!target || target.userId !== userId || target.conversationId !== conversationId) throw new ConversationAccessError(404);
        if (target.status !== 'ready') throw new ConversationRequestError(409, 'Only a finished build can be changed. Fix or retry this build first.');
        const clarification = (await tx.clarifications(conversationId)).find((item) => item.id === target.clarificationId && item.userId === userId);
        if (!clarification) throw new ConversationRequestError(409, 'The specification of this build is no longer available.');
        await append(tx, conversation, 'user', 'change', request, target.id);
        await append(tx, conversation, 'assistant', 'milestone', `Changing build ${target.id.slice(0, 8)} from its final revision. The specification gains the change and only the affected files are edited, then the preview is checked again.`, clarification.id);
        const next = touch(conversation, 'writing');
        await tx.updateConversation(next);
        log('conversation.stream.attached', { conversationId, userId, phase: 'writing', clarificationId: clarification.id, modifyOf: target.id });
        return { ...(await snapshot(tx, next)), clarification: { ...clarification, status: 'accepted' as const }, fixTarget: null, modifyTarget: { execution: target, request } };
      });
    },

    async recordExecution(input: RecordedExecution) {
      const spec = normalizeSpec(input.spec);
      if (!spec) throw new ConversationRequestError(400, 'Build specification was not recorded.');
      if (!UUID.test(input.executionId) || !UUID.test(input.clarificationId)) throw new ConversationRequestError(400, 'Execution identity is invalid.');
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, input.userId, input.conversationId);
        const existing = await tx.findExecution(input.executionId);
        if (existing && existing.conversationId !== input.conversationId) throw new ConversationRequestError(409, 'Execution identity is already in use.');
        if (existing && existing.status !== 'running' && input.status === 'running') return snapshot(tx, conversation);
        if (existing && existing.status !== 'running' && input.status !== 'running') return snapshot(tx, conversation);
        if (!existing && conversation.status !== 'writing') throw new ConversationRequestError(409, 'This conversation is not building.');
        if (existing?.status === 'running' && conversation.status !== 'writing') return snapshot(tx, conversation);
        await ensureSpec(tx, spec, input.conversationId, input.clarificationId, input.userId);
        const stamp = now();
        const execution = executionRow({ ...input, progress: input.progress ?? existing?.progress ?? null }, spec, existing?.createdAt ?? stamp, stamp);
        if (existing) await tx.updateExecution(execution);
        else await tx.insertExecution(execution);
        if (input.status === 'running') {
          log('execution.opened', { conversationId: input.conversationId, executionId: execution.id, specId: spec.id, version: spec.version });
          return snapshot(tx, conversation);
        }
        const phase = input.status === 'paused' ? 'paused' : 'blocked';
        await append(tx, conversation, 'assistant', 'error', execution.note, execution.id);
        const next = touch(conversation, phase);
        await tx.updateConversation(next);
        log('execution.blocked', { conversationId: input.conversationId, executionId: execution.id, code: input.diagnostics?.failure?.code ?? 'BUILD_BLOCKED', status: input.status });
        log('conversation.stream.detached', { conversationId: input.conversationId, userId: input.userId, phase });
        return snapshot(tx, next);
      });
    },

    async applyProgress(userId: string, signal: ProgressSignal) {
      if (!UUID.test(signal.executionId) || !UUID.test(signal.conversationId)) return null;
      return db.transaction(async (tx) => {
        await owned(tx, userId, signal.conversationId);
        const existing = await tx.findExecution(signal.executionId);
        if (!existing || existing.userId !== userId || existing.conversationId !== signal.conversationId) return null;
        if (existing.status !== 'running') return existing.progress;
        if (signal.kind === 'progress' && signal.status !== 'running') return existing.progress;
        const reduced = reduceProgress(existing.progress, signal);
        if (!reduced.changed || !reduced.progress || reduced.progress.status !== 'running') return existing.progress;
        await tx.updateExecution({
          ...existing,
          progress: reduced.progress,
          updatedAt: signal.at,
        });
        return reduced.progress;
      });
    },

    async completeRun(input: CompletedExecution) {
      const spec = normalizeSpec(input.spec);
      if (!spec) throw new ConversationRequestError(400, 'Build specification was not recorded.');
      if (!UUID.test(input.executionId) || !UUID.test(input.codebaseId)) throw new ConversationRequestError(400, 'Execution identity is invalid.');
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, input.userId, input.conversationId);
        if (conversation.status !== 'writing') return snapshot(tx, conversation);
        const existing = await tx.findExecution(input.executionId);
        if (existing && existing.status !== 'running') return snapshot(tx, conversation);
        await ensureSpec(tx, spec, input.conversationId, input.clarificationId, input.userId);
        const created = existing?.createdAt ?? now();
        const execution: ExecutionRecord = {
          id: input.executionId,
          conversationId: input.conversationId,
          specId: spec.id,
          specVersion: spec.version,
          clarificationId: input.clarificationId,
          userId: input.userId,
          previewId: input.previewId && UUID.test(input.previewId) ? input.previewId.toLowerCase() : null,
          previewUrl: input.previewUrl?.slice(0, 255) || null,
          codebaseId: input.codebaseId.toLowerCase(),
          status: 'ready',
          note: input.note.slice(0, 2000),
          summary: input.summary.slice(0, 2000),
          quality: input.quality,
          events: input.events.filter((item) => typeof item === 'string').slice(0, 80),
          decisions: input.decisions.filter((item) => item && typeof item.question === 'string' && typeof item.answer === 'string').slice(0, 20),
          diagnostics: input.diagnostics ? { ...input.diagnostics, failure: null } : null,
          progress: closeProgress(existing?.progress ?? null, {
            executionId: input.executionId,
            conversationId: input.conversationId,
            specId: spec.id,
            specVersion: spec.version,
            status: 'ready',
            at: now(),
          }),
          createdAt: created,
          updatedAt: now(),
        };
        if (existing) await tx.updateExecution(execution);
        else {
          await tx.insertExecution(execution);
          log('execution.attached', { conversationId: input.conversationId, executionId: execution.id, specId: spec.id, version: spec.version });
        }
        const paths = input.filePaths.filter((item) => SAFE_PATH.test(item) && item !== '.deplai/preview.html');
        await append(tx, conversation, 'assistant', 'files', paths.join('\n'), execution.id);
        await append(tx, conversation, 'assistant', 'completion', execution.note, execution.id);
        const clarifications = await tx.clarifications(input.conversationId);
        const clarification = clarifications.find((item) => item.id === input.clarificationId);
        if (clarification && clarification.status === 'open') await tx.updateClarification({ ...clarification, status: 'accepted', updatedAt: now() });
        const next = touch(conversation, 'done');
        await tx.updateConversation(next);
        log('execution.completed', { conversationId: input.conversationId, executionId: execution.id });
        log('conversation.stream.detached', { conversationId: input.conversationId, userId: input.userId, phase: 'done' });
        return snapshot(tx, next);
      });
    },

    async remove(userId: string, conversationId: string) {
      const existing = await db.find(conversationId);
      if (!existing) throw new ConversationAccessError(404);
      if (existing.userId !== userId) throw new ConversationAccessError(403);
      const started = Date.now();
      db.seal(conversationId);
      sealConversation(conversationId);
      log('conversation.delete.started', { conversationId, userId, hadActiveExecution: null, durationMs: 0 });
      let hadActiveExecution = false;
      let cleanupFailed = false;
      try {
        const plan = await db.transaction(async (tx) => {
          const row = await tx.lock(conversationId);
          if (!row) throw new ConversationAccessError(404);
          if (row.userId !== userId) throw new ConversationAccessError(403);
          const executions = await tx.executions(conversationId);
          const exclusiveCodebases: string[] = [];
          const seen = new Set<string>();
          for (const execution of executions) {
            const codebaseId = execution.codebaseId.toLowerCase();
            if (!UUID.test(codebaseId) || seen.has(codebaseId)) continue;
            seen.add(codebaseId);
            if (await tx.codebaseShared(codebaseId, conversationId)) continue;
            exclusiveCodebases.push(codebaseId);
          }
          hadActiveExecution = row.status === 'preparing' || row.status === 'writing' || executions.some((item) => item.status === 'running');
          return { executions, exclusiveCodebases };
        });
        await cancelConversationWork(conversationId);
        for (const execution of plan.executions) {
          if (execution.previewId && UUID.test(execution.previewId)) revokePreview(execution.previewId, userId);
          clearExecutionShots(execution.id);
        }
        for (const previewId of trackedPreviews(conversationId)) revokePreview(previewId, userId);
        try {
          const runtime = await import('./preview-runtime');
          const stopped = await runtime.stopRuntimesForConversation(conversationId);
          if (!stopped.ok) cleanupFailed = true;
        } catch {
          cleanupFailed = true;
        }
        try {
          const v1 = await import('./v1/preview');
          await v1.stopV1PreviewsForConversation(conversationId);
          for (const execution of plan.executions) await v1.stopV1PreviewsForExecution(execution.id);
        } catch {
          cleanupFailed = true;
        }
        await discardTrackedWorktrees(conversationId);
        try {
          await onDelete?.({ userId, conversationId, hadActiveExecution, executions: plan.executions, exclusiveCodebases: plan.exclusiveCodebases });
        } catch {
          cleanupFailed = true;
        }
        forgetConversationRuntime(conversationId);
        await db.transaction(async (tx) => {
          const row = await tx.lock(conversationId);
          if (!row) return;
          if (row.userId !== userId) throw new ConversationAccessError(403);
          await tx.purge(conversationId, userId);
        });
        log('conversation.delete.completed', {
          conversationId,
          userId,
          hadActiveExecution: hadActiveExecution ? 1 : 0,
          durationMs: Date.now() - started,
          cleanupFailed: cleanupFailed ? 1 : 0,
        });
        return { deleted: true as const, conversationId };
      } catch (error) {
        log('conversation.delete.failed', {
          conversationId,
          userId,
          hadActiveExecution: hadActiveExecution ? 1 : 0,
          durationMs: Date.now() - started,
        });
        throw error;
      }
    },

    async cancel(userId: string, conversationId: string) {
      return db.transaction(async (tx) => {
        const conversation = await owned(tx, userId, conversationId);
        if (conversation.status === 'done' || conversation.status === 'idle' || conversation.status === 'blocked' || conversation.status === 'paused') return snapshot(tx, conversation);
        const stoppedAt = now();
        for (const execution of await tx.executions(conversationId)) {
          if (execution.status !== 'running') continue;
          await tx.updateExecution({
            ...execution,
            status: 'blocked',
            note: 'Stopped.',
            updatedAt: stoppedAt,
            progress: closeProgress(execution.progress, {
              executionId: execution.id,
              conversationId,
              specId: execution.specId,
              specVersion: execution.specVersion,
              status: 'blocked',
              at: stoppedAt,
              failure: { code: 'STOPPED', message: 'Stopped.', taskId: execution.progress?.activeTask?.id ?? null, specialist: execution.progress?.activeTask?.specialist ?? null, lastActivity: execution.progress?.activityTarget ?? null },
            }),
          });
        }
        await append(tx, conversation, 'assistant', 'error', 'Stopped.', null);
        const next = touch(conversation, 'blocked');
        await tx.updateConversation(next);
        log('conversation.stream.detached', { conversationId, userId, phase: 'blocked' });
        return snapshot(tx, next);
      });
    },

    async importLegacy(userId: string, sessions: unknown) {
      if (!Array.isArray(sessions)) throw new ConversationRequestError(400, 'No conversations were provided.');
      const imported: string[] = [];
      const skipped: string[] = [];
      for (const item of sessions.slice(0, 8)) {
        const plan = planLegacy(item, userId, id, now);
        if (!plan) continue;
        const existing = UUID.test(plan.conversation.id) ? await db.find(plan.conversation.id) : null;
        if (existing?.userId === userId) {
          skipped.push(existing.id);
          continue;
        }
        if (existing) plan.conversation = { ...plan.conversation, id: id() };
        if (plan.files.length && writeFiles && UUID.test(plan.codebaseId)) {
          try {
            writeFiles(userId, plan.codebaseId, plan.files);
          } catch {
            plan.files = [];
            plan.execution = null;
            plan.spec = null;
            plan.messages = plan.messages.filter((message) => message.kind !== 'files' && message.kind !== 'completion');
            plan.messages.forEach((message, index) => { message.sequence = index + 1; });
            plan.messages.push(notice(plan.conversation.id, id(), plan.messages.length + 1, now(), 'Generated files from this earlier session could not be stored.'));
            plan.conversation = { ...plan.conversation, status: 'blocked' };
          }
        }
        try {
          await db.transaction(async (tx) => {
            await tx.insertConversation(plan.conversation);
            for (const message of plan.messages) await tx.insertMessage({ ...message, conversationId: plan.conversation.id });
            if (plan.clarification) await tx.insertClarification({ ...plan.clarification, conversationId: plan.conversation.id, userId });
            if (plan.spec) await tx.insertSpec({ ...plan.spec, conversationId: plan.conversation.id, userId });
            if (plan.execution) await tx.insertExecution({ ...plan.execution, conversationId: plan.conversation.id, userId });
          });
          if (plan.execution && plan.files.length) onFiles?.(userId, { ...plan.execution, conversationId: plan.conversation.id, userId }, plan.files);
          imported.push(plan.conversation.id);
          log('conversation.created', { conversationId: plan.conversation.id, userId, legacy: 1 });
        } catch {
          skipped.push(plan.conversation.id);
        }
      }
      return { imported, skipped };
    },
  };
}

function stringMap(value: Record<string, string>) {
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[1].length <= 200));
}

function normalizeQuestions(value: ConversationQuestion[]): ConversationQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 6).flatMap((question) => {
    if (!question || typeof question.id !== 'string' || typeof question.prompt !== 'string' || !Array.isArray(question.options)) return [];
    const options = question.options.slice(0, 6).flatMap((option) => {
      if (!option || typeof option.id !== 'string' || typeof option.label !== 'string') return [];
      return [{ id: option.id, label: option.label, detail: typeof option.detail === 'string' ? option.detail : '' }];
    });
    if (options.length < 2) return [];
    return [{
      id: question.id,
      field: typeof question.field === 'string' && question.field ? question.field : question.id,
      prompt: question.prompt,
      recommendationId: options.some((option) => option.id === question.recommendationId) ? question.recommendationId : options[0].id,
      options,
    }];
  });
}

function applyAnswers(clarification: ClarificationRecord, answers: ConversationAnswer[]) {
  if (!clarification.questions.length) return clarification;
  const choices = { ...clarification.choices };
  const custom = { ...clarification.custom };
  for (const question of clarification.questions) {
    const answer = answers.find((item) => item.questionId === question.id);
    if (!answer || typeof answer.choice !== 'string') throw new ConversationRequestError(400, 'Answer each question before any files are written.');
    if (answer.choice.startsWith('custom:')) {
      const typed = answer.choice.slice('custom:'.length).trim().replace(/\s+/g, ' ').slice(0, 160);
      if (typed.length < 2) throw new ConversationRequestError(400, 'Type a short answer, or keep the recommendation.');
      custom[question.id] = typed;
      delete choices[question.id];
    } else if (!question.options.some((option) => option.id === answer.choice)) {
      throw new ConversationRequestError(400, 'Choose one of the options, or type your own answer.');
    } else {
      choices[question.id] = answer.choice;
      delete custom[question.id];
    }
  }
  return { ...clarification, choices, custom };
}

function normalizeSpec(value: Record<string, unknown>) {
  const id = typeof value.id === 'string' ? value.id.toLowerCase() : '';
  const version = typeof value.version === 'number' ? value.version : Number.NaN;
  const interviewId = typeof value.interviewId === 'string' ? value.interviewId : '';
  const originalRequest = typeof value.originalRequest === 'string' ? value.originalRequest : '';
  if (!UUID.test(id) || !Number.isInteger(version) || version < 1) return null;
  return { id, version, interviewId, originalRequest, raw: value };
}

type LegacyPlan = {
  conversation: ConversationRecord;
  messages: MessageRecord[];
  clarification: ClarificationRecord | null;
  spec: SpecRecord | null;
  execution: ExecutionRecord | null;
  files: CodeFile[];
  codebaseId: string;
};

function planLegacy(value: unknown, userId: string, id: () => string, now: () => string): LegacyPlan | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const request = typeof raw.request === 'string' && raw.request.trim() ? raw.request.trim() : typeof raw.title === 'string' ? raw.title.trim() : '';
  if (request.length < 2) return null;
  const created = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? new Date(raw.updatedAt).toISOString() : now();
  const conversationId = typeof raw.id === 'string' && UUID.test(raw.id) ? raw.id.toLowerCase() : id();
  const phase = raw.phase === 'asking' || raw.phase === 'writing' || raw.phase === 'done' ? raw.phase : 'idle';
  const interview = interviewFrom(raw.interview);
  const choices = stringMap(record(raw.choices));
  const custom = stringMap(record(raw.custom));
  const codebase = codebaseFrom(raw.codebase);
  const messages: MessageRecord[] = [];
  let sequence = 1;
  messages.push({ id: id(), conversationId, sequence: sequence++, role: 'user', kind: 'request', body: request.slice(0, 2000), refId: null, createdAt: created });
  let clarification: ClarificationRecord | null = null;
  if (interview) {
    clarification = {
      id: interview.id,
      conversationId,
      userId,
      requestText: request.slice(0, 2000),
      understanding: interview.understanding,
      questions: interview.questions,
      choices: { ...Object.fromEntries(interview.questions.map((question) => [question.id, question.recommendationId])), ...choices },
      custom,
      status: codebase || phase === 'done' ? 'accepted' : 'open',
      createdAt: created,
      updatedAt: created,
    };
    messages.push({ id: id(), conversationId, sequence: sequence++, role: 'assistant', kind: 'understanding', body: interview.understanding, refId: interview.id, createdAt: created });
    if (interview.questions.length) messages.push({ id: id(), conversationId, sequence: sequence++, role: 'assistant', kind: 'clarification', body: 'Waiting for answers', refId: interview.id, createdAt: created });
  } else if (!codebase) {
    messages.push(notice(conversationId, id(), sequence++, created, 'Earlier build details were not stored with this conversation. The original request is kept.'));
  }
  let execution: ExecutionRecord | null = null;
  let spec: SpecRecord | null = null;
  const files = codebase?.files ?? [];
  const codebaseId = codebase?.executionId && UUID.test(codebase.executionId) ? codebase.executionId.toLowerCase() : id();
  if (codebase) {
    const specId = codebase.buildSpecId && UUID.test(codebase.buildSpecId) ? codebase.buildSpecId.toLowerCase() : id();
    const version = Number.isInteger(codebase.version) && codebase.version > 0 ? codebase.version : 1;
    spec = { specId, version, conversationId, clarificationId: clarification?.id || id(), userId, originalRequest: request.slice(0, 2000), spec: { id: specId, version, interviewId: clarification?.id || '', originalRequest: request }, createdAt: created };
    execution = {
      id: codebaseId,
      conversationId,
      specId,
      specVersion: version,
      clarificationId: spec.clarificationId,
      userId,
      previewId: codebase.previewId && UUID.test(codebase.previewId) ? codebase.previewId.toLowerCase() : null,
      previewUrl: codebase.previewUrl?.slice(0, 255) || (codebase.previewId ? `/api/build/preview/${codebase.previewId}` : null),
      codebaseId,
      status: 'ready',
      note: codebase.note.slice(0, 2000),
      summary: codebase.summary.slice(0, 2000),
      quality: codebase.quality,
      events: codebase.events,
      decisions: codebase.decisions,
      diagnostics: null,
      progress: null,
      createdAt: created,
      updatedAt: created,
    };
    messages.push({ id: id(), conversationId, sequence: sequence++, role: 'assistant', kind: 'files', body: files.map((file) => file.path).filter((path) => path !== '.deplai/preview.html').join('\n'), refId: execution.id, createdAt: created });
    messages.push({ id: id(), conversationId, sequence: sequence++, role: 'assistant', kind: 'completion', body: execution.note, refId: execution.id, createdAt: created });
  } else if (phase === 'writing') {
    messages.push({ id: id(), conversationId, sequence: sequence++, role: 'assistant', kind: 'error', body: 'This build was interrupted before it was saved.', refId: null, createdAt: created });
  }
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  if (error) messages.push({ id: id(), conversationId, sequence: sequence++, role: 'assistant', kind: 'error', body: error.slice(0, 2000), refId: null, createdAt: created });
  const status: ConversationStatus = execution ? 'done' : phase === 'asking' && clarification ? 'asking' : phase === 'writing' ? 'blocked' : error ? 'blocked' : 'idle';
  return {
    conversation: { id: conversationId, userId, title: conversationTitle(typeof raw.title === 'string' ? raw.title : request), status, createdAt: created, updatedAt: created },
    messages,
    clarification,
    spec,
    execution,
    files,
    codebaseId,
  };
}

function incompleteDiagnostics(message: string, failedAt: string): ExecutionDiagnostics {
  return {
    failure: {
      code: failureCodeFromMessage(message),
      message: message.slice(0, 2000),
      taskId: taskIdFromMessage(message),
      specialist: null,
      failedAt,
    },
    agentTraces: [],
    verificationRuns: [],
    durableArtifacts: [],
    temporaryWorktreeDiscarded: true,
    diagnosticsIncomplete: true,
  };
}

function notice(conversationId: string, messageId: string, sequence: number, createdAt: string, body: string): MessageRecord {
  return { id: messageId, conversationId, sequence, role: 'assistant', kind: 'notice', body, refId: null, createdAt };
}

function interviewFrom(value: unknown): { id: string; understanding: string; questions: ConversationQuestion[] } | null {
  if (!value || typeof value !== 'object') return null;
  const interview = value as { id?: unknown; understanding?: unknown; questions?: unknown };
  if (typeof interview.id !== 'string' || !UUID.test(interview.id) || typeof interview.understanding !== 'string') return null;
  return { id: interview.id.toLowerCase(), understanding: interview.understanding.slice(0, 600), questions: normalizeQuestions(Array.isArray(interview.questions) ? interview.questions as ConversationQuestion[] : []) };
}

function codebaseFrom(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const codebase = value as {
    note?: unknown;
    decisions?: unknown;
    files?: unknown;
    preview?: { id?: unknown; url?: unknown; executionId?: unknown; buildSpecId?: unknown; buildSpecVersion?: unknown };
    quality?: unknown;
    diagnostics?: { buildSpecId?: unknown; version?: unknown; executionId?: unknown; previewId?: unknown; events?: unknown; plannerSummary?: unknown };
  };
  const files = Array.isArray(codebase.files) ? codebase.files.flatMap((file) => {
    if (!file || typeof file !== 'object') return [];
    const item = file as { path?: unknown; contents?: unknown };
    if (typeof item.path !== 'string' || typeof item.contents !== 'string' || !SAFE_PATH.test(item.path) || item.contents.length > 100_000) return [];
    return [{ path: item.path, contents: item.contents }];
  }).slice(0, 40) : [];
  if (!files.length && !codebase.diagnostics) return null;
  const diagnostics = codebase.diagnostics && typeof codebase.diagnostics === 'object' ? codebase.diagnostics : {};
  const preview = codebase.preview && typeof codebase.preview === 'object' ? codebase.preview : {};
  const decisions = Array.isArray(codebase.decisions) ? codebase.decisions.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const decision = item as { question?: unknown; answer?: unknown };
    return typeof decision.question === 'string' && typeof decision.answer === 'string' ? [{ question: decision.question, answer: decision.answer }] : [];
  }) : [];
  return {
    note: typeof codebase.note === 'string' ? codebase.note : 'Restored build',
    summary: typeof diagnostics.plannerSummary === 'string' ? diagnostics.plannerSummary : '',
    files,
    decisions,
    quality: booleanMap(codebase.quality),
    events: Array.isArray(diagnostics.events) ? diagnostics.events.filter((item): item is string => typeof item === 'string').slice(0, 80) : [],
    executionId: typeof diagnostics.executionId === 'string' ? diagnostics.executionId : typeof preview.executionId === 'string' ? preview.executionId : '',
    previewId: typeof diagnostics.previewId === 'string' ? diagnostics.previewId : typeof preview.id === 'string' ? preview.id : '',
    previewUrl: typeof preview.url === 'string' ? preview.url : null,
    buildSpecId: typeof diagnostics.buildSpecId === 'string' ? diagnostics.buildSpecId : typeof preview.buildSpecId === 'string' ? preview.buildSpecId : '',
    version: typeof diagnostics.version === 'number' ? diagnostics.version : typeof preview.buildSpecVersion === 'number' ? preview.buildSpecVersion : 1,
  };
}

function record(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function booleanMap(value: unknown): Record<string, boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');
  return entries.length ? Object.fromEntries(entries) : null;
}
