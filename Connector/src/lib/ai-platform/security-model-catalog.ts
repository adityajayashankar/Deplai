import type { CanonicalModel } from './types';
import { AiPlatformError } from './errors';
import { positiveTokenCount, resolveOutputBudget, UNKNOWN_PROVIDER_OUTPUT_FALLBACK } from './output-budget';

const GLM_PROVIDER_MODEL_ID = 'z-ai/glm-5.3-flash';
const GLM_FALLBACK_CONTEXT = 131_072;
const GLM_LAST_KNOWN_INPUT_PER_MILLION_USD = 0.15;
const GLM_LAST_KNOWN_OUTPUT_PER_MILLION_USD = 0.5;

type CatalogRow = {
  id: string; name?: string; context_length?: number;
  pricing?: Record<string, unknown>;
  top_provider?: { max_completion_tokens?: number };
  supported_parameters?: string[];
  benchmarks?: { artificial_analysis?: { coding_index?: number } };
};

let cache: { expires: number; rows: CatalogRow[] } | undefined;
let pending: Promise<CatalogRow[]> | undefined;

async function loadCatalog(): Promise<{ rows: CatalogRow[]; stale: boolean }> {
  if (cache && cache.expires > Date.now()) return { rows: cache.rows, stale: false };
  try {
    pending ??= (async () => {
      const response = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(15_000), cache: 'no-store' });
      if (!response.ok) throw new AiPlatformError('PROVIDER_UNAVAILABLE', 'Cannot verify remediation model availability and pricing');
      const data = await response.json() as { data?: CatalogRow[] };
      if (!Array.isArray(data.data)) throw new AiPlatformError('PROVIDER_UNAVAILABLE', 'Invalid OpenRouter catalog');
      cache = { rows: data.data, expires: Date.now() + 5 * 60_000 };
      return data.data;
    })().finally(() => { pending = undefined; });
    return { rows: await pending, stale: false };
  } catch (error) {
    if (cache?.rows.length) return { rows: cache.rows, stale: true };
    throw error;
  }
}

async function catalog(): Promise<CatalogRow[]> {
  return (await loadCatalog()).rows;
}

export function resetSecurityModelCatalogCacheForTests(): void {
  cache = undefined;
  pending = undefined;
}

export function expireSecurityModelCatalogCacheForTests(): void {
  if (cache) cache.expires = 0;
}

/** Deployment uses GLM only, with current provider metadata and normal wallet metering. */
export async function deploymentGlmModel(template: CanonicalModel): Promise<CanonicalModel> {
  let row: CatalogRow | undefined;
  let stale = false;
  let unavailable = false;
  try {
    const loaded = await loadCatalog();
    stale = loaded.stale;
    row = loaded.rows.find((item) => item.id === GLM_PROVIDER_MODEL_ID);
  } catch {
    unavailable = true;
  }
  if (!unavailable && !row) {
    throw new AiPlatformError('MODEL_NOT_FOUND', 'GLM deployment model availability or pricing could not be verified');
  }
  const input = row?.pricing?.prompt == null ? NaN : Number(row.pricing.prompt);
  const output = row?.pricing?.completion == null ? NaN : Number(row.pricing.completion);
  const livePrice = [input, output].every((value) => Number.isFinite(value) && value >= 0);
  const context = positiveTokenCount(row?.context_length);
  if (row && (!livePrice || !context)) {
    throw new AiPlatformError('MODEL_NOT_FOUND', 'GLM deployment model availability or pricing could not be verified');
  }
  const providerMax = positiveTokenCount(row?.top_provider?.max_completion_tokens);
  const decision = resolveOutputBudget({
    taskRequested: providerMax ?? UNKNOWN_PROVIDER_OUTPUT_FALLBACK,
    providerMax,
    unknownProviderPolicy: 'fallback',
  });
  const updatedAt = new Date().toISOString();
  return {
    ...template, id: `openrouter:${GLM_PROVIDER_MODEL_ID}`, providerId: 'openrouter', providerModelId: GLM_PROVIDER_MODEL_ID,
    displayName: row?.name || GLM_PROVIDER_MODEL_ID, aliases: [GLM_PROVIDER_MODEL_ID], family: 'glm', status: 'active', lifecycle: 'ACTIVE',
    contextWindow: context ?? GLM_FALLBACK_CONTEXT, maxOutputTokens: decision.effectiveOutputTokens,
    capabilities: { ...template.capabilities, coding: true, agents: true },
    pricing: {
      inputPerMillionUsd: livePrice ? input * 1e6 : GLM_LAST_KNOWN_INPUT_PER_MILLION_USD,
      outputPerMillionUsd: livePrice ? output * 1e6 : GLM_LAST_KNOWN_OUTPUT_PER_MILLION_USD,
      currency: 'USD',
      source: livePrice ? 'provider_declared' : 'inferred',
    },
    metadata: {
      openrouter_slug: GLM_PROVIDER_MODEL_ID,
      output_cap_source: decision.capSource,
      provider_max_output_tokens: decision.providerMaxOutputTokens,
      internal_max_output_tokens: decision.internalMaxOutputTokens,
      catalog_stale: stale,
      catalog_unavailable: unavailable,
      pricing_source: livePrice ? 'provider_declared' : 'last_known_glm_list',
    },
    updatedAt,
  };
}

