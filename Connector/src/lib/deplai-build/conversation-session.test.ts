import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService } from './conversation-service';
import { ConversationAccessError } from './conversation-types';
import { clarificationReadyForBuild, conversationLifecycle, hydrationKind, openClarification, preferWorkspace, shouldApplyHydration, shouldRenderStream, showWaitingForAnswers, streamConversationId, visibleTranscript } from './conversation-view';
import { restoreInterview, takeAnswers } from './product-interview';
import { previewDocument, restorePreviewSession } from './preview-app';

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

function serviceFor(files = new Map<string, Array<{ path: string; contents: string }>>(), events: string[] = []) {
  let tick = 0;
  let n = 0;
  const service = createConversationService(createMemoryConversationDatabase(), {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
    id: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    readFiles: (userId, codebaseId) => files.get(`${userId}:${codebaseId}`) ?? [],
    writeFiles: (userId, codebaseId, written) => { files.set(`${userId}:${codebaseId}`, written); },
    log: (event, fields) => { events.push(JSON.stringify({ event, ...fields })); },
  });
  return { service, files, events };
}

async function openQuestions(service: ReturnType<typeof serviceFor>['service'], userId: string, conversationId: string, text: string, interviewId: string) {
  await service.beginRequest(userId, conversationId, text);
  await service.saveClarification(userId, conversationId, {
    id: interviewId,
    understanding: `Understood: ${text}`,
    questions: [question],
  }, text);
}

const spec = (id: string, version: number, interviewId: string, request: string) => ({
  id, version, interviewId, originalRequest: request,
});

test('migration keeps conversations owned by the user', () => {
  const sql = readFileSync(path.resolve(process.cwd(), 'migrations/20260926_agent_conversations.sql'), 'utf8');
  for (const table of ['agent_conversations', 'agent_conversation_messages', 'agent_clarifications', 'agent_build_specs', 'agent_executions']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  }
  assert.match(sql, /user_id VARCHAR\(36\) NOT NULL/);
  assert.match(sql, /agent_conversations_user_updated/);
  assert.match(sql, /diagnostics_json JSON NULL/);
});

test('1. conversation A keeps its history after conversation B is created', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', '00000000-0000-4000-8000-0000000000a1');
  const second = await service.create('user-a');
  await openQuestions(service, 'user-a', second.id, 'Build a yoga landing page', '00000000-0000-4000-8000-0000000000b1');
  const again = await service.workspace('user-a', first.id);
  assert.equal(again.messages.some((message) => message.body === 'Build a hosting website'), true);
  assert.equal(again.messages.some((message) => message.body.includes('yoga')), false);
  assert.equal(again.clarifications[0]?.understanding.includes('hosting'), true);
  const list = await service.list('user-a');
  assert.deepEqual(list.map((item) => item.id), [second.id, first.id]);
});

test('2. waiting questions and selected answers survive leaving the conversation', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', '00000000-0000-4000-8000-0000000000a1');
  await service.saveChoices('user-a', first.id, '00000000-0000-4000-8000-0000000000a1', { audience: 'teams' }, { audience: '' });
  const second = await service.create('user-a');
  await openQuestions(service, 'user-a', second.id, 'Build a yoga landing page', '00000000-0000-4000-8000-0000000000b1');
  const again = await service.workspace('user-a', first.id);
  assert.equal(again.conversation.status, 'asking');
  assert.equal(again.clarifications[0]?.status, 'open');
  assert.equal(again.clarifications[0]?.choices.audience, 'teams');
  assert.equal(again.clarifications[0]?.questions[0]?.prompt, 'Who is the site for?');
  assert.equal(again.clarifications[0]?.questions[0]?.recommendationId, 'developers');
});

