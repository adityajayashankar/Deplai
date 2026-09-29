import { assertGlmModel, isGlm53Model } from './agent-contract';
import { internalMaxOutputTokens, OMITTED_REQUEST_OUTPUT_FALLBACK } from '../ai-platform/output-budget';
import type { ChatTool, GatewayContext, NormalizedChatRequest, NormalizedChatResponse } from '../ai-platform/types';

export type AgentModelMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCallId?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }> };
export type AgentToolCall = { id: string; name: string; arguments: Record<string, unknown> };
export type AgentFinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'unknown';
export type AgentModelTurn = {
  text: string;
  toolCalls: AgentToolCall[];
  finishReason?: string | null;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
};
export type AgentModel = {
  complete(input: { model: string; messages: AgentModelMessage[]; signal: AbortSignal; timeoutMs: number; maxTokens?: number; tools?: ChatTool[]; onDelta?: (text: string) => void; onAttempt?: (attempt: number, limit: number) => void; maxAttempts?: number }): Promise<AgentModelTurn>;
};

export function normalizeFinishReason(value: string | null | undefined): AgentFinishReason {
  const raw = (value || '').trim().toLowerCase();
  if (raw === 'stop' || raw === 'end_turn' || raw === 'stop_sequence') return 'stop';
  if (raw === 'tool_calls' || raw === 'tool_use' || raw === 'function_call') return 'tool_calls';
  if (raw === 'length' || raw === 'max_tokens') return 'length';
  if (raw.includes('content_filter') || raw === 'safety') return 'content_filter';
  if (raw === 'error' || raw === 'fail' || raw === 'failed' || raw.includes('provider')) return 'error';
  return 'unknown';
}

/** Caps an explicit request at the internal safety ceiling. Omitted requests use 4096, then the same ceiling. */
export function outputTokenLimit(value: number | undefined, fallback = OMITTED_REQUEST_OUTPUT_FALLBACK): number {
  const ceiling = internalMaxOutputTokens();
  if (value == null || !Number.isInteger(value) || value < 256) return Math.min(fallback, ceiling);
  return Math.min(value, ceiling);
}

const RETRYABLE = new Set(['TIMEOUT', 'RATE_LIMIT', 'PROVIDER_UNAVAILABLE']);

export function createGatewayAgentModel(executeChat: (context: GatewayContext, request: NormalizedChatRequest) => Promise<Pick<NormalizedChatResponse, 'model' | 'output' | 'toolCalls' | 'finishReason' | 'usage'> & { fallback: { count: number }; code?: string }>, context: GatewayContext): AgentModel {
  return {
    async complete(input) {
      assertGlmModel(input.model);
      let attempt = 0;
      let lastCode = 'MODEL_ERROR';
      const limit = input.maxAttempts === 1 ? 1 : 2;
      const spent = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
      while (attempt < limit) {
        attempt += 1;
        input.onAttempt?.(attempt, limit);
        if (input.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
        try {
          const response = await withTimeout(input.timeoutMs, input.signal, () => executeChat(context, {
            model: input.model,
            messages: input.messages.map(message => ({ role: message.role, content: message.content, toolCallId: message.toolCallId, ...(message.toolCalls?.length ? { toolCalls: message.toolCalls } : {}) })),
            accessMode: 'platform',
            routingPolicy: 'default',
            stream: false,
            temperature: 0,
            maxTokens: outputTokenLimit(input.maxTokens),
            tools: input.tools,
            metadata: { product: 'deplai-build', stage: 'agent_runtime' },
          }));
          if (response.fallback.count || !isGlm53Model(response.model)) throw Object.assign(new Error('GLM-5.3 fallback is not allowed'), { code: 'MODEL_SUBSTITUTED' });
          const usage = { inputTokens: spent.inputTokens + response.usage.inputTokens, outputTokens: spent.outputTokens + response.usage.outputTokens, cachedTokens: spent.cachedTokens + (response.usage.cachedTokens ?? 0) };
          if (normalizeFinishReason(response.finishReason) === 'error' && attempt < limit) {
            Object.assign(spent, usage);
            lastCode = 'PROVIDER_UNAVAILABLE';
            continue;
          }
          const text = response.output ?? '';
          for (const chunk of chunks(text, 80)) input.onDelta?.(chunk);
          return {
            text,
            toolCalls: response.toolCalls.map((call, index) => ({ id: call.id || `tool-${index + 1}`, name: call.name, arguments: parseArgs(call.arguments) })),
            finishReason: response.finishReason,
            usage,
          };
        } catch (error) {
          const code = (error as { code?: string }).code || 'MODEL_ERROR';
          if (code === 'CANCELLED' || input.signal.aborted) throw error;
          lastCode = code;
          if (!RETRYABLE.has(code) || attempt >= limit) throw error;
        }
      }
      throw Object.assign(new Error('GLM-5.3 request failed'), { code: lastCode });
    },
  };
}

function parseArgs(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function chunks(text: string, size: number): string[] {
  if (!text) return [];
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += size) parts.push(text.slice(index, index + size));
  return parts;
}

function withTimeout<T>(timeoutMs: number, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('Model timed out'), { code: 'TIMEOUT' })), timeoutMs);
    const onAbort = () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work().then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    });
  });
}
