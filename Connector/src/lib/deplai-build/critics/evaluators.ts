import type { BrowserSnapshot } from '../browser/runtime';
import type { JourneyResult } from '../browser/journey';
import { PRODUCT_CRITIC_PROMPT, VISUAL_CRITIC_PROMPT } from '../agent-os/prompts/critics';
import { wrapUntrusted } from '../agent-os/context/assembler';
import type { ProductSpec } from '../v1/product-spec';
import { specSlice } from '../v1/product-spec';
import { parseFindings, type Finding } from './findings';
import type { GatewayContext, NormalizedChatRequest, NormalizedChatResponse } from '../../ai-platform/types';

/**
 * Model-backed evaluators. They observe and report; they never edit source. A model the
 * gateway silently substituted is treated as unavailable, never as a verdict.
 */

export const DEFAULT_VISUAL_EVALUATOR_MODEL = 'gemini:gemini-3.5-flash-lite';
export const PRODUCT_CRITIC_MODEL = 'z-ai/glm-5.3-flash';

export function visualEvaluatorModel(env: Record<string, string | undefined> = process.env): string {
  const configured = env.DEPLAI_VISUAL_EVALUATOR_MODEL?.trim();
  return configured && /^[A-Za-z0-9:._/-]{3,120}$/.test(configured) ? configured : DEFAULT_VISUAL_EVALUATOR_MODEL;
}

export type EvaluatorImage = { label: string; mediaType: 'image/png'; base64: string };
export type EvaluatorCall = { model: string; system: string; user: string; images?: EvaluatorImage[]; maxTokens: number; signal?: AbortSignal; stage: string };
export type EvaluatorReply = { text: string; model: string; usage: { inputTokens: number; outputTokens: number } };
export type EvaluatorModel = (call: EvaluatorCall) => Promise<EvaluatorReply>;

export class EvaluatorUnavailable extends Error {
  readonly code = 'EVALUATOR_UNAVAILABLE';
}

export type EvaluationOutcome = {
  evaluator: 'visual' | 'product';
  model: string;
  status: 'completed' | 'unavailable' | 'invalid';
  findings: Finding[];
  rejected: number;
  reason: string | null;
  usage: { inputTokens: number; outputTokens: number };
  durationMs: number;
};

type ScopeExecuteChat = (context: GatewayContext, request: NormalizedChatRequest) => Promise<Pick<NormalizedChatResponse, 'output' | 'model' | 'fallback'> & { usage: { inputTokens: number; outputTokens: number } }>;

export function gatewayEvaluatorModel(executeChat: ScopeExecuteChat, scope: { userId: string; organizationId: string; projectId?: string }): EvaluatorModel {
  return async call => {
    const result = await executeChat({ ...scope, source: 'internal' }, {
      model: call.model,
      messages: [
        { role: 'system', content: call.system },
        { role: 'user', content: call.user, ...(call.images?.length ? { images: call.images.map(image => ({ mediaType: image.mediaType, base64: image.base64 })) } : {}) },
      ],
      accessMode: 'platform',
      routingPolicy: 'default',
      stream: false,
      temperature: 0.1,
      maxTokens: call.maxTokens,
      metadata: { product: 'deplai-build', stage: call.stage },
    });
    if (result.fallback.count > 0 || !sameModel(result.model, call.model)) throw new EvaluatorUnavailable(`The gateway answered with ${result.model} instead of ${call.model}.`);
    if (!result.output.trim()) throw new EvaluatorUnavailable(`${call.model} returned an empty evaluation.`);
    return { text: result.output, model: result.model, usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } };
  };
}

function sameModel(actual: string, requested: string): boolean {
  const tail = (value: string) => value.split(/[:/]/).pop() ?? value;
  return actual === requested || tail(actual) === tail(requested);
}

