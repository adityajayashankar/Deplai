import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deploymentGlmModel, expireSecurityModelCatalogCacheForTests, resetSecurityModelCatalogCacheForTests } from './security-model-catalog';
import { capRequestedOutputTokens } from './output-budget';
import { SEED_MODELS } from './catalog/seed';
import { getProviderDefinition } from './providers/definitions';
import { OpenAICompatibleAdapter } from './providers/openai-compatible';

const glmRow = {
  id: 'z-ai/glm-5.3-flash',
  name: 'GLM 5.3 Flash',
  context_length: 1_310_720,
  top_provider: { max_completion_tokens: 131_072 },
  pricing: { prompt: '0.00000015', completion: '0.00000050' },
};

test('deployment GLM requests can exceed 4000 tokens when the provider allows it', async () => {
  const original = globalThis.fetch;
  resetSecurityModelCatalogCacheForTests();
  globalThis.fetch = async () => Response.json({ data: [glmRow] });
  try {
    const model = await deploymentGlmModel(SEED_MODELS[0]);
    assert.equal(model.providerModelId, 'z-ai/glm-5.3-flash');
    assert.equal(model.maxOutputTokens, 32_768);
    assert.equal(model.metadata.output_cap_source, 'internal');
    assert.equal(model.metadata.provider_max_output_tokens, 131_072);
    assert.equal(model.pricing.inputPerMillionUsd, 0.15);
    assert.equal(model.pricing.outputPerMillionUsd, 0.5);
    assert.equal(model.metadata.security_paid_remediation, undefined);
    const requested = capRequestedOutputTokens(16_384, model.maxOutputTokens);
    assert.equal(requested, 16_384);
    assert.ok((requested ?? 0) > 4000);

    const providerLimited = { ...glmRow, top_provider: { max_completion_tokens: 8192 } };
    resetSecurityModelCatalogCacheForTests();
    globalThis.fetch = async () => Response.json({ data: [providerLimited] });
    const smaller = await deploymentGlmModel(SEED_MODELS[0]);
    assert.equal(smaller.maxOutputTokens, 8192);
    assert.equal(capRequestedOutputTokens(16_384, smaller.maxOutputTokens), 8192);
    assert.equal(smaller.metadata.output_cap_source, 'provider');

    resetSecurityModelCatalogCacheForTests();
    globalThis.fetch = async () => Response.json({ data: [glmRow] });
    const wide = await deploymentGlmModel(SEED_MODELS[0]);
    assert.equal(capRequestedOutputTokens(65_536, wide.maxOutputTokens), 32_768);

    const definition = getProviderDefinition('openrouter');
    assert.ok(definition);
    const adapter = new OpenAICompatibleAdapter(definition);
    let sent = 0;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent = body.max_tokens;
      assert.equal(body.model, 'z-ai/glm-5.3-flash');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
    };
    await adapter.chat({
      secret: 'test-secret',
      model: 'z-ai/glm-5.3-flash',
      maxTokens: requested,
      messages: [{ role: 'user', content: 'Reply OK.' }],
    });
    assert.equal(sent, 16_384);
  } finally {
    globalThis.fetch = original;
    resetSecurityModelCatalogCacheForTests();
  }
});

test('missing or unavailable GLM completion metadata uses the conservative fallback', async () => {
  const original = globalThis.fetch;
  resetSecurityModelCatalogCacheForTests();
  globalThis.fetch = async () => Response.json({ data: [{ ...glmRow, top_provider: {} }] });
  try {
    const missing = await deploymentGlmModel(SEED_MODELS[0]);
    assert.equal(missing.maxOutputTokens, 16_384);
    assert.equal(missing.metadata.output_cap_source, 'fallback');
    assert.equal(missing.metadata.provider_max_output_tokens, null);
    assert.equal(missing.pricing.source, 'provider_declared');

    expireSecurityModelCatalogCacheForTests();
    globalThis.fetch = async () => { throw new Error('network down'); };
    const stale = await deploymentGlmModel(SEED_MODELS[0]);
    assert.equal(stale.metadata.catalog_stale, true);
    assert.equal(stale.maxOutputTokens, 16_384);

    resetSecurityModelCatalogCacheForTests();
    globalThis.fetch = async () => { throw new Error('network down'); };
    const unavailable = await deploymentGlmModel(SEED_MODELS[0]);
    assert.equal(unavailable.metadata.catalog_unavailable, true);
    assert.equal(unavailable.metadata.output_cap_source, 'fallback');
    assert.equal(unavailable.maxOutputTokens, 16_384);
    assert.equal(unavailable.pricing.source, 'inferred');
    assert.equal(unavailable.contextWindow, 131_072);
  } finally {
    globalThis.fetch = original;
    resetSecurityModelCatalogCacheForTests();
  }
});