/**
 * Remediation uses only current OpenRouter ``:free`` coding variants. Native
 * structured output is deliberately not a prerequisite: the workflow applies
 * its strict JSON contracts locally because providers inconsistently reject
 * json_schema requests even when normal JSON generation succeeds.
 */
export function eligibleSecurityRow(row: CatalogRow): boolean {
  const pricing = row.pricing;
  if (!pricing || pricing.prompt == null || pricing.completion == null) return false;
  const input = Number(pricing.prompt), output = Number(pricing.completion);
  if (![input, output].every((n) => Number.isFinite(n) && n >= 0)) return false;
  if (input !== 0 || output !== 0 || !row.id.endsWith(':free')) return false;
  // Unknown surcharges or tiered prices cannot support a hard cost guarantee.
  if (Object.entries(pricing).some(([key, value]) =>
    !['prompt', 'completion', 'input_cache_read', 'input_cache_write'].includes(key)
      && value != null && value !== '0' && value !== 0)) return false;
  return (row.benchmarks?.artificial_analysis?.coding_index ?? 0) >= 30
    && (row.context_length ?? 0) >= 16_384
    && (row.top_provider?.max_completion_tokens ?? 0) >= 4096
    && !/safety|guard|moderation|embed|:batch/i.test(row.id);
}

export async function securityModels(template: CanonicalModel): Promise<CanonicalModel[]> {
  return (await catalog()).filter(eligibleSecurityRow).map((row) => ({
    ...template,
    id: `openrouter:${row.id}`, providerId: 'openrouter' as const, providerModelId: row.id,
    displayName: row.name || row.id, aliases: [], status: 'active' as const, lifecycle: 'ACTIVE' as const,
    // Pricing and availability came from the live OpenRouter catalog above,
    // rather than the arbitrary seed model used as a type template.
    updatedAt: new Date().toISOString(),
    contextWindow: row.context_length!, maxOutputTokens: row.top_provider!.max_completion_tokens!,
    capabilities: { ...template.capabilities, coding: true, structured_output: Boolean(row.supported_parameters?.includes('structured_outputs')),
      scores: { coding: { value: row.benchmarks!.artificial_analysis!.coding_index! / 100, source: 'benchmark_verified' as const } } },
    pricing: { inputPerMillionUsd: Number(row.pricing!.prompt) * 1e6,
      outputPerMillionUsd: Number(row.pricing!.completion) * 1e6, currency: 'USD' as const, source: 'provider_declared' as const },
    metadata: { securityCatalogVerifiedAt: new Date().toISOString(), codingIndex: row.benchmarks!.artificial_analysis!.coding_index },
  }));
}