test('3. a build that finishes after a switch stays on conversation A', async () => {
  const { service, files } = serviceFor();
  const first = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', interviewId);
  await service.beginRun('user-a', first.id, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
  const second = await service.create('user-a');
  await service.beginRequest('user-a', second.id, 'Build a yoga landing page');
  assert.equal((await service.workspace('user-a', first.id)).conversation.status, 'writing');
  const executionId = '00000000-0000-4000-8000-0000000000e1';
  files.set(`user-a:${executionId}`, [{ path: 'apps/web/index.html', contents: '<h1>Hosting</h1>' }]);
  await service.completeRun({
    userId: 'user-a', conversationId: first.id, clarificationId: interviewId,
    spec: spec('00000000-0000-4000-8000-0000000000c1', 1, interviewId, 'Build a hosting website'),
    executionId, previewId: '00000000-0000-4000-8000-0000000000d1', previewUrl: '/api/build/preview/00000000-0000-4000-8000-0000000000d1',
    note: 'Hosting services is ready to review.', summary: 'Compare plans and start signup.',
    quality: { runtime: true, intent: true, coverage: true, visual: true, identity: true },
    events: ['BuildSpecCreated', 'ReadyForReview'], decisions: [{ question: 'Who is the site for?', answer: 'Developers' }],
    codebaseId: executionId, filePaths: ['apps/web/index.html'],
  });
  const again = await service.workspace('user-a', first.id);
  const other = await service.workspace('user-a', second.id);
  assert.equal(again.conversation.status, 'done');
  assert.equal(again.executions[0]?.status, 'ready');
  assert.equal(again.revisions[executionId]?.source, 'legacy');
  assert.equal((await service.executionFile('user-a', first.id, executionId, 'legacy', 'apps/web/index.html'))?.contents, '<h1>Hosting</h1>');
  await assert.rejects(service.executionFile('user-a', second.id, executionId, 'legacy', 'apps/web/index.html'), /not found/i);
  assert.equal(other.executions.length, 0);
  assert.equal(other.messages.some((message) => message.body.includes('Hosting')), false);
});

test('4. refreshing a completed conversation returns the transcript, files, and preview identity', async () => {
  const { service, files } = serviceFor();
  const first = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', interviewId);
  await service.beginRun('user-a', first.id, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
  const executionId = '00000000-0000-4000-8000-0000000000e1';
  files.set(`user-a:${executionId}`, [{ path: 'apps/web/index.html', contents: '<h1>Hosting</h1>' }, { path: '.deplai/preview.html', contents: '<html></html>' }]);
  await service.completeRun({
    userId: 'user-a', conversationId: first.id, clarificationId: interviewId,
    spec: spec('00000000-0000-4000-8000-0000000000c1', 1, interviewId, 'Build a hosting website'),
    executionId, previewId: '00000000-0000-4000-8000-0000000000d1', previewUrl: '/api/build/preview/00000000-0000-4000-8000-0000000000d1',
    note: 'Ready.', summary: 'Plans.', quality: { runtime: true }, events: ['ReadyForReview'], decisions: [],
    codebaseId: executionId, filePaths: ['apps/web/index.html', '.deplai/preview.html'],
  });
  const refreshed = await service.workspace('user-a', first.id);
  assert.equal(refreshed.messages.some((message) => message.kind === 'request'), true);
  const source = await service.executionRevision('user-a', first.id, executionId);
  assert.equal(source.source, 'legacy');
  assert.equal(source.files.some((file) => file.path === 'apps/web/index.html'), true);
  assert.equal(source.files.some((file) => file.path === '.deplai/preview.html'), false);
  assert.equal(refreshed.executions[0]?.previewId, '00000000-0000-4000-8000-0000000000d1');
  assert.equal(refreshed.executions[0]?.specVersion, 1);
  assert.equal(refreshed.conversation.id, first.id);
});

test('5. switching between two built conversations does not mix files or status', async () => {
  const { service, files } = serviceFor();
  const first = await service.create('user-a');
  const second = await service.create('user-a');
  const rounds = [
    { conversation: first, interview: '00000000-0000-4000-8000-0000000000a1', execution: '00000000-0000-4000-8000-0000000000e1', specId: '00000000-0000-4000-8000-0000000000c1', body: 'Build a hosting website', html: '<h1>Hosting</h1>' },
    { conversation: second, interview: '00000000-0000-4000-8000-0000000000b1', execution: '00000000-0000-4000-8000-0000000000e2', specId: '00000000-0000-4000-8000-0000000000c2', body: 'Build a yoga landing page', html: '<h1>Yoga</h1>' },
  ] as const;
  for (const round of rounds) {
    await openQuestions(service, 'user-a', round.conversation.id, round.body, round.interview);
    await service.beginRun('user-a', round.conversation.id, round.interview, [{ questionId: 'audience', choice: 'developers' }]);
    files.set(`user-a:${round.execution}`, [{ path: 'apps/web/index.html', contents: round.html }]);
    await service.completeRun({
      userId: 'user-a', conversationId: round.conversation.id, clarificationId: round.interview,
      spec: spec(round.specId, 1, round.interview, round.body),
      executionId: round.execution, previewId: null, previewUrl: null, note: round.body, summary: '', quality: null,
      events: [], decisions: [], codebaseId: round.execution, filePaths: ['apps/web/index.html'],
    });
  }
  for (const id of [first.id, second.id, first.id, second.id]) {
    const loaded = await service.workspace('user-a', id);
    const expected = rounds.find((round) => round.conversation.id === id)!;
    assert.deepEqual(Object.keys(loaded.revisions), [expected.execution]);
    assert.equal((await service.executionFile('user-a', id, expected.execution, 'legacy', 'apps/web/index.html'))?.contents, expected.html);
    assert.equal(loaded.messages.filter((message) => message.kind === 'request').every((message) => message.body === expected.body), true);
  }
});

test('6. a stream event for conversation A is not rendered while B is active', () => {
  const event = { conversationId: 'conversation-a', executionId: 'execution-1' };
  assert.equal(streamConversationId(event), 'conversation-a');
  assert.equal(shouldRenderStream('conversation-b', event), false);
  assert.equal(shouldRenderStream('conversation-a', event), true);
});

test('7. a late hydration response cannot overwrite the conversation that is now active', () => {
  assert.equal(shouldApplyHydration('conversation-b', 'conversation-a', 1, 2), false);
  assert.equal(shouldApplyHydration('conversation-b', 'conversation-b', 1, 2), false);
  assert.equal(shouldApplyHydration('conversation-b', 'conversation-b', 2, 2), true);
  const fetched = { conversation: { id: 'conversation-a', updatedAt: '2026-01-01T00:00:01.000Z' }, messages: ['old'] };
  const published = { conversation: { id: 'conversation-a', updatedAt: '2026-01-01T00:00:02.000Z' }, messages: ['old', 'done'] };
  assert.equal(preferWorkspace(fetched, published).messages.length, 2);
  assert.equal(preferWorkspace(published, fetched).messages.length, 2);
});

test('8. a failed hydration is not treated as an empty conversation', () => {
  assert.equal(hydrationKind({ phase: 'error', messageCount: 0 }), 'error');
  assert.notEqual(hydrationKind({ phase: 'error', messageCount: 0 }), 'empty');
  assert.equal(hydrationKind({ phase: 'ready', messageCount: 0 }), 'empty');
  assert.equal(hydrationKind({ phase: 'denied', messageCount: 0 }), 'denied');
});

test('9. a follow-up build keeps the original transcript and both executions', async () => {
  const { service, files } = serviceFor();
  const first = await service.create('user-a');
  const firstInterview = '00000000-0000-4000-8000-0000000000a1';
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', firstInterview);
  await service.beginRun('user-a', first.id, firstInterview, [{ questionId: 'audience', choice: 'developers' }]);
  files.set('user-a:00000000-0000-4000-8000-0000000000e1', [{ path: 'apps/web/index.html', contents: '<h1>Hosting</h1>' }]);
  await service.completeRun({
    userId: 'user-a', conversationId: first.id, clarificationId: firstInterview,
    spec: spec('00000000-0000-4000-8000-0000000000c1', 1, firstInterview, 'Build a hosting website'),
    executionId: '00000000-0000-4000-8000-0000000000e1', previewId: null, previewUrl: null,
    note: 'First build.', summary: 'v1', quality: null, events: ['ReadyForReview'], decisions: [],
    codebaseId: '00000000-0000-4000-8000-0000000000e1', filePaths: ['apps/web/index.html'],
  });
  const secondInterview = '00000000-0000-4000-8000-0000000000a2';
  await openQuestions(service, 'user-a', first.id, 'Make the hero more premium.', secondInterview);
  await service.beginRun('user-a', first.id, secondInterview, [{ questionId: 'audience', choice: 'teams' }]);
  files.set('user-a:00000000-0000-4000-8000-0000000000e2', [{ path: 'apps/web/index.html', contents: '<h1>Premium</h1>' }]);
  await service.completeRun({
    userId: 'user-a', conversationId: first.id, clarificationId: secondInterview,
    spec: spec('00000000-0000-4000-8000-0000000000c1', 2, secondInterview, 'Make the hero more premium.'),
    executionId: '00000000-0000-4000-8000-0000000000e2', previewId: null, previewUrl: null,
    note: 'Second build.', summary: 'v2', quality: null, events: ['ReadyForReview'], decisions: [],
    codebaseId: '00000000-0000-4000-8000-0000000000e2', filePaths: ['apps/web/index.html'],
  });
  const loaded = await service.workspace('user-a', first.id);
  const requests = loaded.messages.filter((message) => message.kind === 'request').map((message) => message.body);
  assert.deepEqual(requests, ['Build a hosting website', 'Make the hero more premium.']);
  assert.equal(loaded.executions.length, 2);
  assert.deepEqual(loaded.specs.map((item) => item.version), [1, 2]);
  assert.equal((await service.executionFile('user-a', first.id, '00000000-0000-4000-8000-0000000000e1', 'legacy', 'apps/web/index.html'))?.contents, '<h1>Hosting</h1>');
  assert.equal((await service.executionFile('user-a', first.id, '00000000-0000-4000-8000-0000000000e2', 'legacy', 'apps/web/index.html'))?.contents, '<h1>Premium</h1>');
  assert.deepEqual(visibleTranscript(loaded.messages).map((row) => row.type), ['request', 'questions', 'files', 'request', 'questions', 'files']);
});

test('10. another user cannot read a conversation', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', '00000000-0000-4000-8000-0000000000a1');
  await assert.rejects(() => service.workspace('user-b', first.id), (error: unknown) => error instanceof ConversationAccessError && error.status === 403 && /Access denied/.test(error.message));
  await assert.rejects(() => service.workspace('user-a', '00000000-0000-4000-8000-000000000099'), (error: unknown) => error instanceof ConversationAccessError && error.status === 404);
  assert.equal((await service.list('user-b')).length, 0);
});

test('stopping a build discards a later completion and keeps the prior transcript', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', interviewId);
  await service.beginRun('user-a', first.id, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
  await service.cancel('user-a', first.id);
  await service.completeRun({
    userId: 'user-a', conversationId: first.id, clarificationId: interviewId,
    spec: spec('00000000-0000-4000-8000-0000000000c1', 1, interviewId, 'Build a hosting website'),
    executionId: '00000000-0000-4000-8000-0000000000e1', previewId: null, previewUrl: null,
    note: 'Should not attach.', summary: '', quality: null, events: [], decisions: [],
    codebaseId: '00000000-0000-4000-8000-0000000000e1', filePaths: [],
  });
  const loaded = await service.workspace('user-a', first.id);
  assert.equal(loaded.conversation.status, 'blocked');
  assert.equal(loaded.executions.length, 0);
  assert.equal(loaded.messages.some((message) => message.body === 'Build a hosting website'), true);
  assert.equal(loaded.messages.some((message) => message.body === 'Stopped.'), true);
});

test('legacy title-only conversations keep the request instead of looking empty', async () => {
  const { service } = serviceFor();
  const result = await service.importLegacy('user-a', [{ id: 'not-a-uuid', title: 'Build a hosting website' }]);
  assert.equal(result.imported.length, 1);
  const loaded = await service.workspace('user-a', result.imported[0]!);
  assert.equal(loaded.messages[0]?.body, 'Build a hosting website');
  assert.equal(loaded.messages.some((message) => message.kind === 'notice'), true);
  assert.notEqual(hydrationKind({ phase: 'ready', messageCount: loaded.messages.length }), 'empty');
});

test('an interview can be restored for the same user and then answered', () => {
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  restoreInterview('user-restore', { id: interviewId, understanding: 'A hosting site for visitors.', questions: [question] }, 'Build a hosting website');
  const confirmed = takeAnswers('user-restore', interviewId, [{ questionId: 'audience', choice: 'teams' }]);
  assert.equal(confirmed.decisions[0]?.answer, 'Teams');
  assert.throws(() => takeAnswers('someone-else', interviewId, [{ questionId: 'audience', choice: 'teams' }]), /another idea/);
});

test('a preview can be restored for its execution without reusing another user session', () => {
  const previewId = '00000000-0000-4000-8000-0000000000d1';
  const restored = restorePreviewSession(previewId, 'user-preview', '<html><h1>Hosting</h1></html>', {
    buildSpecId: '00000000-0000-4000-8000-0000000000c1',
    buildSpecVersion: 1,
    executionId: '00000000-0000-4000-8000-0000000000e1',
    interviewId: '00000000-0000-4000-8000-0000000000a1',
    conversationId: '00000000-0000-4000-8000-0000000000b1',
  });
  assert.equal(restored, true);
  assert.match(previewDocument(previewId, 'user-preview') || '', /Hosting/);
  assert.equal(previewDocument(previewId, 'user-other'), null);
});

test('zero clarification questions are accepted and the build can start', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  const request = 'Build a project management application for small software teams.';
  await service.beginRequest('user-a', first.id, request);
  await service.saveClarification('user-a', first.id, {
    id: interviewId,
    understanding: 'The request already decides the product-defining facts.',
    questions: [],
  }, request);
  const saved = await service.workspace('user-a', first.id);
  assert.equal(saved.conversation.status, 'idle');
  assert.equal(saved.clarifications[0]?.status, 'accepted');
  assert.equal(saved.clarifications[0]?.questions.length, 0);
  assert.equal(saved.messages.some((message) => message.body === 'Waiting for answers'), false);
  assert.equal(openClarification(saved), null);
  assert.equal(showWaitingForAnswers(saved), false);
  assert.equal(conversationLifecycle(saved), 'ready');
  assert.equal(clarificationReadyForBuild(saved)?.id, interviewId);
  const started = await service.beginRun('user-a', first.id, interviewId, []);
  assert.equal(started.conversation.status, 'writing');
  assert.equal(started.messages.some((message) => message.body === 'Accepted the recommended answers.'), false);
  assert.equal(showWaitingForAnswers(started), false);
  assert.equal(conversationLifecycle(started), 'building');
});

