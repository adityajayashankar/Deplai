import assert from 'node:assert/strict';
import test from 'node:test';
import { hasDeplaiAgentAccess } from './deplai-agent-entitlement';

test('DeplAI Agent follows active paid or owner-granted Starter and Pro access', () => {
  assert.equal(hasDeplaiAgentAccess(null, true), false);
  assert.equal(hasDeplaiAgentAccess({ planId: 'free', status: 'active', cadence: 'monthly' }, true), false);
  assert.equal(hasDeplaiAgentAccess({ planId: 'free', status: 'active', cadence: 'complimentary' }, true), false);
  assert.equal(hasDeplaiAgentAccess({ planId: 'starter_20', status: 'trialing', cadence: 'monthly' }, true), false);
  assert.equal(hasDeplaiAgentAccess({ planId: 'pro_50', status: 'cancelled', cadence: 'complimentary' }, true), false);
  assert.equal(hasDeplaiAgentAccess({ planId: 'pro_50', status: 'active', cadence: 'trial' }, true), false);
  assert.equal(hasDeplaiAgentAccess({ planId: 'starter_20', status: 'active', cadence: 'complimentary' }, true), true);
  assert.equal(hasDeplaiAgentAccess({ planId: 'pro_50', status: 'active', cadence: 'complimentary' }, true), true);
  assert.equal(hasDeplaiAgentAccess({ planId: 'starter_20', status: 'active', cadence: 'monthly' }, true), true);
  assert.equal(hasDeplaiAgentAccess({ planId: 'pro_50', status: 'active', cadence: 'yearly' }, true), true);
});

test('local billing-disabled development keeps the existing open-access behavior', () => {
  assert.equal(hasDeplaiAgentAccess(null, false), true);
});
