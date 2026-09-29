import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { createMemoryConversationDatabase, type ConversationDatabase } from './conversation-memory';
import { createMysqlConversationDatabase } from './conversation-mysql';
import { createConversationService, type ConversationDeletion } from './conversation-service';
import { ConversationAccessError, type ExecutionDiagnostics } from './conversation-types';
import { beginConversationWork, discardTrackedWorktrees, resetConversationActivity, sealConversation, sweepOrphanWorktrees, trackedWorktrees } from './conversation-activity';
import { retainConversationRun } from './conversation-runs';
import { conversationEvent } from './conversation-log';
import { nextConversationPath, shouldIgnoreDeletedConversation } from './conversation-view';
import { previewDocument, restorePreviewSession } from './preview-app';
import { clearExecutionShots, executionShots, replaceExecutionShots } from './preview-browser';
import { runBuildPipeline } from './build-pipeline';
import { AgentTaskFailure, executeBuildTask, type ExecuteBuildTaskInput } from './task-executor';
import { codebaseRoot, deleteUserCodebase, writeUserCodebase } from './user-codebase';
import { DeleteConversationDialog } from '../../features/deplai-build/agent-workspace/DeleteConversationDialog';

const EMPTY = { conversations: 0, messages: 0, clarifications: 0, specs: 0, executions: 0 };
const HOSTING = 'Build a hosting website';
const question = {
  id: 'audience',
  field: 'audience',
  prompt: 'Who is the site for?',
  recommendationId: 'developers',
  options: [
    { id: 'developers', label: 'Developers', detail: 'People shipping software' },
    { id: 'teams', label: 'Teams', detail: 'Companies buying hosting' },
  ],
};

type Service = ReturnType<typeof createConversationService>;
type StoreKind = 'memory' | 'mysql';

function access(status: 403 | 404) {
  return (error: unknown) => error instanceof ConversationAccessError && error.status === status;
}

function spec(id: string, version: number, interviewId: string, request: string) {
  return { id, version, interviewId, originalRequest: request };
}

function failedDiagnostics(): ExecutionDiagnostics {
  return {
    failure: {
      code: 'ITERATION_LIMIT',
      message: 'Agent task task-database failed: ITERATION_LIMIT: Agent iteration limit reached',
      taskId: 'task-database',
      specialist: 'database-architect',
      failedAt: '2026-01-01T00:00:00.000Z',
    },
    agentTraces: [{
      taskId: 'task-database',
      specialist: 'database-architect',
      model: 'test',
      runtime: 'legacy',
      modelCalls: 2,
      iterationsUsed: 3,
      maxIterations: 8,
      finishReasons: ['stop'],
      toolCallsUsed: 1,
      toolBudget: 4,
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      requestedOutputTokens: 256,
      effectiveOutputTokens: 256,
      capSource: 'test',
      skillInjections: [{ id: 'postgres', version: 1, included: ['schema'], omitted: [], chars: 20 }],
      filesRead: ['database/schema.sql'],
      filesChanged: [],
      verification: 'FAIL',
      verificationRuns: [{ id: 'schema-test', command: ['node', '--test', 'database/schema.test.js'], state: 'failed', exitCode: 1, rerunCount: 1 }],
      completionToolCalls: 1,
      completionRejections: 1,
      completionRejectionReasons: ['AGENT_NON_PROGRESS'],
      repeatedActionFingerprints: ['write schema.sql'],
      durationMs: 40,
      status: 'failed',
      code: 'AGENT_NON_PROGRESS',
    }],
    verificationRuns: [{ id: 'schema-test', command: ['node', '--test', 'database/schema.test.js'], state: 'failed', exitCode: 1, rerunCount: 1 }],
    durableArtifacts: [],
    temporaryWorktreeDiscarded: true,
    diagnosticsIncomplete: false,
  };
}

function isoTime(value: unknown) {
  if (typeof value !== 'string') return value;
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3})$/.exec(value);
  return match ? `${match[1]}T${match[2]}Z` : value;
}

function rowFrom(columns: string[], params: unknown[]) {
  const row: Record<string, unknown> = {};
  columns.forEach((column, index) => { row[column] = isoTime(params[index]); });
  return row;
}

