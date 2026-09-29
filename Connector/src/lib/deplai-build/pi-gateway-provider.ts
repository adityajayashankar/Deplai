import type { Api, AssistantMessage, AssistantMessageEventStream, Message, Model, Provider, SimpleStreamOptions, TranscriptContext, Usage } from '@earendil-works/pi-ai';
import { normalizeFinishReason, type AgentModel, type AgentModelMessage, type AgentModelTurn } from './agent-model';
import type { ChatTool } from '../ai-platform/types';

export const DEPLAI_PI_PROVIDER = 'deplai-gateway';
export const DEPLAI_PI_API = 'deplai-gateway';

type PiAi = typeof import('@earendil-works/pi-ai');

export type GatewayTurnObserver = {
  /** Called before each model request. Throwing refuses the request, which ends the Pi run. */
  beforeRequest: () => void;
  onTurn: (turn: AgentModelTurn) => void;
  timeoutMs: () => number;
  maxTokens: number;
};

/** Pi model descriptor for a GLM model served by the Deplai gateway. Costs are metered by the gateway, not by Pi. */
export function gatewayPiModel(modelId: string, maxTokens: number): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: DEPLAI_PI_API,
    provider: DEPLAI_PI_PROVIDER,
    baseUrl: '',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens,
  };
}

/**
 * Native Pi provider whose only transport is Deplai's AgentModel. The gateway resolves
 * credentials server-side, enforces the GLM route, and records usage, so no key reaches Pi
 * or the generated workspace. One gateway attempt per request: Pi owns transport retries.
 */
export function createGatewayPiProvider(ai: PiAi, model: AgentModel, observer: GatewayTurnObserver, models: readonly Model<Api>[] = []): Provider {
  const streams = {
    stream: (target: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => streamTurn(ai, model, observer, target, context, options),
    streamSimple: (target: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => streamTurn(ai, model, observer, target, context, options),
  };
  return ai.createProvider({
    id: DEPLAI_PI_PROVIDER,
    name: 'Deplai gateway',
    auth: { apiKey: { name: 'Deplai gateway', resolve: async () => ({ auth: {}, source: 'deplai-gateway' }) } },
    models,
    api: streams,
  });
}

function streamTurn(ai: PiAi, model: AgentModel, observer: GatewayTurnObserver, target: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = ai.createAssistantMessageEventStream();
  const output: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: target.api,
    provider: target.provider,
    model: target.id,
    usage: usage(0, 0, 0),
    stopReason: 'stop',
    timestamp: Date.now(),
  };
  const signal = options?.signal ?? new AbortController().signal;
  void (async () => {
    try {
      observer.beforeRequest();
      const tools: ChatTool[] = ai.getCurrentTools(context.messages).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters as unknown as Record<string, unknown> }));
      const messages = gatewayMessages(ai.getCurrentSystemPrompt(context.messages), context.messages);
      stream.push({ type: 'start', partial: output });
      const turn = await model.complete({
        model: target.id,
        messages,
        signal,
        timeoutMs: Math.max(1_000, observer.timeoutMs()),
        maxTokens: Math.min(options?.maxTokens ?? observer.maxTokens, observer.maxTokens),
        tools,
        maxAttempts: 1,
      });
      observer.onTurn(turn);
      output.usage = usage(turn.usage.inputTokens, turn.usage.outputTokens, turn.usage.cachedTokens ?? 0);
      if (turn.text) {
        output.content.push({ type: 'text', text: '' });
        const index = output.content.length - 1;
        stream.push({ type: 'text_start', contentIndex: index, partial: output });
        (output.content[index] as { text: string }).text = turn.text;
        stream.push({ type: 'text_delta', contentIndex: index, delta: turn.text, partial: output });
        stream.push({ type: 'text_end', contentIndex: index, content: turn.text, partial: output });
      }
      for (const call of turn.toolCalls) {
        const toolCall = { type: 'toolCall' as const, id: call.id, name: call.name, arguments: call.arguments as never };
        output.content.push(toolCall);
        const index = output.content.length - 1;
        stream.push({ type: 'toolcall_start', contentIndex: index, partial: output });
        stream.push({ type: 'toolcall_end', contentIndex: index, toolCall, partial: output });
      }
      const reason = normalizeFinishReason(turn.finishReason);
      output.rawStopReason = turn.finishReason ?? undefined;
      if (reason === 'error' || reason === 'content_filter') {
        output.stopReason = 'error';
        output.errorMessage = reason === 'content_filter' ? 'Model output was stopped by a content filter' : 'Provider returned error before finishing the turn';
        stream.push({ type: 'error', reason: 'error', error: output });
      } else {
        output.stopReason = turn.toolCalls.length ? 'toolUse' : reason === 'length' ? 'length' : 'stop';
        stream.push({ type: 'done', reason: output.stopReason, message: output });
      }
    } catch (error) {
      output.stopReason = signal.aborted ? 'aborted' : 'error';
      const code = (error as { code?: string }).code;
      const label = code === 'PROVIDER_UNAVAILABLE' ? 'PROVIDER_UNAVAILABLE (service unavailable)' : code;
      output.errorMessage = `${label ? `${label}: ` : ''}${error instanceof Error ? error.message : 'Model request failed'}`.slice(0, 500);
      stream.push({ type: 'error', reason: output.stopReason, error: output });
    } finally {
      stream.end();
    }
  })();
  return stream;
}

/** Pi transcript to gateway chat messages. Thinking blocks are dropped: they never leave the provider turn. */
export function gatewayMessages(systemPrompt: string, messages: readonly Message[]): AgentModelMessage[] {
  const out: AgentModelMessage[] = [];
  if (systemPrompt.trim()) out.push({ role: 'system', content: systemPrompt });
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      out.push({ role: 'user', content: typeof message.content === 'string' ? message.content : textOf(message.content) });
      continue;
    }
    if (message.role === 'assistant') {
      const text = textOf(message.content);
      const toolCalls = message.content
        .filter((part): part is Extract<typeof part, { type: 'toolCall' }> => part.type === 'toolCall')
        .map(call => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) }));
      if (!text && !toolCalls.length) continue;
      out.push({ role: 'assistant', content: text, ...(toolCalls.length ? { toolCalls } : {}) });
      continue;
    }
    out.push({ role: 'tool', content: textOf(message.content), toolCallId: message.toolCallId });
  }
  return out;
}

function textOf(parts: ReadonlyArray<{ type: string; text?: string }>): string {
  return parts.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
}

function usage(input: number, output: number, cacheRead: number): Usage {
  return { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}
