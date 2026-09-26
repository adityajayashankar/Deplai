import { randomUUID } from 'node:crypto';
import { compileAppSpec, type AppSpec } from './app-spec';
import { resolveFacts, type AssumptionSource, type BackendScope, type BuildAssumption, type BuildDepth, type ContentPolicy } from './assumption-policy';
import { classifyRequest } from './product-analyst';
import type { ProductDecision } from './product-interview';

export type BuildComplexity = 'surgical' | 'small' | 'medium' | 'large' | 'application' | 'complex-application';
export type ProductCategory = 'hosting' | 'marketing' | 'booking' | 'crm' | 'reports' | 'api' | 'events' | 'realtime' | 'general';

export type BuildSpec = {
  id: string;
  version: number;
  interviewId: string;
  originalRequest: string;
  product: {
    name: string;
    category: ProductCategory;
    description: string;
    primaryGoal: string;
    audience: string[];
  };
  brand: { name: string; source: AssumptionSource | 'unresolved' };
  assumptions: BuildAssumption[];
  contentPolicy: ContentPolicy;
  backendScope: BackendScope;
  allowsPlatformBrand: boolean;
  claims: Array<{ key: string; value: string; source: AssumptionSource }>;
  buildDepth: BuildDepth;
  blockReason: string | null;
  userDecisions: Record<string, string>;
  requirements: {
    functional: string[];
    content: string[];
    UX: string[];
    visual: string[];
    technical: string[];
  };
  pages: Array<{ name: string; purpose: string; requirements: string[] }>;
  capabilities: string[];
  forbiddenAssumptions: string[];
  acceptanceCriteria: string[];
  complexity: BuildComplexity;
  technicalContext: {
    framework: string;
    repository: string | null;
    existingDependencies: string[];
    architectureNotes: string[];
  };
  appSpec?: {
    profile: 'application';
    productType: string;
    audience: string[];
    frontend: string | null;
    backend: string | null;
    database: string | null;
    roles: string[];
    acceptance: string[];
  };
};

const history = new Map<string, Array<{ signature: string; spec: BuildSpec }>>();

export function categoryFromRequest(request: string): ProductCategory {
  const kind = classifyRequest(request);
  if (kind === 'crud') return /\bcrm\b|client list|customer records|team records/.test(request.toLowerCase()) ? 'crm' : 'general';
  if (kind === 'marketing') return 'marketing';
  return kind;
}

export function classifyComplexity(request: string, category: ProductCategory): BuildComplexity {
  const text = request.toLowerCase();
  const words = text.split(/\s+/).filter(Boolean);
  if (/^(add|change|fix|rename|tweak|update)\b/.test(text) && words.length <= 18 && !/\b(website|application|platform)\b/.test(text)) return 'surgical';
  if (/\b(platform|multi-tenant|admin console)\b/.test(text) && (text.split(',').length >= 4 || (text.match(/\band\b/g) || []).length >= 2)) return 'complex-application';
  if (category === 'hosting' || (/\b(build|create|make)\b/.test(text) && /\b(website|web site|application|platform|product)\b/.test(text))) return 'application';
  if (words.length < 8) return 'small';
  if (words.length < 28) return 'medium';
  return 'large';
}

export function depthFor(complexity: BuildComplexity): BuildDepth {
  if (complexity === 'large' || complexity === 'application' || complexity === 'complex-application') return 'deep';
  if (complexity === 'medium') return 'standard';
  return 'fast';
}