function createSqlStore() {
  const conversations: Record<string, unknown>[] = [];
  const messages: Record<string, unknown>[] = [];
  const clarifications: Record<string, unknown>[] = [];
  const specs: Record<string, unknown>[] = [];
  const executions: Record<string, unknown>[] = [];
  const tombstones: Record<string, unknown>[] = [];

  const query = ((sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith('SELECT') && text.includes('AS conversations')) {
      const id = params[0];
      return Promise.resolve([{
        conversations: conversations.filter((row) => row.id === id).length,
        messages: messages.filter((row) => row.conversation_id === id).length,
        clarifications: clarifications.filter((row) => row.conversation_id === id).length,
        specs: specs.filter((row) => row.conversation_id === id).length,
        executions: executions.filter((row) => row.conversation_id === id).length,
      }]);
    }
    if (text.startsWith('INSERT INTO agent_conversations ')) {
      conversations.push(rowFrom(['id', 'user_id', 'title', 'status', 'created_at', 'updated_at'], params));
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.startsWith('SELECT id FROM agent_conversation_tombstones')) {
      return Promise.resolve(tombstones.filter((row) => row.id === params[0]).map((row) => ({ id: row.id })));
    }
    if (text.startsWith('UPDATE agent_conversations')) {
      const row = conversations.find((item) => item.id === params[3] && item.user_id === params[4]);
      if (row) Object.assign(row, rowFrom(['title', 'status', 'updated_at'], params));
      return Promise.resolve({ affectedRows: row ? 1 : 0 });
    }
    if (text.startsWith('INSERT INTO agent_conversation_messages')) {
      messages.push(rowFrom(['id', 'conversation_id', 'sequence_no', 'role', 'kind', 'body', 'ref_id', 'created_at'], params));
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.startsWith('DELETE FROM agent_conversation_messages')) {
      for (let index = messages.length - 1; index >= 0; index -= 1) if (messages[index]?.conversation_id === params[0]) messages.splice(index, 1);
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.includes('FROM agent_conversation_messages')) {
      return Promise.resolve(messages.filter((row) => row.conversation_id === params[0]).sort((left, right) => Number(left.sequence_no) - Number(right.sequence_no)));
    }
    if (text.startsWith('INSERT INTO agent_clarifications')) {
      clarifications.push(rowFrom(['id', 'conversation_id', 'user_id', 'request_text', 'understanding', 'questions_json', 'choices_json', 'custom_json', 'status', 'created_at', 'updated_at'], params));
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.startsWith('UPDATE agent_clarifications')) {
      const row = clarifications.find((item) => item.id === params[5] && item.user_id === params[6]);
      if (row) Object.assign(row, rowFrom(['questions_json', 'choices_json', 'custom_json', 'status', 'updated_at'], params));
      return Promise.resolve({ affectedRows: row ? 1 : 0 });
    }
    if (text.startsWith('DELETE FROM agent_clarifications')) {
      for (let index = clarifications.length - 1; index >= 0; index -= 1) if (clarifications[index]?.conversation_id === params[0]) clarifications.splice(index, 1);
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.includes('FROM agent_clarifications')) {
      return Promise.resolve(clarifications.filter((row) => row.conversation_id === params[0]).sort((left, right) => String(left.created_at).localeCompare(String(right.created_at))));
    }
    if (text.startsWith('INSERT INTO agent_build_specs')) {
      specs.push(rowFrom(['spec_id', 'version', 'conversation_id', 'clarification_id', 'user_id', 'original_request', 'spec_json', 'created_at'], params));
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.startsWith('DELETE FROM agent_build_specs')) {
      for (let index = specs.length - 1; index >= 0; index -= 1) if (specs[index]?.conversation_id === params[0]) specs.splice(index, 1);
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.includes('FROM agent_build_specs')) {
      return Promise.resolve(specs.filter((row) => row.conversation_id === params[0]).sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)) || Number(left.version) - Number(right.version)));
    }
    if (text.startsWith('INSERT INTO agent_executions')) {
      executions.push(rowFrom(['id', 'conversation_id', 'spec_id', 'spec_version', 'clarification_id', 'user_id', 'preview_id', 'preview_url', 'codebase_id', 'status', 'note', 'summary', 'quality_json', 'events_json', 'decisions_json', 'diagnostics_json', 'progress_json', 'created_at', 'updated_at'], params));
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.startsWith('UPDATE agent_executions')) {
      const row = executions.find((item) => item.id === params[15] && item.user_id === params[16]);
      if (row) {
        Object.assign(row, rowFrom(['spec_id', 'spec_version', 'clarification_id', 'preview_id', 'preview_url', 'codebase_id', 'status', 'note', 'summary', 'quality_json', 'events_json', 'decisions_json', 'diagnostics_json', 'progress_json', 'updated_at'], params));
      }
      return Promise.resolve({ affectedRows: row ? 1 : 0 });
    }
    if (text.startsWith('DELETE FROM agent_executions')) {
      for (let index = executions.length - 1; index >= 0; index -= 1) if (executions[index]?.conversation_id === params[0]) executions.splice(index, 1);
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.includes('FROM agent_executions WHERE codebase_id')) {
      return Promise.resolve(executions.filter((row) => row.codebase_id === params[0] && row.conversation_id !== params[1]).slice(0, 1).map((row) => ({ conversation_id: row.conversation_id })));
    }
    if (text.includes('FROM agent_executions WHERE id')) {
      return Promise.resolve(executions.filter((row) => row.id === params[0]).slice(0, 1));
    }
    if (text.includes('FROM agent_executions WHERE conversation_id')) {
      return Promise.resolve(executions.filter((row) => row.conversation_id === params[0]).sort((left, right) => String(left.created_at).localeCompare(String(right.created_at))));
    }
    if (text.startsWith('INSERT INTO agent_conversation_tombstones')) {
      const existing = tombstones.find((row) => row.id === params[0]);
      if (existing) Object.assign(existing, rowFrom(['id', 'user_id', 'deleted_at'], params));
      else tombstones.push(rowFrom(['id', 'user_id', 'deleted_at'], params));
      return Promise.resolve({ affectedRows: 1 });
    }
    if (text.startsWith('DELETE FROM agent_conversations')) {
      const index = conversations.findIndex((row) => row.id === params[0] && row.user_id === params[1]);
      if (index >= 0) conversations.splice(index, 1);
      return Promise.resolve({ affectedRows: index >= 0 ? 1 : 0 });
    }
    if (text.includes('FROM agent_conversations WHERE user_id')) {
      return Promise.resolve(conversations.filter((row) => row.user_id === params[0]).sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at))).slice(0, 50));
    }
    if (text.includes('FROM agent_conversations WHERE id')) {
      return Promise.resolve(conversations.filter((row) => row.id === params[0]).slice(0, 1));
    }
    throw new Error(`Unhandled SQL: ${text.slice(0, 220)}`);
  }) as unknown as <T>(sql: string, params?: unknown[]) => Promise<T>;

  return {
    query,
    transaction<T>(work: (exec: typeof query) => Promise<T>) {
      return work(query);
    },
  };
}

