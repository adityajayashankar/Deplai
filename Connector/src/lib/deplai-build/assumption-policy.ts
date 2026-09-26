import { classifyRequest } from './product-analyst';
import type { ProductDecision } from './product-interview';

export type AssumptionSource = 'user' | 'repository' | 'approved-default' | 'placeholder' | 'safe-inference';

export type BuildAssumption = {
  key: string;
  value?: unknown;
  source: AssumptionSource;
  confidence: number;
  requiresApproval: boolean;
};

export type ClarifyingQuestion = {
  id: string;
  field: string;
  prompt: string;
  recommendationId: string;
  options: Array<{ id: string; label: string; detail: string }>;
};

export type ContentPolicy = 'unresolved' | 'user' | 'repository' | 'placeholder' | 'approved-default';
export type BackendScope = 'ui-only' | 'unspecified';
export type BuildDepth = 'fast' | 'standard' | 'deep';

const PLATFORM_BRAND = /\bdeplai\b/i;

export function requestsPlatformBrand(request: string) {
  return PLATFORM_BRAND.test(request);
}

export function isPlatformBrand(name: string) {
  return PLATFORM_BRAND.test(name);
}

export function delegatesChoices(request: string) {
  return /\b(you choose|your best judgment|use your judgment|surprise me|you decide)\b/i.test(request);
}

export function isPublicOffer(request: string) {
  const kind = classifyRequest(request);
  return kind === 'hosting' || kind === 'marketing' || /\b(website|web site|landing page|homepage)\b/i.test(request);
}

export function isUiOnly(request: string) {
  return /\b(ui only|interface only|frontend only|front-end only|no backend|without a backend)\b/i.test(request);
}

export function inferField(prompt: string) {
  const text = prompt.toLowerCase();
  if (/brand|company name|product name/.test(text)) return 'brand';
  if (/who is|audience|customer|for whom/.test(text)) return 'audience';
  if (/selling|offer|vps|shared hosting|hosting category|product type/.test(text)) return 'offering';
  if (/pric|placeholder|specification|demo/.test(text)) return 'content';
  if (/visual|look|direction|style/.test(text)) return 'visual';
  if (/page|scope|goal|conversion|version include/.test(text)) return 'scope';
  return 'note';
}

export function clarify(request: string): { understanding: string; questions: ClarifyingQuestion[] } {
  const text = request.trim();
  const hosting = classifyRequest(text) === 'hosting';
  const known = readRequest(text);
  const questions: ClarifyingQuestion[] = [];
  if (isPublicOffer(text) && !delegatesChoices(text)) {
    if (!known.brand) questions.push(brandQuestion());
    if (!known.audience) questions.push(audienceQuestion());
    if (hosting && !known.offering) questions.push(offeringQuestion());
    if (!known.content) questions.push(contentQuestion(isUiOnly(text)));
    if (!known.scope || !known.cta) questions.push(scopeQuestion());
    if (!known.visual) questions.push(visualQuestion());
  }
  const understanding = questions.length
    ? `This is a ${hosting ? 'hosting' : 'public'} website${isUiOnly(text) ? ' limited to the interface' : ''}. Brand, audience, offer, content sources, page scope, and visual direction are still open where the request does not decide them.`
    : `The request already decides the product-defining facts${delegatesChoices(text) ? ', and explicitly delegates the remaining choices' : ''}.`;
  return { understanding: understanding.slice(0, 600), questions };
}

export type ResolvedFacts = {
  assumptions: BuildAssumption[];
  blockReason: string | null;
  brand: { name: string; source: AssumptionSource | 'unresolved' };
  audience: string[];
  offering: string;
  contentPolicy: ContentPolicy;
  backendScope: BackendScope;
  primaryCta: string;
  visual: string;
  pageScope: string;
  allowsPlatformBrand: boolean;
  claims: Array<{ key: string; value: string; source: AssumptionSource }>;
};