export function compileBuildSpec(input: { userId: string; interviewId: string; request: string; decisions: ProductDecision[]; guidelines?: Record<string, unknown> }): BuildSpec {
  const request = input.request.trim();
  const category = categoryFromRequest(request);
  const signature = JSON.stringify([request, input.decisions.map(decision => [decision.question, decision.choiceId, decision.answer])]);
  const key = `${input.userId}:${input.interviewId}`;
  const prior = history.get(key) ?? [];
  const current = prior[prior.length - 1];
  if (current && current.signature === signature) return current.spec;

  const app = compileAppSpec({ request, decisions: input.decisions.map(decision => ({ question: decision.question, answer: decision.answer })) });
  const explicitStack = app.stack.frontend.locked || app.stack.backend.locked || app.stack.database.locked;
  if (app.profile === 'application' && (explicitStack || app.blocked)) {
    const spec = applicationSpec(input, request, app, current);
    prior.push({ signature, spec });
    history.set(key, prior);
    return spec;
  }
  const forbidden = forbiddenFor(category);
  const guidelineNotes = rejectedGuidelines(category, input.guidelines);
  const facts = resolveFacts(request, input.decisions);
  const complexity = classifyComplexity(request, category);
  const decisions: Record<string, string> = {};
  for (const decision of input.decisions) decisions[decision.question] = decision.answer;
  const name = category === 'hosting' ? facts.brand.name : category === 'crm' ? 'Team CRM' : productName(category, request);
  const spec: BuildSpec = {
    id: current?.spec.id ?? randomUUID(),
    version: current ? current.spec.version + 1 : 1,
    interviewId: input.interviewId,
    originalRequest: request,
    product: {
      name,
      category,
      description: descriptionFor(category, request, facts),
      primaryGoal: category === 'hosting' ? facts.primaryCta : goalFor(category),
      audience: category === 'hosting' ? facts.audience : ['Visitor'],
    },
    brand: category === 'hosting' ? facts.brand : { name, source: category === 'crm' ? 'safe-inference' : 'safe-inference' },
    assumptions: category === 'hosting' ? facts.assumptions : facts.assumptions,
    contentPolicy: category === 'hosting' ? facts.contentPolicy : 'unresolved',
    backendScope: facts.backendScope,
    allowsPlatformBrand: facts.allowsPlatformBrand,
    claims: category === 'hosting' ? facts.claims : [],
    buildDepth: depthFor(complexity),
    blockReason: category === 'hosting' ? facts.blockReason : null,
    userDecisions: decisions,
    requirements: requirementsFor(category, request, facts),
    pages: pagesFor(category, facts),
    capabilities: capabilitiesFor(category, facts.backendScope),
    forbiddenAssumptions: [...forbidden, ...guidelineNotes, ...prohibitedClaims(category)],
    acceptanceCriteria: acceptanceFor(category, facts),
    complexity,
    technicalContext: {
      framework: facts.backendScope === 'ui-only' || category === 'hosting' || category === 'marketing' ? 'static web page' : 'web application',
      repository: null,
      existingDependencies: [],
      architectureNotes: ['No repository is attached. This is a new codebase for the original request.', 'Do not copy an unrelated product into this build.', 'Do not use the Deplai platform name as the customer brand unless the request asks for it.'],
    },
  };
  prior.push({ signature, spec });
  history.set(key, prior);
  return spec;
}

export function specHistory(userId: string, interviewId: string): BuildSpec[] {
  return (history.get(`${userId}:${interviewId}`) ?? []).map(item => item.spec);
}

export function contradictsCategory(category: ProductCategory, text: string) {
  const value = text.toLowerCase();
  if (category !== 'crm' && /\bcrm\b|add client|client tracker|client management|sales pipeline/.test(value)) return true;
  if (category === 'crm' && /\bhosting plans\b|\bvps pricing\b/.test(value)) return true;
  return false;
}

function applicationSpec(input: { interviewId: string }, request: string, app: AppSpec, current: { spec: BuildSpec } | undefined): BuildSpec {
  const category = 'general';
  const complexity = classifyComplexity(request, category);
  const stack = [app.stack.frontend.value, app.stack.backend.value, app.stack.database.value].filter(Boolean).join(' + ');
  return {
    id: current?.spec.id ?? randomUUID(),
    version: current ? current.spec.version + 1 : 1,
    interviewId: input.interviewId,
    originalRequest: request,
    product: {
      name: app.identity.name,
      category,
      description: app.product.summary,
      primaryGoal: app.goals[0] || app.product.summary,
      audience: app.audience,
    },
    brand: { name: app.identity.name, source: 'safe-inference' },
    assumptions: [],
    contentPolicy: 'user',
    backendScope: app.backend.required ? 'unspecified' : 'ui-only',
    allowsPlatformBrand: false,
    claims: [],
    buildDepth: depthFor(complexity),
    blockReason: app.blocked ? `${app.blocked.code}: ${app.blocked.message}` : null,
    userDecisions: app.userDecisions,
    requirements: {
      functional: app.workflows.map(item => item.label),
      content: [app.product.summary],
      UX: app.pages.map(page => page.purpose),
      visual: app.visualRequirements,
      technical: app.forbiddenAssumptions,
    },
    pages: app.pages.map(page => ({ name: page.name, purpose: page.purpose, requirements: [page.route] })),
    capabilities: app.workflows.map(item => item.id),
    forbiddenAssumptions: app.forbiddenAssumptions,
    acceptanceCriteria: app.acceptanceCriteria.map(item => item.statement),
    complexity,
    technicalContext: {
      framework: stack || 'web application',
      repository: null,
      existingDependencies: [],
      architectureNotes: [
        `Frontend ${app.stack.frontend.value ?? 'unspecified'} is ${app.stack.frontend.source}${app.stack.frontend.locked ? ' and locked' : ''}.`,
        `Backend ${app.stack.backend.value ?? 'unspecified'} is ${app.stack.backend.source}${app.stack.backend.locked ? ' and locked' : ''}.`,
        `Database ${app.stack.database.value ?? 'unspecified'} is ${app.stack.database.source}${app.stack.database.locked ? ' and locked' : ''}.`,
        'Do not replace a locked technology with a different framework.',
      ],
    },
    appSpec: {
      profile: 'application',
      productType: app.productType,
      audience: app.audience,
      frontend: app.stack.frontend.value,
      backend: app.stack.backend.value,
      database: app.stack.database.value,
      roles: app.roles.map(role => role.name),
      acceptance: app.acceptanceCriteria.map(item => item.id),
    },
  };
}

