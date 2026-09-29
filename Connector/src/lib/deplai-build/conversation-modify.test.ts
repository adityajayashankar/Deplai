import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService } from './conversation-service';
import { ConversationAccessError, ConversationRequestError } from './conversation-types';
import { visibleTranscript } from './conversation-view';
import { composeChange, modifyTarget, transcriptItems } from '../../features/deplai-build/agent-workspace/workspace-model';

const INTERVIEW = '00000000-0000-4000-8000-0000000000a1';
const E1 = '00000000-0000-4000-8000-0000000000e1';
const SPEC = { id: '00000000-0000-4000-8000-0000000000c1', version: 1, interviewId: INTERVIEW, originalRequest: 'Build a shopping app' };

function serviceFor() {
  let tick = 0;
  let n = 0;
  return createConversationService(createMemoryConversationDatabase(), {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
    id: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    readFiles: () => [],
    writeFiles: () => undefined,
    log: () => undefined,
  });
}

async function finishedBuild(service: ReturnType<typeof serviceFor>) {
  const conversation = await service.create('user-a');
  await service.beginRequest('user-a', conversation.id, 'Build a shopping app');
  await service.saveClarification('user-a', conversation.id, { id: INTERVIEW, understanding: 'A shop', questions: [] }, 'Build a shopping app');
  await service.beginRun('user-a', conversation.id, INTERVIEW, []);
  await service.completeRun({
    userId: 'user-a', conversationId: conversation.id, clarificationId: INTERVIEW, spec: SPEC,
    executionId: E1, previewId: null, previewUrl: null, note: 'Ready.', summary: 'Shop.', quality: {},
    events: [], decisions: [], codebaseId: E1, filePaths: ['app/page.tsx'],
  });
  return conversation;
}

test('a change request starts a writing build against the finished build and records it durably', async () => {
  const service = serviceFor();
  const conversation = await finishedBuild(service);
  const begun = await service.beginModify('user-a', conversation.id, E1.toUpperCase(), '  Add a wishlist page for saved products  ');
  assert.equal(begun.conversation.status, 'writing');
  assert.equal(begun.modifyTarget.execution.id, E1);
  assert.equal(begun.modifyTarget.request, 'Add a wishlist page for saved products');
  assert.equal(begun.clarification.id, INTERVIEW);
  assert.equal(begun.fixTarget, null);
  const workspace = await service.workspace('user-a', conversation.id);
  const change = workspace.messages.find((item) => item.kind === 'change');
  assert.equal(change?.role, 'user');
  assert.equal(change?.refId, E1);
  assert.equal(change?.body, 'Add a wishlist page for saved products');
  assert.match(workspace.messages.at(-1)?.body ?? '', /^Changing build 00000000/);
  assert.equal(workspace.messages.at(-1)?.refId, INTERVIEW);
  assert.ok(visibleTranscript(workspace.messages).some((row) => row.type === 'request' && row.id === change?.id));
  const items = transcriptItems(workspace);
  assert.ok(items.some((item) => item.type === 'request' && item.message.kind === 'change'));
  assert.equal(items.filter((item) => item.type === 'execution').at(-1)?.type === 'execution' && (items.filter((item) => item.type === 'execution').at(-1) as { modify?: boolean }).modify, true);
});

test('a change is refused while building, for unfinished builds, other owners and vague requests', async () => {
  const service = serviceFor();
  const conversation = await finishedBuild(service);
  await assert.rejects(service.beginModify('user-a', conversation.id, E1, 'short'), (error: unknown) => error instanceof ConversationRequestError && error.status === 400);
  await assert.rejects(service.beginModify('user-a', conversation.id, 'not-a-uuid', 'Add a wishlist page'), (error: unknown) => error instanceof ConversationRequestError && error.status === 400);
  await assert.rejects(service.beginModify('user-b', conversation.id, E1, 'Add a wishlist page'), (error: unknown) => error instanceof ConversationAccessError && error.status === 403);
  await assert.rejects(service.beginModify('user-a', conversation.id, '00000000-0000-4000-8000-0000000000ff', 'Add a wishlist page'), ConversationAccessError);
  const other = await service.create('user-a');
  await assert.rejects(service.beginModify('user-a', other.id, E1, 'Add a wishlist page'), (error: unknown) => error instanceof ConversationRequestError && error.status === 409);

  await service.beginModify('user-a', conversation.id, E1, 'Add a wishlist page');
  await assert.rejects(service.beginModify('user-a', conversation.id, E1, 'Add a second change'), (error: unknown) => error instanceof ConversationRequestError && error.status === 409 && /still working/.test(error.message));
  const E2 = '00000000-0000-4000-8000-0000000000e2';
  await service.recordExecution({ userId: 'user-a', conversationId: conversation.id, clarificationId: INTERVIEW, spec: SPEC, executionId: E2, status: 'running', summary: '', events: [], decisions: [], diagnostics: null });
  await service.recordExecution({ userId: 'user-a', conversationId: conversation.id, clarificationId: INTERVIEW, spec: SPEC, executionId: E2, status: 'failed', summary: 'Integration failed.', events: [], decisions: [], diagnostics: null });
  await assert.rejects(service.beginModify('user-a', conversation.id, E2, 'Add a wishlist page'), (error: unknown) => error instanceof ConversationRequestError && error.status === 409 && /Only a finished build/.test(error.message));
  const retried = await service.beginModify('user-a', conversation.id, E1, 'Add a wishlist page again');
  assert.equal(retried.conversation.status, 'writing', 'a failed change leaves the finished build changeable');
});

test('the client offers in-place changes only for a finished build with a stored revision', async () => {
  const service = serviceFor();
  const conversation = await finishedBuild(service);
  const workspace = await service.workspace('user-a', conversation.id);
  assert.equal(modifyTarget(workspace), null, 'legacy file copies cannot seed a change');
  const stored: typeof workspace = { ...workspace, revisions: { [E1]: { source: 'revision', headRevisionId: 'a'.repeat(64), kind: 'ready', fileCount: 1, totalBytes: 10 } } };
  assert.equal(modifyTarget(stored)?.id, E1);
  assert.equal(modifyTarget({ ...stored, conversation: { ...stored.conversation, status: 'writing' } }), null);
  assert.equal(composeChange(' Add a wishlist ', [{ id: 'f', kind: 'file', label: 'page', text: 'app/page.tsx' }]), 'Add a wishlist\n\nContext:\n- app/page.tsx');
});