export function resolveFacts(request: string, decisions: ProductDecision[]): ResolvedFacts {
  const known = readRequest(request);
  const decision = (field: string) => decisions.find(item => item.field === field) ?? decisions.find(item => inferField(item.question) === field);
  const brandDecision = decision('brand');
  const audienceDecision = decision('audience');
  const offeringDecision = decision('offering');
  const contentDecision = decision('content');
  const scopeDecision = decision('scope');
  const visualDecision = decision('visual');
  const delegated = delegatesChoices(request);
  const allowsPlatformBrand = requestsPlatformBrand(request) || Boolean(brandDecision && isPlatformBrand(brandDecision.answer) && requestsPlatformBrand(request));

  let brandName = known.brand ?? '';
  let brandSource: AssumptionSource | 'unresolved' = known.brand ? 'user' : 'unresolved';
  if (brandDecision) {
    if (brandDecision.choiceId === 'placeholder') {
      brandName = 'Northstar Hosting';
      brandSource = 'placeholder';
    } else if (brandDecision.choiceId === 'custom' && brandDecision.answer.trim()) {
      brandName = brandDecision.answer.trim();
      brandSource = 'user';
    } else if (brandDecision.choiceId === 'provide') {
      brandName = '';
      brandSource = 'unresolved';
    }
  } else if (!brandName && delegated) {
    brandName = 'Northstar Hosting';
    brandSource = 'placeholder';
  }
  if (brandName && isPlatformBrand(brandName) && !requestsPlatformBrand(request)) {
    brandName = '';
    brandSource = 'unresolved';
  }

  const audience = audienceDecision?.answer || known.audience || (delegated ? 'General hosting customers' : '');
  const audienceSource: AssumptionSource | 'unresolved' = audienceDecision ? 'user' : known.audience ? 'user' : delegated ? 'approved-default' : 'unresolved';
  const offering = offeringDecision?.answer || known.offering || (delegated ? 'Hosting services' : '');
  const offeringSource: AssumptionSource | 'unresolved' = offeringDecision ? (offeringDecision.choiceId === 'custom' ? 'user' : 'user') : known.offering ? 'user' : delegated ? 'approved-default' : 'unresolved';
  const visual = visualDecision?.answer || known.visual || (delegated ? 'Clean corporate' : '');
  const visualSource: AssumptionSource | 'unresolved' = visualDecision ? 'user' : known.visual ? 'user' : delegated ? 'approved-default' : 'unresolved';
  const pageScope = scopeDecision?.answer || known.scope || (delegated ? 'One landing page whose goal is to get started' : '');
  const scopeSource: AssumptionSource | 'unresolved' = scopeDecision ? 'user' : known.scope ? 'user' : delegated ? 'approved-default' : 'unresolved';
  const primaryCta = ctaFrom(scopeDecision?.choiceId, scopeDecision?.answer, known.cta, delegated);
  const contentPolicy = contentFrom(contentDecision, known.content, delegated);
  const backendScope: BackendScope = isUiOnly(request) ? 'ui-only' : 'unspecified';

  const hosting = classifyRequest(request) === 'hosting';
  const assumptions: BuildAssumption[] = [
    assumption('brand', brandName || undefined, brandSource === 'unresolved' ? 'safe-inference' : brandSource, brandSource === 'unresolved'),
    assumption('audience', audience || undefined, audienceSource === 'unresolved' ? 'safe-inference' : audienceSource, audienceSource === 'unresolved'),
    assumption('offering', offering || undefined, offeringSource === 'unresolved' ? 'safe-inference' : offeringSource, hosting && offeringSource === 'unresolved'),
    assumption('content', contentPolicy === 'unresolved' ? undefined : contentPolicy, contentPolicy === 'placeholder' ? 'placeholder' : contentPolicy === 'approved-default' ? 'approved-default' : contentPolicy === 'user' ? 'user' : contentPolicy === 'repository' ? 'repository' : 'safe-inference', contentPolicy === 'unresolved' || contentPolicy === 'repository'),
    assumption('scope', pageScope || undefined, scopeSource === 'unresolved' ? 'safe-inference' : scopeSource, scopeSource === 'unresolved'),
    assumption('visual', visual || undefined, visualSource === 'unresolved' ? 'safe-inference' : visualSource, visualSource === 'unresolved'),
    assumption('backend', backendScope, isUiOnly(request) ? 'user' : 'safe-inference', false),
    assumption('cta', primaryCta || undefined, primaryCta ? (delegated && !scopeDecision && !known.cta ? 'approved-default' : 'user') : 'safe-inference', !primaryCta),
  ];

  if (!isPublicOffer(request)) {
    return {
      assumptions: [assumption('product-label', request.slice(0, 80), 'safe-inference', false)],
      blockReason: null,
      brand: { name: '', source: 'safe-inference' },
      audience: ['User'],
      offering: '',
      contentPolicy: 'unresolved',
      backendScope,
      primaryCta: 'Continue',
      visual: 'Plain',
      pageScope: 'The requested change',
      allowsPlatformBrand: requestsPlatformBrand(request),
      claims: [],
    };
  }

  const open = assumptions.filter(item => item.requiresApproval).map(item => item.key);
  const repositoryGap = contentPolicy === 'repository' ? 'No repository is attached to supply pricing or specifications.' : '';
  const brandGap = brandSource === 'unresolved' ? 'Choose a brand, type one, or approve a clearly marked placeholder.' : '';
  const blockReason = open.length || repositoryGap || brandGap
    ? ['Clarification required before building.', brandGap, repositoryGap, open.length ? `Unresolved: ${open.join(', ')}.` : ''].filter(Boolean).join(' ')
    : null;

  const claims = contentPolicy === 'placeholder' || contentPolicy === 'approved-default'
    ? [
      { key: 'price-starter', value: '$24', source: 'placeholder' as const },
      { key: 'price-growth', value: '$48', source: 'placeholder' as const },
      { key: 'price-scale', value: '$96', source: 'placeholder' as const },
    ]
    : [];

  return {
    assumptions,
    blockReason,
    brand: { name: brandName || 'Hosting services', source: brandSource },
    audience: [audience || 'Visitor'],
    offering,
    contentPolicy,
    backendScope,
    primaryCta: primaryCta || 'Get started',
    visual: visual || 'Clean corporate',
    pageScope,
    allowsPlatformBrand,
    claims,
  };
}