function productName(category: ProductCategory, request: string) {
  if (category === 'hosting') return 'Hosting services';
  if (category === 'crm') return 'Team CRM';
  if (category === 'booking') return 'Bookings';
  if (category === 'marketing' && /yoga|studio|class/.test(request.toLowerCase())) return 'Studio';
  return subjectOf(request).slice(0, 80);
}

function rejectedGuidelines(category: ProductCategory, guidelines?: Record<string, unknown>) {
  if (!guidelines) return [];
  const notes: string[] = [];
  const name = typeof guidelines.project_name === 'string' ? guidelines.project_name : '';
  const appType = typeof guidelines.app_type === 'string' ? guidelines.app_type : '';
  if (contradictsCategory(category, `${name} ${appType}`)) notes.push(`Rejected guideline identity "${name || appType}" because it contradicts ${category}.`);
  const instructions = Array.isArray(guidelines.instructions_to_main_agent) ? guidelines.instructions_to_main_agent.join(' ') : '';
  if (instructions && contradictsCategory(category, instructions)) notes.push('Rejected guideline instructions that would change the product.');
  return notes;
}

/** Keep design guidelines on the accepted product brand so the builder cannot reintroduce Deplai or a drifted name. */
export function alignGuidelines(spec: BuildSpec, guidelines: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...guidelines, project_name: spec.product.name };
  if (!spec.allowsPlatformBrand) {
    const rewrite = (value: string) => value
      .replace(/\bdeplai\b/gi, spec.product.name)
      .replace(/use the [^.]{0,40}brand/gi, `Use the accepted brand ${spec.product.name}`);
    if (Array.isArray(next.instructions_to_main_agent)) {
      next.instructions_to_main_agent = next.instructions_to_main_agent.map(item => typeof item === 'string' ? rewrite(item) : item);
    }
    if (typeof next.domain === 'string') next.domain = rewrite(next.domain);
  }
  return next;
}

function subjectOf(request: string) {
  return request.replace(/^(please\s+)?(build|create|make)\s+(me\s+)?(a|an)\s+/i, '').replace(/[.]+$/, '').trim() || 'Requested product';
}

function descriptionFor(category: ProductCategory, request: string, facts: ReturnType<typeof resolveFacts>) {
  if (category === 'hosting') return `A hosting website for ${facts.offering || 'the accepted offer'}. Facts come from the user, an attached project, or an approved placeholder.`;
  if (category === 'crm') return 'A team workspace for client records inside one organization.';
  if (category === 'booking') return 'A page where a customer books an open time.';
  if (category === 'marketing' && /yoga|studio/.test(request.toLowerCase())) return 'A public studio page with the schedule and a request.';
  return subjectOf(request);
}

function goalFor(category: ProductCategory) {
  if (category === 'hosting') return 'Help a visitor compare hosting and start signup.';
  if (category === 'crm') return 'Let a teammate add and find a client record.';
  if (category === 'booking') return 'Let a customer hold one open time.';
  return 'Let a visitor understand the offering and take the next step.';
}

