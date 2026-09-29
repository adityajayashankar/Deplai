import assert from 'node:assert/strict';
import test from 'node:test';
import { hasPaidDeplaiAgentAccess } from './deplai-agent-entitlement';

test('DeplAI Agent requires a fulfilled paid Starter or Pro subscription', () => {
  assert.equal(hasPaidDeplaiAgentAccess(null, true), false);
  assert.equal(hasPaidDeplaiAgentAccess({ planId: 'free', status: 'active', cadence: 'monthly' }, true), false);
  assert.equal(hasPaidDeplaiAgentAccess({ planId: 'starter_20', status: 'trialing', cadence: 'monthly' }, true), false);
  assert.equal(hasPaidDeplaiAgentAccess({ planId: 'starter_20', status: 'active', cadence: 'complimentary' }, true), false);
  assert.equal(hasPaidDeplaiAgentAccess({ planId: 'starter_20', status: 'active', cadence: 'monthly' }, true), true);
  assert.equal(hasPaidDeplaiAgentAccess({ planId: 'pro_50', status: 'active', cadence: 'yearly' }, true), true);
});

test('local billing-disabled development keeps the existing open-access behavior', () => {
  assert.equal(hasPaidDeplaiAgentAccess(null, false), true);
});
