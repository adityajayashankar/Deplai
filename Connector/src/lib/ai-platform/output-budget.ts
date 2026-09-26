/**
 * Shared output-token policy for deployment GLM calls and the build agent.
 *
 * effective = min(task request, internal safety ceiling, provider max)
 *
 * 4096 (`OMITTED_REQUEST_OUTPUT_FALLBACK`) is used only when a caller omits
 * maxTokens: the agent runtime default, the gateway usage estimate, and
 * OpenAI-compatible adapters. It is not a model capability ceiling.
 *
 * 16384 (`UNKNOWN_PROVIDER_OUTPUT_FALLBACK`) is used only when provider
 * max-completion metadata is missing, invalid, or the catalog cannot be
 * loaded. Those decisions record capSource `fallback`.
 */

export const DEFAULT_INTERNAL_MAX_OUTPUT_TOKENS = 32_768;
export const UNKNOWN_PROVIDER_OUTPUT_FALLBACK = 16_384;
export const OMITTED_REQUEST_OUTPUT_FALLBACK = 4_096;
export const HARNESS_STAGE_OUTPUT_TOKENS = 8_192;

export type OutputCapSource = 'provider' | 'internal' | 'task' | 'fallback';

export type OutputBudgetDecision = {
  requestedOutputTokens: number;
  providerMaxOutputTokens: number | null;
  internalMaxOutputTokens: number;
  effectiveOutputTokens: number;
  capSource: OutputCapSource;
};

export function parseBoundedInteger(raw: string | undefined, fallback: number, minimum: number, maximum: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, value));
}

/** Deplai per-request safety ceiling. `DEPLAI_MODEL_MAX_OUTPUT_TOKENS` overrides the default. */
export function internalMaxOutputTokens(): number {
  return parseBoundedInteger(
    process.env.DEPLAI_MODEL_MAX_OUTPUT_TOKENS,
    DEFAULT_INTERNAL_MAX_OUTPUT_TOKENS,
    256,
    131_072,
  );
}

/** Interview and guidelines calls. A stage budget, not the GLM capability ceiling. */
export function harnessStageOutputTokens(): number {
  return Math.min(HARNESS_STAGE_OUTPUT_TOKENS, internalMaxOutputTokens());
}

export function positiveTokenCount(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < 1) return null;
  return Math.floor(number);
}

/**
 * `unknownProviderPolicy: 'fallback'` applies the conservative provider substitute.
 * `defer` leaves the provider ceiling to a later gateway clamp and does not invent one.
 */
export function resolveOutputBudget(input: {
  taskRequested?: number | null;
  providerMax?: number | null;
  internalMax?: number;
  unknownProviderPolicy?: 'fallback' | 'defer';
}): OutputBudgetDecision {
  const internalMax = input.internalMax ?? internalMaxOutputTokens();
  const requested = positiveTokenCount(input.taskRequested) ?? OMITTED_REQUEST_OUTPUT_FALLBACK;
  const providerMax = positiveTokenCount(input.providerMax);
  const policy = input.unknownProviderPolicy ?? 'fallback';
  const caps = [requested, internalMax];
  if (providerMax != null) caps.push(providerMax);
  else if (policy === 'fallback') caps.push(Math.min(UNKNOWN_PROVIDER_OUTPUT_FALLBACK, internalMax));
  const effectiveOutputTokens = Math.min(...caps);
  let capSource: OutputCapSource = 'task';
  if (providerMax == null && policy === 'fallback') capSource = 'fallback';
  else if (providerMax != null && effectiveOutputTokens === providerMax && providerMax <= requested && providerMax <= internalMax) capSource = 'provider';
  else if (effectiveOutputTokens === internalMax && internalMax < requested) capSource = 'internal';
  return {
    requestedOutputTokens: requested,
    providerMaxOutputTokens: providerMax,
    internalMaxOutputTokens: internalMax,
    effectiveOutputTokens,
    capSource,
  };
}

/** Gateway clamp: the dispatched max_tokens cannot exceed the model capability cap. */
export function capRequestedOutputTokens(requested: number | undefined, modelMaxOutput: number | undefined): number | undefined {
  if (!requested || !Number.isFinite(requested)) return requested;
  if (!modelMaxOutput || !Number.isFinite(modelMaxOutput) || modelMaxOutput < 1) return requested;
  return Math.min(Math.floor(requested), Math.floor(modelMaxOutput));
}