function assumption(key: string, value: unknown, source: AssumptionSource, requiresApproval: boolean): BuildAssumption {
  return { key, value, source, confidence: requiresApproval ? 0.2 : source === 'user' ? 0.95 : 0.7, requiresApproval };
}

function contentFrom(decision: ProductDecision | undefined, known: ContentPolicy | '', delegated: boolean): ContentPolicy {
  if (known === 'placeholder') return 'placeholder';
  if (!decision) return delegated ? 'placeholder' : 'unresolved';
  if (decision.choiceId === 'placeholder') return 'placeholder';
  if (decision.choiceId === 'repository') return 'repository';
  if (decision.choiceId === 'real' || decision.choiceId === 'custom') {
    return /\$\s?\d|\d+\s?(vcpu|gb|tb)/i.test(decision.answer) ? 'user' : 'unresolved';
  }
  return 'unresolved';
}

function ctaFrom(choiceId: string | undefined, answer: string | undefined, known: string, delegated: boolean) {
  if (known) return known;
  if (choiceId === 'contact' || /contact|conversation/i.test(answer ?? '')) return 'Request a conversation';
  if (choiceId === 'plans' || /compare|view plan/i.test(answer ?? '')) return 'View plans';
  if (choiceId === 'landing' || choiceId === 'custom' || delegated || answer) return 'Get started';
  return '';
}

function readRequest(request: string) {
  const brand = namedBrand(request);
  const audience = /\bdevelopers?\b/i.test(request) ? 'Developers'
    : /\bstartups?\b/i.test(request) ? 'Startups'
      : /\bsmall business|\bsmb\b/i.test(request) ? 'SMBs'
        : /\benterprise\b/i.test(request) ? 'Enterprise'
          : '';
  const offering = /\bvps\b/i.test(request) ? 'VPS'
    : /\bshared hosting\b/i.test(request) ? 'Shared hosting'
      : /\bdedicated servers?\b/i.test(request) ? 'Dedicated servers'
        : /\bcloud compute\b/i.test(request) ? 'Cloud compute'
          : '';
  const visual = /clean corporate/i.test(request) ? 'Clean corporate'
    : /\beditorial\b/i.test(request) ? 'Editorial'
      : /\bbold\b/i.test(request) ? 'Bold'
        : '';
  const scope = /landing page/i.test(request) ? 'One landing page' : '';
  const cta = /\b(sign\s?up|get started)\b/i.test(request) ? 'Get started'
    : /\bcontact\b/i.test(request) ? 'Request a conversation'
      : '';
  const content: ContentPolicy | '' = /\b(placeholders?|demo (data|content|prices|pricing)|sample prices)\b/i.test(request) ? 'placeholder' : '';
  return { brand, audience, offering, visual, scope, cta, content };
}

