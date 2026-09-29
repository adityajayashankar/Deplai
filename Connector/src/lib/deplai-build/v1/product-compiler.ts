import { PRODUCT_ANALYST_PROMPT } from '../agent-os/prompts/product-analyst';
import { detectDomain, type DomainPack } from './domain-packs';
import { mentionedTechnologies, slugify, validateProductSpec, type ProductSpec } from './product-spec';

export type ProductAnalyst = (input: { system: string; user: string }) => Promise<string>;

export type CompiledProductSpec = { spec: ProductSpec; compiler: 'model' | 'deterministic'; fallbackReason: string | null };

/**
 * Compiles AppSpec v3 from natural language. The model analyst proposes the product; the
 * schema and coherence validation decide. An invalid or unavailable analyst falls back to
 * the deterministic domain compiler and the reason is recorded.
 */
export async function compileProductSpec(input: { request: string; decisions?: Array<{ question: string; answer: string }>; analyst?: ProductAnalyst }): Promise<CompiledProductSpec> {
  const request = input.request.trim();
  if (!request) throw new Error('A product request is required.');
  const decisions = input.decisions ?? [];
  let fallbackReason: string | null = input.analyst ? null : 'Product analyst model not configured.';
  if (input.analyst) {
    try {
      const output = await input.analyst({ system: PRODUCT_ANALYST_PROMPT.text, user: analystInput(request, decisions) });
      const parsed = parseJsonObject(output);
      const spec = validateProductSpec(normalizeModelSpec(parsed, request));
      return { spec: withTechnologyAssumptions(spec, request), compiler: 'model', fallbackReason: null };
    } catch (error) {
      fallbackReason = error instanceof Error ? error.message.slice(0, 300) : 'Product analyst failed.';
    }
  }
  return { spec: withTechnologyAssumptions(deterministicProductSpec(request, decisions), request), compiler: 'deterministic', fallbackReason };
}

function analystInput(request: string, decisions: Array<{ question: string; answer: string }>): string {
  return JSON.stringify({ request, clarifications: decisions.slice(0, 12) });
}

export function parseJsonObject(output: string): unknown {
  const trimmed = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Analyst output did not contain a JSON object.');
  return JSON.parse(trimmed.slice(start, end + 1));
}

function normalizeModelSpec(value: unknown, request: string): unknown {
  const spec = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const name = typeof (spec.identity as { name?: unknown } | undefined)?.name === 'string' ? (spec.identity as { name: string }).name : 'Application';
  return {
    assumptions: [],
    modifications: [],
    seedData: [],
    search: [],
    filters: [],
    dashboard: [],
    ...spec,
    version: 3,
    stackProfile: 'nextjs-v1',
    identity: { name, slug: slugify(name) },
    source: { compiler: 'product-analyst-model', request: request.slice(0, 4000) },
  };
}

function withTechnologyAssumptions(spec: ProductSpec, request: string): ProductSpec {
  const named = mentionedTechnologies(request);
  if (!named.length) return spec;
  return { ...spec, assumptions: [...spec.assumptions, `The request mentions ${named.join(', ')}; Deplai builds on its fixed stack and records this as a preference.`].slice(0, 20) };
}

/** Deterministic fallback: a coherent product from the closest domain pack, adapted to the request's features. */
export function deterministicProductSpec(request: string, decisions: Array<{ question: string; answer: string }> = []): ProductSpec {
  const corpus = `${request} ${decisions.map(item => item.answer).join(' ')}`;
  const pack = detectDomain(corpus);
  const lower = corpus.toLowerCase();
  const wantsAdmin = /\badmin\w*\b|\bmanag(e|ing|ement)\b|\bback-?office\b/.test(lower);
  const wantsAuth = /\b(log ?in|sign ?in|account|authenticat\w*|roles?|members?|admin\w*)\b/.test(lower);
  const name = productName(request, pack);
  const base = pack ?? genericPack(request);
  const pages = base.pages.filter(page => page.access !== 'admin' || wantsAdmin);
  const journeys = base.journeys.filter(journey => journey.role !== 'ADMIN' || wantsAdmin);
  const authRequired = wantsAuth || pages.some(page => page.access !== 'public');
  const roles = authRequired ? [{ name: 'USER', description: 'Signed-in user of the product.' }, ...(wantsAdmin ? [{ name: 'ADMIN', description: 'Manages the product content.' }] : [])] : [];
  return validateProductSpec({
    version: 3,
    stackProfile: 'nextjs-v1',
    identity: { name, slug: slugify(name) },
    category: base.id,
    summary: request.slice(0, 600),
    goals: journeys.map(journey => journey.goal).slice(0, 10),
    audience: [pack?.id === 'ecommerce' ? 'Online shoppers' : 'People named in the request'],
    entities: base.entities,
    roles,
    auth: { required: authRequired, reason: authRequired ? 'The request includes signed-in or administrative work.' : '', protectedAreas: pages.filter(page => page.access !== 'public').map(page => page.route) },
    pages,
    navigation: pages.filter(page => !page.route.includes('[')).map(page => page.name).slice(0, 12),
    workflows: journeys.map(journey => ({ id: journey.id, label: journey.title })),
    search: /\bsearch\b/.test(lower) ? base.search : [],
    filters: /\bfilter\w*|categor\w*\b/.test(lower) ? base.filters : base.filters.slice(0, 1),
    dashboard: /\bdashboard\b/.test(lower) ? base.dashboard : [],
    admin: { required: wantsAdmin, capabilities: wantsAdmin ? pages.filter(page => page.access === 'admin').map(page => page.purpose) : [] },
    responsive: ['Desktop (1440px) and mobile (390px) layouts work without horizontal overflow.', 'Navigation remains usable on mobile.'],
    visualDirection: { tone: /\bmodern\b/.test(lower) ? `Modern. ${base.tone}` : base.tone, palette: '', density: 'balanced', notes: [] },
    journeys,
    seedData: base.seedData,
    assumptions: pack ? [] : ['No known product domain matched; a generic records application was planned.'],
    modifications: [],
    source: { compiler: 'deterministic-product-v3', request: request.slice(0, 4000) },
  });
}

function productName(request: string, pack: DomainPack | null): string {
  const quoted = /["“]([^"”]{2,60})["”]/.exec(request);
  if (quoted) return quoted[1].trim();
  const called = /\b(?:called|named)\s+([A-Z][\w&' -]{1,40})/.exec(request);
  if (called) return called[1].trim();
  return pack?.label ?? 'Records';
}

function genericPack(request: string): DomainPack {
  const noun = /\b(?:manage|track|list|organi[sz]e)\s+([a-z]{3,20})/i.exec(request)?.[1]?.replace(/s$/i, '') ?? 'record';
  const entity = noun.charAt(0).toUpperCase() + noun.slice(1).toLowerCase();
  return {
    id: 'records', label: 'Records', detect: /$^/,
    entities: [{ name: entity, description: `${entity} tracked by the application.`, fields: [{ name: 'title', type: 'string', required: true }, { name: 'notes', type: 'text', required: false }], relations: [] }],
    pages: [{ name: `${entity}s`, route: '/', purpose: `Create and review ${noun}s.`, access: 'public' }],
    journeys: [{ id: `create-${slugify(noun)}`, title: `Create a ${noun}`, role: 'visitor', priority: 'core', goal: `A user records a ${noun}.`, steps: [`Open the ${noun} list`, `Create a ${noun}`], outcome: `The new ${noun} is listed after reload.` }],
    filters: [], search: [], dashboard: [], seedData: [`6 ${noun}s`], tone: 'Clean, practical interface.',
  };
}
