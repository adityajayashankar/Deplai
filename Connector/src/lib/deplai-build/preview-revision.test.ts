import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerRuntime, retargetRuntime } from './preview-registry';
import type { RuntimeRecord } from './preview-runtime-types';

test('a running preview cannot be retargeted; a cleaned candidate can bind a repaired revision', () => {
  const id = randomUUID();
  const original = 'a'.repeat(64);
  const repaired = 'b'.repeat(64);
  const record = {
    runtimeId: id,
    previewId: id,
    identity: { executionId: id, revisionId: original },
    cleaned: false,
    browser: { ok: true, desktop: true, mobile: true },
  } as unknown as RuntimeRecord;
  registerRuntime(record);
  assert.equal(retargetRuntime(id, repaired), false);
  assert.equal(record.identity.revisionId, original);
  record.cleaned = true;
  assert.equal(retargetRuntime(id, 'short'), false);
  assert.equal(retargetRuntime(id, repaired), true);
  assert.equal(record.identity.revisionId, repaired);
  assert.equal(record.browser, null);
});
