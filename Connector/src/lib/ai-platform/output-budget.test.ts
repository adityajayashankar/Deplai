import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  capRequestedOutputTokens,
  DEFAULT_INTERNAL_MAX_OUTPUT_TOKENS,
  parseBoundedInteger,
  resolveOutputBudget,
  UNKNOWN_PROVIDER_OUTPUT_FALLBACK,
} from './output-budget';

test('output budget keeps the task request when the provider and internal ceilings are higher', () => {
  const decision = resolveOutputBudget({
    taskRequested: 16_384,
    providerMax: 131_072,
    internalMax: DEFAULT_INTERNAL_MAX_OUTPUT_TOKENS,
  });
  assert.equal(decision.effectiveOutputTokens, 16_384);
  assert.equal(decision.capSource, 'task');
  assert.equal(capRequestedOutputTokens(16_384, 32_768), 16_384);
  assert.ok(decision.effectiveOutputTokens > 4000);
});

test('output budget uses the provider maximum when it is below the task request', () => {
  const decision = resolveOutputBudget({ taskRequested: 16_384, providerMax: 8192, internalMax: 32_768 });
  assert.equal(decision.effectiveOutputTokens, 8192);
  assert.equal(decision.capSource, 'provider');
});

test('output budget uses the internal safety ceiling when the task request is larger', () => {
  const decision = resolveOutputBudget({ taskRequested: 65_536, providerMax: 131_072, internalMax: 32_768 });
  assert.equal(decision.effectiveOutputTokens, 32_768);
  assert.equal(decision.capSource, 'internal');
});

test('unknown provider output uses the conservative fallback and records that source', () => {
  const decision = resolveOutputBudget({ taskRequested: 65_536, providerMax: null, internalMax: 32_768 });
  assert.equal(decision.effectiveOutputTokens, UNKNOWN_PROVIDER_OUTPUT_FALLBACK);
  assert.equal(decision.providerMaxOutputTokens, null);
  assert.equal(decision.capSource, 'fallback');
  assert.equal(resolveOutputBudget({ taskRequested: 8192, providerMax: 0 }).capSource, 'fallback');
  assert.equal(resolveOutputBudget({ taskRequested: 8192, providerMax: Number.NaN }).effectiveOutputTokens, 8192);
});

test('the internal ceiling parser falls back when the environment value is invalid', () => {
  assert.equal(parseBoundedInteger(undefined, 32_768, 256, 131_072), 32_768);
  assert.equal(parseBoundedInteger('nope', 32_768, 256, 131_072), 32_768);
  assert.equal(parseBoundedInteger('4096', 32_768, 256, 131_072), 4096);
  assert.equal(parseBoundedInteger('999999', 32_768, 256, 131_072), 131_072);
});
