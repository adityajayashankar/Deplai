import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryConversationDatabase } from './conversation-memory';
import { createConversationService } from './conversation-service';
import { ConversationAccessError, ConversationRequestError } from './conversation-types';
import { acceptedAnswers } from './conversation-view';

const question = {
  id: 'audience',
  field: 'audience',
  prompt: 'Who is the product for?',
  recommendationId: 'teams',
  options: [
    { id: 'teams', label: 'Teams', detail: 'Small software teams' },
    { id: 'agencies', label: 'Agencies', detail: 'Client delivery' },
  ],
};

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

async function failedBuild(service: ReturnType<typeof serviceFor>, interviewId: string, withQuestion = true) {
  const conversation = await service.create('user-a');
  await service.beginRequest('user-a', conversation.id, 'Build a project tracker for teams');
  await service.saveClarification('user-a', conversation.id, { id: interviewId, understanding: 'A tracker', questions: withQuestion ? [question] : [] }, 'Build a project tracker for teams');
  await service.beginRun('user-a', conversation.id, interviewId, withQuestion ? [{ questionId: 'audience', choice: 'custom:Remote studios' }] : []);
  await service.failRequest('user-a', conversation.id, 'Agent task task-backend failed: REPAIR_DECISION_REQUIRED: no edit.');
  return conversation;
}

test('retry re-runs the accepted specification in the same conversation', async () => {
  const service = serviceFor();
  const interviewId = '00000000-0000-4000-8000-0000000000a1';
  const conversation = await failedBuild(service, interviewId);
  const before = await service.workspace('user-a', conversation.id);
  assert.equal(before.conversation.status, 'blocked');
  const begun = await service.beginRun('user-a', conversation.id, interviewId, [], { retry: true });
  assert.equal(begun.conversation.status, 'writing');
  assert.equal(begun.conversation.id, conversation.id);
  assert.equal(begun.clarification.status, 'accepted');
  assert.equal(begun.clarification.custom.audience, 'Remote studios');
  const after = await service.workspace('user-a', conversation.id);
  assert.equal(after.messages.filter((item) => item.kind === 'answers').length, 1, 'answers are not recorded twice');
  assert.equal(after.messages.at(-1)?.kind, 'milestone');
  assert.match(after.messages.at(-1)?.body ?? '', /Retrying/);
  assert.deepEqual(acceptedAnswers(begun.clarification), [{ questionId: 'audience', choice: 'custom:Remote studios' }]);
});

test('retry works for a request that needed no questions', async () => {
  const service = serviceFor();
  const interviewId = '00000000-0000-4000-8000-0000000000b1';
  const conversation = await failedBuild(service, interviewId, false);
  const begun = await service.beginRun('user-a', conversation.id, interviewId, [], { retry: true });
  assert.equal(begun.conversation.status, 'writing');
  assert.deepEqual(acceptedAnswers(begun.clarification), []);
});

test('retry is refused while a build is running or after it is ready', async () => {
  const service = serviceFor();
  const interviewId = '00000000-0000-4000-8000-0000000000c1';
  const conversation = await failedBuild(service, interviewId);
  await service.beginRun('user-a', conversation.id, interviewId, [], { retry: true });
  await assert.rejects(
    service.beginRun('user-a', conversation.id, interviewId, [], { retry: true }),
    (error: unknown) => error instanceof ConversationRequestError && error.status === 409,
  );
});

test('retry is refused for an older request and for another user', async () => {
  const service = serviceFor();
  const first = '00000000-0000-4000-8000-0000000000d1';
  const conversation = await failedBuild(service, first);
  await service.beginRequest('user-a', conversation.id, 'Build a second tracker for agencies');
  await service.saveClarification('user-a', conversation.id, { id: '00000000-0000-4000-8000-0000000000d2', understanding: 'Second', questions: [] }, 'Build a second tracker for agencies');
  await service.beginRun('user-a', conversation.id, '00000000-0000-4000-8000-0000000000d2', []);
  await service.failRequest('user-a', conversation.id, 'Stopped.');
  await assert.rejects(
    service.beginRun('user-a', conversation.id, first, [], { retry: true }),
    (error: unknown) => error instanceof ConversationRequestError && error.status === 409,
  );
  await assert.rejects(
    service.beginRun('user-b', conversation.id, '00000000-0000-4000-8000-0000000000d2', [], { retry: true }),
    (error: unknown) => error instanceof ConversationAccessError && error.status === 403,
  );
});

test('retry is refused when the newest request never reached a specification', async () => {
  const service = serviceFor();
  const interviewId = '00000000-0000-4000-8000-0000000000e1';
  const conversation = await failedBuild(service, interviewId);
  await service.beginRequest('user-a', conversation.id, 'Build something completely different');
  await service.failRequest('user-a', conversation.id, 'The questions could not be prepared.');
  await assert.rejects(
    service.beginRun('user-a', conversation.id, interviewId, [], { retry: true }),
    (error: unknown) => error instanceof ConversationRequestError && error.status === 409 && /Send it again/.test(error.message),
  );
});

test('acceptedAnswers falls back to the stored choice, then the recommendation', () => {
  assert.deepEqual(acceptedAnswers({ questions: [question], choices: { audience: 'agencies' }, custom: {} }), [{ questionId: 'audience', choice: 'agencies' }]);
  assert.deepEqual(acceptedAnswers({ questions: [question], choices: {}, custom: { audience: '  ' } }), [{ questionId: 'audience', choice: 'teams' }]);
});