function namedBrand(request: string) {
  const match = request.match(/\b(?:called|named|for)\s+([A-Z][A-Za-z0-9&'-]*(?:\s+[A-Z][A-Za-z0-9&'-]*){0,3})/);
  if (!match) return '';
  const name = match[1].trim();
  if (/^(Hosting|Website|Services|VPS)$/.test(name)) return '';
  return name;
}

function brandQuestion(): ClarifyingQuestion {
  return {
    id: 'brand',
    field: 'brand',
    prompt: 'What brand or company name should the website use?',
    recommendationId: 'provide',
    options: [
      { id: 'provide', label: "I'll provide it", detail: 'Type the name. The build waits until you do.' },
      { id: 'placeholder', label: 'Use a clearly marked placeholder', detail: 'Use Northstar Hosting and label it as a placeholder.' },
    ],
  };
}

function audienceQuestion(): ClarifyingQuestion {
  return {
    id: 'audience',
    field: 'audience',
    prompt: 'Who is the primary customer?',
    recommendationId: 'general',
    options: [
      { id: 'developers', label: 'Developers', detail: 'People who choose infrastructure themselves.' },
      { id: 'startups', label: 'Startups', detail: 'Small teams shipping a product.' },
      { id: 'smb', label: 'SMBs', detail: 'Established small and midsize businesses.' },
      { id: 'enterprise', label: 'Enterprise', detail: 'Larger organizations with a buying process.' },
      { id: 'general', label: 'General hosting customers', detail: 'A broad visitor who is comparing hosts.' },
    ],
  };
}

function offeringQuestion(): ClarifyingQuestion {
  return {
    id: 'offering',
    field: 'offering',
    prompt: 'What are you selling?',
    recommendationId: 'shared',
    options: [
      { id: 'vps', label: 'VPS', detail: 'Virtual servers as the product.' },
      { id: 'shared', label: 'Shared hosting', detail: 'Shared hosting as the product.' },
      { id: 'dedicated', label: 'Dedicated servers', detail: 'Dedicated machines as the product.' },
      { id: 'cloud', label: 'Cloud compute', detail: 'Cloud compute as the product.' },
      { id: 'multiple', label: 'Multiple products', detail: 'More than one hosting product on the page.' },
    ],
  };
}

function contentQuestion(uiOnly: boolean): ClarifyingQuestion {
  return {
    id: 'content',
    field: 'content',
    prompt: 'Should prices and specifications be real or placeholders?',
    recommendationId: uiOnly ? 'placeholder' : 'real',
    options: [
      { id: 'real', label: "Real values I'll provide", detail: 'Type the numbers. They are stored as your data.' },
      { id: 'repository', label: 'Real values from existing project data', detail: 'Use figures already in an attached project.' },
      { id: 'placeholder', label: 'Clearly marked demo placeholders', detail: 'Demo prices stay labeled and are not treated as an offer.' },
    ],
  };
}

function scopeQuestion(): ClarifyingQuestion {
  return {
    id: 'scope',
    field: 'scope',
    prompt: 'What should this version include?',
    recommendationId: 'landing',
    options: [
      { id: 'landing', label: 'One landing page to get started', detail: 'A single page whose action is Get started.' },
      { id: 'contact', label: 'One landing page to request contact', detail: 'A single page whose action is a conversation.' },
      { id: 'plans', label: 'One landing page to compare plans', detail: 'A single page whose action is View plans.' },
    ],
  };
}

function visualQuestion(): ClarifyingQuestion {
  return {
    id: 'visual',
    field: 'visual',
    prompt: 'What visual direction should the page follow?',
    recommendationId: 'corporate',
    options: [
      { id: 'corporate', label: 'Clean corporate', detail: 'Quiet grid, strong type, and designed controls.' },
      { id: 'editorial', label: 'Editorial', detail: 'A magazine-like hierarchy and more whitespace.' },
      { id: 'bold', label: 'Bold', detail: 'High contrast and a heavier headline.' },
    ],
  };
}