test('required questions block the build until they are answered', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  await openQuestions(service, 'user-a', first.id, 'Build me a website.', interviewId);
  const waiting = await service.workspace('user-a', first.id);
  assert.equal(waiting.conversation.status, 'asking');
  assert.equal(waiting.clarifications[0]?.status, 'open');
  assert.equal(showWaitingForAnswers(waiting), true);
  assert.equal(conversationLifecycle(waiting), 'waiting');
  assert.equal(clarificationReadyForBuild(waiting), null);
  await assert.rejects(() => service.beginRun('user-a', first.id, interviewId, []), /Answer each question/);
  const still = await service.workspace('user-a', first.id);
  assert.equal(still.conversation.status, 'asking');
  assert.equal(still.clarifications[0]?.status, 'open');
  assert.equal(still.executions.length, 0);
});

test('a blocked build overrides an open clarification with no questions', async () => {
  const blocked = {
    conversation: { id: 'c', userId: 'u', title: 'Project', status: 'blocked' as const, createdAt: '2026-09-26T08:23:13.436Z', updatedAt: '2026-09-26T08:23:13.436Z' },
    clarifications: [{
      id: 'q', conversationId: 'c', userId: 'u', requestText: 'Build a project management application',
      understanding: 'The request already decides the product-defining facts.',
      questions: [], choices: {}, custom: {}, status: 'open' as const,
      createdAt: '2026-09-26T08:20:10.750Z', updatedAt: '2026-09-26T08:20:10.750Z',
    }],
  };
  assert.equal(openClarification(blocked), null);
  assert.equal(showWaitingForAnswers(blocked), false);
  assert.equal(conversationLifecycle(blocked), 'blocked');
  assert.equal(clarificationReadyForBuild(blocked), null);
  const blockedWithQuestions = { ...blocked, clarifications: [{ ...blocked.clarifications[0], questions: [question] }] };
  assert.ok(openClarification(blockedWithQuestions));
  assert.equal(showWaitingForAnswers(blockedWithQuestions), false);
  assert.equal(conversationLifecycle(blockedWithQuestions), 'blocked');

  const { service } = serviceFor();
  const first = await service.create('user-a');
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', interviewId);
  await service.beginRun('user-a', first.id, interviewId, [{ questionId: 'audience', choice: 'developers' }]);
  await service.failRequest('user-a', first.id, 'Agent task task-database failed: ITERATION_LIMIT: Agent iteration limit reached');
  const failed = await service.workspace('user-a', first.id);
  assert.equal(failed.conversation.status, 'blocked');
  assert.equal(failed.clarifications[0]?.status, 'accepted');
  assert.equal(showWaitingForAnswers(failed), false);
  assert.equal(conversationLifecycle(failed), 'blocked');
  assert.match(failed.messages.find((message) => message.kind === 'error')?.body ?? '', /task-database/);
});