function requirementsFor(category: ProductCategory, request: string, facts: ReturnType<typeof resolveFacts>): BuildSpec['requirements'] {
  if (category === 'hosting') return {
    functional: ['Present the hosting service', facts.contentPolicy === 'placeholder' ? 'Show placeholder plans' : 'Show authorized plans', 'Keep the next step in this preview'],
    content: ['Use hosting vocabulary', 'Do not invent uptime, regions, hardware, or billing rules', 'Do not use CRM, client management, or sales pipeline copy'],
    UX: ['One primary action in the hero', 'The accepted brand and audience are visible'],
    visual: ['Designed controls, type scale, and a content width', 'Readable on a narrow screen'],
    technical: [facts.backendScope === 'ui-only' ? 'UI only, with no backend provisioning' : 'No claim that infrastructure was provisioned', 'New codebase'],
  };
  if (category === 'crm') return {
    functional: ['Add a client to the list', 'Show the clients list'],
    content: ['The product is a team client list'],
    UX: ['Add a client from the list'],
    visual: ['List and empty state are visible'],
    technical: ['Records stay in this preview'],
  };
  if (category === 'complex-application' as ProductCategory) return requirementsFor('general', request, facts);
  if (classifyComplexity(request, category) === 'complex-application') return {
    functional: ['Tickets', 'Agents', 'Knowledge base', 'Billing', 'Admin console'],
    content: [subjectOf(request)],
    UX: ['Move between the product areas from one navigation'],
    visual: ['Each area has its own heading'],
    technical: ['Separate modules for each area'],
  };
  if (category === 'booking') return {
    functional: ['Show open times', 'Book one appointment'],
    content: ['The subject is scheduling'],
    UX: ['A taken time cannot be booked twice in this page'],
    visual: ['The schedule is the page'],
    technical: ['No unrelated client tracker'],
  };
  return {
    functional: [`Implement: ${subjectOf(request)}`],
    content: [subjectOf(request)],
    UX: ['The page states what was requested'],
    visual: ['One clear heading and one next step'],
    technical: ['No unrelated demo product'],
  };
}

function pagesFor(category: ProductCategory, facts: ReturnType<typeof resolveFacts>): BuildSpec['pages'] {
  if (category === 'hosting') return [
    { name: 'Home', purpose: 'Introduce the hosting service', requirements: ['Hero', 'Primary action'] },
    { name: 'Plans', purpose: 'Compare plans using authorized data', requirements: ['plan', 'source'] },
    { name: 'Next', purpose: facts.primaryCta || 'Continue', requirements: ['local action'] },
  ];
  if (category === 'crm') return [
    { name: 'Clients', purpose: 'List and add clients', requirements: ['empty state', 'add client'] },
    { name: 'Dashboard', purpose: 'Count records in this preview', requirements: ['count'] },
  ];
  return [{ name: 'Home', purpose: 'Present the requested product', requirements: ['heading', 'next step'] }];
}

function capabilitiesFor(category: ProductCategory, backend: BackendScope) {
  if (category === 'hosting') return backend === 'ui-only' ? ['marketing-site', 'plan-comparison', 'ui-only'] : ['marketing-site', 'plan-comparison'];
  if (category === 'crm') return ['records', 'preview-storage'];
  if (category === 'booking') return ['schedule'];
  return ['public-page'];
}

function acceptanceFor(category: ProductCategory, facts: ReturnType<typeof resolveFacts>) {
  if (category === 'hosting') return [
    'The page is the accepted hosting offer, not a CRM.',
    'The brand is the accepted name, not the Deplai platform, unless the request asked for that brand.',
    facts.contentPolicy === 'placeholder' ? 'Prices are visibly placeholder data.' : 'No unauthorized prices or hardware specifications appear.',
    facts.backendScope === 'ui-only' ? 'The interface does not claim that provisioning ran.' : 'The page does not invent an infrastructure operation.',
  ];
  if (category === 'crm') return ['A teammate can see that no clients exist yet and add one.'];
  return ['The visible product matches the original request.'];
}

function prohibitedClaims(category: ProductCategory) {
  if (category !== 'hosting') return [];
  return ['Do not invent uptime guarantees, SLAs, certifications, regions, latency, bandwidth guarantees, refund policies, or hardware quantities.'];
}

function forbiddenFor(category: ProductCategory) {
  if (category === 'hosting') return ['Do not invent a CRM, client list, dashboard of clients, or sales pipeline.', 'Do not use Deplai as the customer brand unless the request asks for it.', 'Do not treat compilation of an unrelated app as success.'];
  if (category === 'crm') return ['Do not replace the client list with an unrelated marketing site.'];
  return ['Do not substitute a different product when generation is thin or wrong.'];
}