function snapshotSummary(snapshot: BrowserSnapshot): string {
  return [
    `PAGE ${snapshot.route} (${snapshot.viewport}) status=${snapshot.status ?? 'none'} title="${snapshot.title}"`,
    `Headings: ${snapshot.headings.slice(0, 10).join(' | ') || 'none'}`,
    `Layout: document ${snapshot.layout.documentWidth}px / viewport ${snapshot.layout.viewportWidth}px; issues: ${snapshot.layout.issues.slice(0, 8).map(item => `${item.kind} ${item.selector} ${item.detail}`).join('; ') || 'none'}`,
    `Controls: ${snapshot.interactive.slice(0, 30).map(item => `${item.role} "${item.name}"`).join(', ') || 'none'}`,
    `Visible text excerpt: ${snapshot.text.slice(0, 900)}`,
  ].join('\n');
}

async function evaluate(evaluator: EvaluationOutcome['evaluator'], model: EvaluatorModel, call: EvaluatorCall): Promise<EvaluationOutcome> {
  const started = Date.now();
  try {
    const reply = await model(call);
    try {
      const { findings, rejected } = parseFindings(evaluator, reply.text);
      return { evaluator, model: reply.model, status: 'completed', findings, rejected, reason: null, usage: reply.usage, durationMs: Date.now() - started };
    } catch (error) {
      return { evaluator, model: reply.model, status: 'invalid', findings: [], rejected: 0, reason: error instanceof Error ? error.message.slice(0, 300) : 'Invalid evaluator output', usage: reply.usage, durationMs: Date.now() - started };
    }
  } catch (error) {
    return { evaluator, model: call.model, status: 'unavailable', findings: [], rejected: 0, reason: error instanceof Error ? error.message.slice(0, 300) : 'Evaluator unavailable', usage: { inputTokens: 0, outputTokens: 0 }, durationMs: Date.now() - started };
  }
}

/** Visual evaluation of desktop and mobile screenshots for the key pages, grounded by layout measurements. */
export async function runVisualEvaluation(input: { spec: ProductSpec; snapshots: BrowserSnapshot[]; model: EvaluatorModel; modelId?: string; signal?: AbortSignal; maxImages?: number }): Promise<EvaluationOutcome> {
  const chosen = input.snapshots.filter(item => item.screenshot.length > 0).slice(0, input.maxImages ?? 6);
  const images = chosen.map(item => ({ label: `${item.route} ${item.viewport}`, mediaType: 'image/png' as const, base64: item.screenshot.toString('base64') }));
  const user = [
    `PRODUCT: ${input.spec.identity.name} — ${input.spec.summary}`,
    `Visual direction: ${input.spec.visualDirection.tone}; density ${input.spec.visualDirection.density}.`,
    `Screenshots attached in order: ${images.map(item => item.label).join(', ')}.`,
    '',
    wrapUntrusted('preview-snapshots', chosen.map(snapshotSummary).join('\n\n')),
  ].join('\n');
  return evaluate('visual', input.model, { model: input.modelId ?? visualEvaluatorModel(), system: VISUAL_CRITIC_PROMPT.text, user, images, maxTokens: 4_096, signal: input.signal, stage: 'v1-visual-evaluator' });
}

/** Product critic: does the running application do what the spec asked? Text-only, GLM. */
export async function runProductCritic(input: { spec: ProductSpec; snapshots: BrowserSnapshot[]; journeys: JourneyResult[]; model: EvaluatorModel; signal?: AbortSignal }): Promise<EvaluationOutcome> {
  const desktop = input.snapshots.filter(item => item.viewport === 'desktop');
  const journeys = input.journeys.map(item => `- ${item.journeyId} "${item.title}": ${item.status}${item.reason ? ` (${item.reason})` : ''}; steps: ${item.steps.map(step => `${step.action}${step.detail ? ` ${step.detail}` : ''}${step.ok ? '' : ' [failed]'}`).slice(0, 14).join(' > ')}`).join('\n');
  const user = [
    'PRODUCT SPECIFICATION (trusted)',
    JSON.stringify(specSlice(input.spec, 'application')),
    '',
    'JOURNEY RESULTS (observed by Deplai)',
    journeys || 'No journeys ran.',
    '',
    wrapUntrusted('preview-pages', desktop.map(snapshotSummary).join('\n\n')),
  ].join('\n');
  return evaluate('product', input.model, { model: PRODUCT_CRITIC_MODEL, system: PRODUCT_CRITIC_PROMPT.text, user, maxTokens: 4_096, signal: input.signal, stage: 'v1-product-critic' });
}