test('a later resolved clarification can start after an earlier build failed', async () => {
  const { service } = serviceFor();
  const first = await service.create('user-a');
  const earlier = '00000000-0000-4000-8000-0000000000a1';
  const later = '00000000-0000-4000-8000-0000000000a2';
  const request = 'Build a project management application for small software teams.';
  await service.beginRequest('user-a', first.id, request);
  await service.saveClarification('user-a', first.id, {
    id: earlier,
    understanding: 'The request already decides the product-defining facts.',
    questions: [],
  }, request);
  await service.beginRun('user-a', first.id, earlier, []);
  await service.failRequest('user-a', first.id, 'Agent task task-database failed: ITERATION_LIMIT: Agent iteration limit reached');
  await service.beginRequest('user-a', first.id, request);
  await service.saveClarification('user-a', first.id, {
    id: later,
    understanding: 'The request already decides the product-defining facts.',
    questions: [],
  }, request);
  const idle = await service.workspace('user-a', first.id);
  assert.equal(idle.conversation.status, 'idle');
  assert.equal(clarificationReadyForBuild(idle)?.id, later);
  const started = await service.beginRun('user-a', first.id, later, []);
  assert.equal(started.conversation.status, 'writing');
  assert.equal(started.clarification.id, later);
  assert.equal(started.messages.some((message) => message.kind === 'milestone' && message.refId === later), true);
});

test('conversation events record creation and execution without message text', async () => {
  const { service, events } = serviceFor();
  const first = await service.create('user-a');
  await openQuestions(service, 'user-a', first.id, 'Build a hosting website', '00000000-0000-4000-8000-0000000000a1');
  await service.workspace('user-a', first.id);
  assert.equal(events.some((event) => event.includes('"event":"conversation.created"')), true);
  assert.equal(events.some((event) => event.includes('"event":"conversation.hydration.started"')), true);
  assert.equal(events.some((event) => event.includes('"event":"conversation.hydration.completed"')), true);
  assert.equal(events.some((event) => event.includes('"event":"message.persisted"')), true);
  assert.equal(events.some((event) => event.includes('Build a hosting website')), false);
});