function harness(kind: StoreKind) {
  resetConversationActivity();
  const events: Array<{ event: string; fields?: Record<string, string | number | null> }> = [];
  const files = new Set<string>();
  let plan: ConversationDeletion | null = null;
  const store = kind === 'mysql' ? createSqlStore() : null;
  const database: ConversationDatabase = kind === 'memory'
    ? createMemoryConversationDatabase()
    : createMysqlConversationDatabase({
      query: (sql, params) => store!.query(sql, params),
      transaction: (work) => store!.transaction(work),
    });
  const service = createConversationService(database, {
    log: (event, fields) => { events.push({ event, fields }); },
    onDelete: async (next) => {
      plan = next;
      for (const codebaseId of next.exclusiveCodebases) files.delete(`${next.userId}:${codebaseId}`);
    },
  });
  return { service, database, events, files, plan: () => plan, store };
}

async function seedAsking(service: Service, interviewId: string, text = HOSTING) {
  const conversation = await service.create('user-a');
  await service.beginRequest('user-a', conversation.id, text);
  await service.saveClarification('user-a', conversation.id, {
    id: interviewId,
    understanding: `Understood: ${text}`,
    questions: [question],
  }, text);
  return conversation;
}

async function finishBuild(service: Service, conversationId: string, interviewId: string, executionId: string, specId: string, version: number, request: string, codebaseId: string, previewId: string | null) {
  await service.beginRun('user-a', conversationId, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
  await service.completeRun({
    userId: 'user-a',
    conversationId,
    clarificationId: interviewId,
    spec: spec(specId, version, interviewId, request),
    executionId,
    previewId,
    previewUrl: previewId ? `/api/build/preview/${previewId}` : null,
    note: 'Ready.',
    summary: 'Plans.',
    quality: { runtime: true },
    events: ['ReadyForReview'],
    decisions: [{ question: 'Who is the site for?', answer: 'Developers' }],
    codebaseId,
    filePaths: ['apps/web/index.html'],
  });
}

describe('conversation deletion', { concurrency: false }, () => {
  afterEach(() => {
    resetConversationActivity();
    clearExecutionShots();
  });

  for (const kind of ['memory', 'mysql'] as const) {
    test(`${kind}: a simple conversation and its messages stay gone after refresh`, async () => {
      const { service, database, events } = harness(kind);
      const conversation = await seedAsking(service, '00000000-0000-4000-8000-0000000000a1');
      const before = await service.workspace('user-a', conversation.id);
      assert.equal(before.messages.some((message) => message.body === HOSTING), true);
      const result = await service.remove('user-a', conversation.id);
      assert.deepEqual(result, { deleted: true, conversationId: conversation.id });
      assert.deepEqual(await database.residue(conversation.id), EMPTY);
      assert.equal((await service.list('user-a')).some((item) => item.id === conversation.id), false);
      assert.equal((await service.list('user-a')).some((item) => item.id === conversation.id), false);
      await assert.rejects(() => service.workspace('user-a', conversation.id), access(404));
      await assert.rejects(() => service.remove('user-a', conversation.id), access(404));
      const logged = JSON.stringify(events);
      assert.equal(events.some((item) => item.event === 'conversation.delete.started'), true);
      assert.equal(events.some((item) => item.event === 'conversation.delete.completed' && item.fields?.hadActiveExecution === 0), true);
      assert.equal(logged.includes(HOSTING), false);
    });

    test(`${kind}: a completed build drops specs, executions, preview identity, and diagnostics storage`, async () => {
      const { service, database, files } = harness(kind);
      const interviewId = '00000000-0000-4000-8000-0000000000a1';
      const executionId = '00000000-0000-4000-8000-0000000000e1';
      const previewId = '00000000-0000-4000-8000-0000000000d1';
      const conversation = await seedAsking(service, interviewId);
      files.add(`user-a:${executionId}`);
      restorePreviewSession(previewId, 'user-a', '<html>saved preview</html>', {
        buildSpecId: '00000000-0000-4000-8000-0000000000c1',
        buildSpecVersion: 1,
        executionId,
        interviewId,
        conversationId: conversation.id,
      });
      replaceExecutionShots(executionId, [{
        executionId,
        conversationId: conversation.id,
        buildSpecId: '00000000-0000-4000-8000-0000000000c1',
        buildSpecVersion: 1,
        previewId,
        viewport: 'desktop',
        route: '/',
        width: 8,
        height: 8,
        sha256: 'abc',
        byteLength: 3,
        overflow: false,
        png: Buffer.from('png'),
      }]);
      await finishBuild(service, conversation.id, interviewId, executionId, '00000000-0000-4000-8000-0000000000c1', 1, HOSTING, executionId, previewId);
      const loaded = await service.workspace('user-a', conversation.id);
      assert.equal(loaded.specs.length, 1);
      assert.equal(loaded.executions.length, 1);
      assert.equal(loaded.executions[0]?.previewId, previewId);
      await service.remove('user-a', conversation.id);
      assert.deepEqual(await database.residue(conversation.id), EMPTY);
      assert.equal(files.has(`user-a:${executionId}`), false);
      assert.equal(previewDocument(previewId, 'user-a'), null);
      assert.equal(executionShots(executionId).length, 0);
      assert.equal((await service.list('user-a')).length, 0);
    });

    test(`${kind}: failed execution diagnostics are deleted with the conversation`, async () => {
      const { service, database } = harness(kind);
      const interviewId = '00000000-0000-4000-8000-0000000000a1';
      const executionId = '00000000-0000-4000-8000-0000000000e1';
      const conversation = await seedAsking(service, interviewId);
      await service.beginRun('user-a', conversation.id, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
      await service.recordExecution({
        userId: 'user-a',
        conversationId: conversation.id,
        clarificationId: interviewId,
        executionId,
        spec: spec('00000000-0000-4000-8000-0000000000c1', 1, interviewId, HOSTING),
        summary: 'stopped',
        decisions: [],
        events: ['BuildBlocked'],
        status: 'failed',
        diagnostics: failedDiagnostics(),
      });
      const loaded = await service.workspace('user-a', conversation.id);
      assert.equal(loaded.executions[0]?.status, 'failed');
      assert.equal(loaded.executions[0]?.diagnostics?.failure?.code, 'ITERATION_LIMIT');
      assert.equal(loaded.executions[0]?.diagnostics?.agentTraces[0]?.code, 'AGENT_NON_PROGRESS');
      assert.equal(loaded.executions[0]?.diagnostics?.verificationRuns[0]?.state, 'failed');
      assert.equal(loaded.executions[0]?.diagnostics?.agentTraces[0]?.completionRejectionReasons[0], 'AGENT_NON_PROGRESS');
      await service.remove('user-a', conversation.id);
      assert.deepEqual(await database.residue(conversation.id), EMPTY);
      await assert.rejects(() => service.workspace('user-a', conversation.id), access(404));
    });

    test(`${kind}: both specification versions and both executions are removed`, async () => {
      const { service, database } = harness(kind);
      const firstInterview = '00000000-0000-4000-8000-0000000000a1';
      const conversation = await seedAsking(service, firstInterview);
      await finishBuild(service, conversation.id, firstInterview, '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000c1', 1, HOSTING, '00000000-0000-4000-8000-0000000000e1', null);
      const secondInterview = '00000000-0000-4000-8000-0000000000a2';
      await service.beginRequest('user-a', conversation.id, 'Make the hero more premium.');
      await service.saveClarification('user-a', conversation.id, {
        id: secondInterview,
        understanding: 'Understood: Make the hero more premium.',
        questions: [question],
      }, 'Make the hero more premium.');
      await finishBuild(service, conversation.id, secondInterview, '00000000-0000-4000-8000-0000000000e2', '00000000-0000-4000-8000-0000000000c1', 2, 'Make the hero more premium.', '00000000-0000-4000-8000-0000000000e2', null);
      const loaded = await service.workspace('user-a', conversation.id);
      assert.equal(loaded.specs.length, 2);
      assert.equal(loaded.executions.length, 2);
      await service.remove('user-a', conversation.id);
      assert.deepEqual(await database.residue(conversation.id), EMPTY);
    });

    test(`${kind}: another user's delete is rejected and leaves every record`, async () => {
      const { service, database } = harness(kind);
      const conversation = await service.create('user-a');
      await service.beginRequest('user-a', conversation.id, HOSTING);
      const before = await database.residue(conversation.id);
      assert.ok(before.messages > 0);
      await assert.rejects(() => service.remove('user-b', conversation.id), access(403));
      assert.deepEqual(await database.residue(conversation.id), before);
      assert.equal((await service.workspace('user-a', conversation.id)).messages.some((message) => message.body === HOSTING), true);
    });

    test(`${kind}: deleting one conversation leaves the other conversation intact`, async () => {
      const { service, database } = harness(kind);
      const first = await seedAsking(service, '00000000-0000-4000-8000-0000000000a1', HOSTING);
      const second = await service.create('user-a');
      await service.beginRequest('user-a', second.id, 'Build a yoga landing page');
      const before = await database.residue(second.id);
      const open = await service.workspace('user-a', second.id);
      await service.remove('user-a', first.id);
      assert.deepEqual(await database.residue(first.id), EMPTY);
      assert.deepEqual(await database.residue(second.id), before);
      const again = await service.workspace('user-a', second.id);
      assert.equal(again.conversation.updatedAt, open.conversation.updatedAt);
      assert.equal(again.messages.some((message) => message.body === 'Build a yoga landing page'), true);
      assert.equal(again.messages.some((message) => message.body === HOSTING), false);
    });

    test(`${kind}: an active build is cancelled and a late completion cannot recreate it`, async () => {
      const { service, database, events } = harness(kind);
      const interviewId = '00000000-0000-4000-8000-0000000000a1';
      const conversation = await seedAsking(service, interviewId);
      await service.beginRun('user-a', conversation.id, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
      const work = beginConversationWork(conversation.id);
      let attempted = false;
      const run = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        attempted = true;
        if (!work.signal.aborted) throw new Error('The build signal was still open.');
        await service.recordExecution({
          userId: 'user-a',
          conversationId: conversation.id,
          clarificationId: interviewId,
          executionId: '00000000-0000-4000-8000-0000000000e9',
          spec: spec('00000000-0000-4000-8000-0000000000c9', 1, interviewId, HOSTING),
          summary: 'late',
          decisions: [],
          events: ['ReadyForReview'],
          status: 'failed',
          diagnostics: failedDiagnostics(),
        });
      })();
      retainConversationRun(conversation.id, run);
      const result = await service.remove('user-a', conversation.id);
      assert.equal(result.deleted, true);
      assert.equal(attempted, true);
      assert.equal(work.signal.aborted, true);
      await assert.rejects(run, access(404));
      assert.deepEqual(await database.residue(conversation.id), EMPTY);
      await assert.rejects(() => service.completeRun({
        userId: 'user-a',
        conversationId: conversation.id,
        clarificationId: interviewId,
        spec: spec('00000000-0000-4000-8000-0000000000c9', 1, interviewId, HOSTING),
        executionId: '00000000-0000-4000-8000-0000000000e9',
        previewId: null,
        previewUrl: null,
        note: 'late',
        summary: 'late',
        quality: null,
        events: [],
        decisions: [],
        codebaseId: '00000000-0000-4000-8000-0000000000e9',
        filePaths: [],
      }), access(404));
      assert.deepEqual(await database.residue(conversation.id), EMPTY);
      assert.equal((await service.list('user-a')).length, 0);
      assert.equal(events.some((item) => item.event === 'conversation.delete.completed' && item.fields?.hadActiveExecution === 1), true);
    });

    test(`${kind}: a shared codebase and an independent project survive`, async () => {
      const { service, database, files, plan } = harness(kind);
      const shared = '00000000-0000-4000-8000-0000000000e1';
      const project = '00000000-0000-4000-8000-0000000000f1';
      files.add(`user-a:${shared}`);
      files.add(`user-a:${project}`);
      const first = await seedAsking(service, '00000000-0000-4000-8000-0000000000a1', HOSTING);
      const second = await seedAsking(service, '00000000-0000-4000-8000-0000000000b1', 'Build a yoga landing page');
      await finishBuild(service, first.id, '00000000-0000-4000-8000-0000000000a1', shared, '00000000-0000-4000-8000-0000000000c1', 1, HOSTING, shared, null);
      await finishBuild(service, second.id, '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000e2', '00000000-0000-4000-8000-0000000000c2', 1, 'Build a yoga landing page', shared, null);
      await service.remove('user-a', first.id);
      assert.deepEqual(await database.residue(first.id), EMPTY);
      assert.deepEqual(plan()?.exclusiveCodebases, []);
      assert.equal(files.has(`user-a:${shared}`), true);
      assert.equal(files.has(`user-a:${project}`), true);
      const kept = await service.workspace('user-a', second.id);
      assert.equal(kept.executions[0]?.codebaseId, shared);
    });
  }

  test('memory rollback cannot restore a conversation deleted while a write was open', async () => {
    resetConversationActivity();
    const database = createMemoryConversationDatabase();
    const service = createConversationService(database, { log: () => {} });
    const conversation = await service.create('user-a');
    await service.beginRequest('user-a', conversation.id, HOSTING);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const late = database.transaction(async (tx) => {
      await tx.lock(conversation.id);
      started();
      await hold;
      await tx.insertMessage({
        id: '00000000-0000-4000-8000-000000000099',
        conversationId: conversation.id,
        sequence: 99,
        role: 'assistant',
        kind: 'completion',
        body: 'late completion',
        refId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    });
    await ready;
    await service.remove('user-a', conversation.id);
    release();
    await assert.rejects(late, access(404));
    assert.deepEqual(await database.residue(conversation.id), EMPTY);
    assert.equal((await service.list('user-a')).length, 0);
  });

  test('mysql tombstone blocks recreating a deleted conversation in a new adapter', async () => {
    const store = createSqlStore();
    const io = {
      query: store.query,
      transaction: <T>(work: (exec: typeof store.query) => Promise<T>) => store.transaction(work),
    };
    const service = createConversationService(createMysqlConversationDatabase(io), { log: () => {} });
    const conversation = await service.create('user-a');
    await service.beginRequest('user-a', conversation.id, HOSTING);
    await service.remove('user-a', conversation.id);
    const restarted = createMysqlConversationDatabase(io);
    await assert.rejects(() => restarted.transaction(async (tx) => {
      await tx.insertConversation({
        id: conversation.id,
        userId: 'user-a',
        title: 'resurrected',
        status: 'idle',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }), access(404));
    assert.deepEqual(await restarted.residue(conversation.id), EMPTY);
  });

  test('temporary worktrees are removed and unrelated directories stay', async () => {
    const { service } = harness('memory');
    const conversation = await service.create('user-a');
    const root = await mkdtemp(path.join(tmpdir(), 'deplai-build-'));
    const outside = await mkdtemp(path.join(tmpdir(), 'keep-project-'));
    try {
      await writeFile(path.join(root, 'note.txt'), 'temp');
      await writeFile(path.join(outside, 'keep.txt'), 'project');
      const work = beginConversationWork(conversation.id);
      work.trackWorktree(root);
      work.trackWorktree(outside);
      work.trackWorktree(path.join(root, '..', path.basename(outside)));
      await service.remove('user-a', conversation.id);
      assert.equal(fs.existsSync(root), false);
      assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('a Ready build worktree kept after the build finishes is still removed on delete', async () => {
    const { service } = harness('memory');
    const conversation = await service.create('user-a');
    const root = await mkdtemp(path.join(tmpdir(), 'deplai-build-'));
    try {
      const work = beginConversationWork(conversation.id);
      work.trackWorktree(root);
      work.release();
      assert.deepEqual(trackedWorktrees(conversation.id), [path.resolve(root)]);
      await service.remove('user-a', conversation.id);
      assert.equal(fs.existsSync(root), false);
      assert.deepEqual(trackedWorktrees(conversation.id), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the orphan sweep removes only old untracked build worktrees', async () => {
    const conversationId = '00000000-0000-4000-8000-0000000000bb';
    const base = await mkdtemp(path.join(tmpdir(), 'sweep-base-'));
    const orphan = await mkdtemp(path.join(base, 'deplai-build-'));
    const fresh = await mkdtemp(path.join(base, 'deplai-build-'));
    const tracked = await mkdtemp(path.join(base, 'deplai-build-'));
    const unrelated = await mkdtemp(path.join(base, 'keep-project-'));
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    try {
      for (const dir of [orphan, tracked, unrelated]) await utimes(dir, old, old);
      const work = beginConversationWork(conversationId);
      work.trackWorktree(tracked);
      work.release();
      const removed = await sweepOrphanWorktrees({ base });
      assert.deepEqual(removed, [path.resolve(orphan)]);
      assert.equal(fs.existsSync(orphan), false);
      assert.equal(fs.existsSync(fresh), true);
      assert.equal(fs.existsSync(tracked), true);
      assert.equal(fs.existsSync(unrelated), true);
    } finally {
      await discardTrackedWorktrees(conversationId);
      await rm(base, { recursive: true, force: true });
    }
  });

  test('deleting a conversation codebase leaves an independent project directory', () => {
    const userId = 'deleteprobe';
    const owned = '00000000-0000-4000-8000-0000000000aa';
    const owner = path.resolve(codebaseRoot(userId, owned), '..');
    const project = path.join(owner, 'project-repo');
    try {
      writeUserCodebase(userId, owned, { 'apps/web/index.html': '<h1>Generated</h1>' });
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, 'keep.txt'), 'project');
      assert.equal(deleteUserCodebase(userId, '../project-repo'), false);
      assert.equal(deleteUserCodebase(userId, '..'), false);
      assert.throws(() => deleteUserCodebase('../deleteprobe', owned));
      assert.equal(deleteUserCodebase(userId, owned), true);
      assert.equal(fs.existsSync(codebaseRoot(userId, owned)), false);
      assert.equal(fs.readFileSync(path.join(project, 'keep.txt'), 'utf8'), 'project');
    } finally {
      fs.rmSync(owner, { recursive: true, force: true });
    }
  });

  test('a sealed conversation cannot record a pipeline execution', async () => {
    const conversationId = '00000000-0000-4000-8000-0000000000c9';
    sealConversation(conversationId);
    let writes = 0;
    await assert.rejects(() => runBuildPipeline({
      userId: 'user-a',
      interviewId: '00000000-0000-4000-8000-0000000000a1',
      answers: [],
      guidelines: {},
      conversationId,
      signal: AbortSignal.abort(),
      recordExecution: async () => { writes += 1; },
    }), access(404));
    assert.equal(writes, 0);
    await assert.rejects(() => executeBuildTask({ signal: AbortSignal.abort() } as ExecuteBuildTaskInput), (error: unknown) => error instanceof AgentTaskFailure && error.code === 'AGENT_CANCELLED');
  });

  test('active deletion navigates to the newest remaining conversation', () => {
    const conversations = [
      { id: 'older', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'newer', updatedAt: '2026-01-02T00:00:00.000Z' },
    ];
    assert.equal(nextConversationPath(conversations, 'newer', 'newer'), '/dashboard/agents/older');
    assert.equal(nextConversationPath(conversations, 'older', 'newer'), null);
    assert.equal(nextConversationPath([{ id: 'newer', updatedAt: '2026-01-02T00:00:00.000Z' }], 'newer', 'newer'), '/dashboard/agents');
    assert.equal(shouldIgnoreDeletedConversation(['newer'], 'newer'), true);
    assert.equal(shouldIgnoreDeletedConversation(['newer'], 'older'), false);
  });

  test('delete events omit message content', () => {
    const lines: string[] = [];
    const original = console.info;
    console.info = ((line?: unknown) => { lines.push(String(line ?? '')); }) as typeof console.info;
    try {
      conversationEvent('conversation.delete.completed', { conversationId: 'conversation-a', userId: 'user-a', hadActiveExecution: 1, durationMs: 4, body: HOSTING });
      conversationEvent('not.an.event', { conversationId: 'conversation-a' });
    } finally {
      console.info = original;
    }
    assert.equal(lines.length, 1);
    const payload = JSON.parse(lines[0] || '{}') as Record<string, unknown>;
    assert.equal(payload.event, 'conversation.delete.completed');
    assert.equal(payload.body, undefined);
    assert.equal(JSON.stringify(payload).includes(HOSTING), false);
  });

  test('the sidebar exposes a named action and a confirmation dialog', () => {
    const shell = readFileSync(path.resolve(process.cwd(), 'src/features/deplai-build/agent-workspace/AgentWorkspaceShell.tsx'), 'utf8');
    const hook = readFileSync(path.resolve(process.cwd(), 'src/features/deplai-build/use-agent-conversation.ts'), 'utf8');
    const route = readFileSync(path.resolve(process.cwd(), 'src/app/api/build/conversations/[id]/route.ts'), 'utf8');
    const migration = readFileSync(path.resolve(process.cwd(), 'migrations/20260926_agent_conversation_tombstones.sql'), 'utf8');
    const apply = readFileSync(path.resolve(process.cwd(), 'scripts/apply-build-migration.ts'), 'utf8');
    assert.match(shell, /Conversation actions for \$\{title\}/);
    assert.match(shell, /Delete conversation/);
    assert.match(shell, /aria-haspopup="menu"/);
    assert.match(shell, /Could not delete conversation\. Try again\./);
    assert.equal(shell.includes('window.confirm'), false);
    assert.match(hook, /method: 'DELETE'/);
    assert.match(hook, /removed\.add\(id\)/);
    assert.match(route, /export async function DELETE/);
    assert.match(route, /Could not delete conversation\./);
    assert.match(migration, /CREATE TABLE IF NOT EXISTS agent_conversation_tombstones/);
    assert.match(apply, /20260926_agent_conversation_tombstones\.sql/);
    const dialog = renderToStaticMarkup(createElement(DeleteConversationDialog, { busy: false, error: '', onCancel: () => {}, onConfirm: () => {} }));
    assert.match(dialog, /Delete this conversation\?/);
    assert.match(dialog, /This will permanently remove the conversation, its messages, build history, specifications, execution records, and saved previews\./);
    assert.match(dialog, /This cannot be undone\./);
    assert.match(dialog, />Cancel</);
    assert.match(dialog, />Delete</);
    const busy = renderToStaticMarkup(createElement(DeleteConversationDialog, { busy: true, error: 'Could not delete conversation. Try again.', onCancel: () => {}, onConfirm: () => {} }));
    assert.match(busy, /Deleting…/);
    assert.match(busy, /role="alert"/);
    assert.match(busy, /Could not delete conversation\. Try again\./);
  });
});
