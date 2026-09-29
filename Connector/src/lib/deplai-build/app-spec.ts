import { validateArtifact } from './artifacts';
import type { ProductArtifact } from './product-analyst';

export type ProvenanceSource =
  | 'user-explicit'
  | 'user-clarified'
  | 'repository-existing'
  | 'approved-default'
  | 'safe-inference'
  | 'placeholder'
  | 'architecture-derived';

export type Decision<T> = { value: T; source: ProvenanceSource; locked: boolean };

export type AppSpecProfile = 'application' | 'brochure' | 'legacy-crud';

export type AppWorkflow = { id: string; verb: string; object: string; label: string };

/** Approved lifecycle when a request needs persisted state and does not list the values. */
export const APPROVED_ENTITY_STATE_VALUES = ['todo', 'in_progress', 'done'] as const;
export const APPROVED_ENTITY_STATE_DEFAULT = 'todo';

export type EntityField = {
  name: string;
  type: 'text' | 'enum' | 'bigint';
  required: boolean;
  enumValues?: string[];
  defaultValue?: string;
  relation?: { entity: string; column: string };
  source: ProvenanceSource;
};

export type AppEntity = { name: string; plural: string; source: ProvenanceSource; fields: EntityField[] };
export type AppRole = { name: string; source: ProvenanceSource };
export type AppPage = { name: string; route: string; purpose: string };
export type AppCriterion = { id: string; statement: string };

export type AppSpec = {
  version: 2;
  profile: AppSpecProfile;
  identity: { name: string; slug: string };
  product: { summary: string; type: string };
  productType: string;
  audience: string[];
  goals: string[];
  stack: {
    frontend: Decision<string | null>;
    backend: Decision<string | null>;
    database: Decision<string | null>;
  };
  entities: AppEntity[];
  relationships: string[];
  roles: AppRole[];
  permissions: string[];
  workflows: AppWorkflow[];
  pages: AppPage[];
  navigation: string[];
  backend: { required: boolean; style: string };
  database: { required: boolean; engine: string | null };
  auth: { required: boolean; strategy: string | null };
  integrations: string[];
  realtime: { required: boolean };
  backgroundJobs: { required: boolean };
  storage: { required: boolean };
  contentPolicy: string;
  visualRequirements: string[];
  responsiveRequirements: string[];
  accessibilityRequirements: string[];
  nonFunctionalRequirements: string[];
  userDecisions: Record<string, string>;
  assumptions: string[];
  forbiddenAssumptions: string[];
  acceptanceCriteria: AppCriterion[];
  sourceProvenance: { compiler: string; request: string };
  blocked: { code: 'BLOCKED_UNSUPPORTED_ARCHITECTURE'; message: string } | null;
};

export type SpecAnswer = { question: string; answer: string };

const STOP = new Set(['build', 'create', 'make', 'please', 'a', 'an', 'the', 'me', 'for', 'simple', 'new', 'this', 'my', 'our']);
const CATALOG: Array<{ id: string; label: string; slot: 'frontend' | 'backend' | 'database'; pattern: RegExp }> = [
  { id: 'nextjs', label: 'Next.js', slot: 'frontend', pattern: /\bnext\.?js\b/i },
  { id: 'react', label: 'React', slot: 'frontend', pattern: /\breact\b/i },
  { id: 'vue', label: 'Vue', slot: 'frontend', pattern: /\bvue(?:\.js)?\b/i },
  { id: 'fastapi', label: 'FastAPI', slot: 'backend', pattern: /\bfastapi\b/i },
  { id: 'django', label: 'Django', slot: 'backend', pattern: /\bdjango\b/i },
  { id: 'flask', label: 'Flask', slot: 'backend', pattern: /\bflask\b/i },
  { id: 'express', label: 'Express', slot: 'backend', pattern: /\bexpress(?:\.js)?\b/i },
  { id: 'rails', label: 'Ruby on Rails', slot: 'backend', pattern: /\brails\b|\bruby on rails\b/i },
  { id: 'laravel', label: 'Laravel', slot: 'backend', pattern: /\blaravel\b/i },
  { id: 'spring', label: 'Spring', slot: 'backend', pattern: /\bspring boot\b|\bspring\b/i },
  { id: 'postgres', label: 'PostgreSQL', slot: 'database', pattern: /\bpostgres(?:ql)?\b/i },
  { id: 'mongodb', label: 'MongoDB', slot: 'database', pattern: /\bmongodb\b|\bmongo\b/i },
  { id: 'mysql', label: 'MySQL', slot: 'database', pattern: /\bmysql\b/i },
  { id: 'sqlite', label: 'SQLite', slot: 'database', pattern: /\bsqlite\b/i },
];

const SUPPORTED_BACKEND = new Set(['fastapi', 'django', 'flask', 'express', 'nextjs']);
const SUPPORTED_FRONTEND = new Set(['nextjs', 'react', 'vue']);
const SUPPORTED_DATABASE = new Set(['postgres', 'mongodb', 'mysql', 'sqlite']);

const VERB = 'create|add|assign|update|change|filter|view|delete|manage|edit';

export function compileAppSpec(input: { request: string; constraints?: string[]; decisions?: SpecAnswer[] }): AppSpec {
  const request = input.request.trim();
  const constraintText = (input.constraints ?? []).join(' ');
  const text = `${request} ${constraintText}`.replace(/\s+/g, ' ').trim();
  const lower = text.toLowerCase();
  const decisions = input.decisions ?? [];
  const userDecisions: Record<string, string> = {};
  for (const decision of decisions) userDecisions[decision.question] = decision.answer;

  const extracted = extractStack(text);
  applyDecisions(extracted, decisions, lower);
  const head = productHead(lower);
  const kind = legacyKind(lower);
  const locks = {
    frontend: extracted.frontend?.locked ?? false,
    backend: extracted.backend?.locked ?? false,
    database: extracted.database?.locked ?? false,
  };
  const profile = chooseProfile(kind, head, locks);
  const workflows = profile === 'application' ? workflowsFrom(lower) : [];
  const entities = profile === 'application' ? entitiesFrom(workflows, lower) : [];
  const roles = profile === 'application' ? rolesFrom(lower) : [];
  const pages = profile === 'application' ? pagesFrom(workflows, entities) : [];
  const productType = head ? slug(head) : profile === 'legacy-crud' ? 'records' : kind ?? 'brochure';
  const name = titleCase(head || (profile === 'legacy-crud' ? 'records' : 'requested product'));
  const audience = audienceFrom(request);
  const authRequired = /\b(authenticat\w*|login|sign[\s-]?in|roles?)\b/i.test(lower) || roles.length > 0;
  const persistence = Boolean(extracted.database) || /\b(persist\w*|database|records?)\b/i.test(lower) || entities.length > 0;
  const responsive = /\bresponsive|mobile\b/i.test(lower);
  const goals = workflows.map(item => item.label);
  if (/\bproduction-quality|production quality\b/i.test(lower)) goals.push('The interface is responsive and production-quality.');
  const acceptance = acceptanceFor({ workflows, entities, roles, authRequired, persistence, responsive, pages });
  const blocked = blockReason(extracted, lower);
  const frontend = decisionOrDefault(extracted.frontend, profile === 'application' ? { value: 'nextjs', label: 'Next.js' } : null, 'approved-default');
  const backend = decisionOrDefault(
    extracted.backend,
    profile === 'application' && (persistence || authRequired) ? { value: 'fastapi', label: 'FastAPI' } : null,
    'approved-default',
  );
  const database = decisionOrDefault(
    extracted.database,
    profile === 'application' && persistence ? { value: 'postgres', label: 'PostgreSQL' } : null,
    'approved-default',
  );

  const forbidden = [
    'Do not replace this request with a visitor homepage, a hosting brochure, or a generic organization-invite product.',
    ...lockedForbidden(frontend, 'frontend'),
    ...lockedForbidden(backend, 'backend'),
    ...lockedForbidden(database, 'database'),
  ];
  if (!/\binvite\b/i.test(lower)) forbidden.push('Do not invent teammate email invites or AC-ORG-INVITE criteria.');

  return {
    version: 2,
    profile,
    identity: { name, slug: slug(name) },
    product: { summary: request.slice(0, 500), type: productType },
    productType,
    audience: audience.length ? audience : profile === 'application' ? ['the people named in the request'] : ['Visitor'],
    goals: goals.length ? goals : [request.slice(0, 240)],
    stack: { frontend, backend, database },
    entities,
    relationships: relationshipsFor(entities),
    roles,
    permissions: permissionsFor(roles),
    workflows,
    pages,
    navigation: pages.map(page => page.name),
    backend: { required: Boolean(backend.value), style: backend.value === 'fastapi' ? 'http-json' : backend.value ? 'http' : 'none' },
    database: { required: Boolean(database.value), engine: database.value },
    auth: { required: authRequired, strategy: authRequired ? 'server-checked roles' : null },
    integrations: [],
    realtime: { required: /\brealtime|websocket|live cursor\b/i.test(lower) },
    backgroundJobs: { required: /\bbackground|queue|worker\b/i.test(lower) && kind === 'reports' },
    storage: { required: /\bupload|file storage|s3\b/i.test(lower) },
    contentPolicy: 'user-request',
    visualRequirements: ['Clear hierarchy, designed controls, and visible empty, loading, and error states.'],
    responsiveRequirements: responsive ? ['Desktop and mobile layouts both work without overflow.'] : ['The layout remains usable on a narrow screen.'],
    accessibilityRequirements: ['Native controls, labels, keyboard access, and text that is not color-only.'],
    nonFunctionalRequirements: ['Persisted data survives reload when the product stores records.', 'Authorization is enforced on the server when roles exist.'],
    userDecisions,
    assumptions: [],
    forbiddenAssumptions: forbidden,
    acceptanceCriteria: acceptance,
    sourceProvenance: { compiler: 'deterministic-app-spec-v2', request: request.slice(0, 2000) },
    blocked,
  };
}

export function validateAppSpec(spec: AppSpec): AppSpec {
  const again = compileAppSpec({ request: spec.sourceProvenance.request, decisions: Object.entries(spec.userDecisions).map(([question, answer]) => ({ question, answer })) });
  for (const slot of ['frontend', 'backend', 'database'] as const) {
    if (again.stack[slot].locked && spec.stack[slot].value !== again.stack[slot].value) {
      throw new Error(`Locked ${slot} ${again.stack[slot].value} was overwritten with ${spec.stack[slot].value}`);
    }
  }
  if (spec.acceptanceCriteria.some(item => item.id === 'AC-ORG-INVITE-001') && !/\binvite\b/i.test(spec.sourceProvenance.request)) {
    throw new Error('Acceptance criteria invented an organization invite');
  }
  return spec;
}

export function mergeModelAppSpec(base: AppSpec, modelValue: unknown): AppSpec {
  const model = modelValue && typeof modelValue === 'object' ? modelValue as Record<string, unknown> : {};
  const next: AppSpec = structuredClone(base);
  const stack = model.stack && typeof model.stack === 'object' ? model.stack as Record<string, unknown> : {};
  for (const slot of ['frontend', 'backend', 'database'] as const) {
    const proposed = typeof stack[slot] === 'string' ? stack[slot] : null;
    if (!proposed || proposed === next.stack[slot].value) continue;
    if (next.stack[slot].locked) {
      next.forbiddenAssumptions.push(`Ignored model ${slot} "${proposed}" because ${next.stack[slot].value} is ${next.stack[slot].source}.`);
      continue;
    }
    const known = CATALOG.find(item => item.id === proposed || item.label.toLowerCase() === proposed.toLowerCase());
    if (!known) continue;
    next.stack[slot] = { value: known.id, source: 'safe-inference', locked: false };
  }
  return validateAppSpec(next);
}

export function productFromAppSpec(spec: AppSpec): ProductArtifact {
  const item = (id: string, description: string) => ({ id, description });
  const core = (description: string) => item(`feature-${slug(description).slice(0, 40) || 'work'}`, `CORE: ${description}`);
  const features = (spec.workflows.length ? spec.workflows : [{ id: 'workflow-request', verb: 'complete', object: 'request', label: spec.product.summary }])
    .slice(0, 8)
    .map(workflow => core(workflow.label));
  const roles = spec.roles.map(role => item(`role-${slug(role.name)}`, `${titleCase(role.name)} can perform the actions allowed for that role.`));
  const entities = (spec.entities.length ? spec.entities : [{ name: 'Record', plural: 'records', source: 'safe-inference' as const, fields: [] as EntityField[] }])
    .map(entity => {
      const persisted = (entity.fields ?? []).filter(field => field.enumValues?.length).map(field => `${field.name} (${field.source}: ${field.enumValues!.join('|')})`);
      return item(`entity-${slug(entity.name)}`, persisted.length ? `${entity.name} is stored with ${persisted.join(', ')}.` : `${entity.name} is stored for this product.`);
    });
  const pages = (spec.pages.length ? spec.pages : [{ name: 'Home', route: '/', purpose: spec.product.summary }])
    .map(page => item(`page-${slug(page.name)}`, page.name));
  const acceptance = spec.acceptanceCriteria.map(criterion => item(criterion.id, criterion.statement));
  const locked = (['frontend', 'backend', 'database'] as const)
    .filter(slot => spec.stack[slot].locked && spec.stack[slot].value)
    .map(slot => `${slot}=${spec.stack[slot].value}`)
    .join(' ');
  return validateArtifact('product.yaml', {
    schema_version: 1,
    purpose: spec.product.summary.slice(0, 500),
    users: [item('user-primary', spec.audience[0] || 'The person using the product.')],
    roles,
    features,
    journeys: spec.workflows.slice(0, 6).map(workflow => item(`journey-${workflow.id}`, workflow.label)),
    pages,
    business_rules: [item('rule-stack', locked ? `Locked stack ${locked} stays in place.` : 'No implementation technology was locked by the user.')],
    domain_entities: entities,
    integrations: [],
    kpis: [item('kpi-primary', 'The primary workflows can be completed and seen again after reload.')],
    assumptions: [
      item('assumption-request', spec.sourceProvenance.request.slice(0, 500)),
      ...(locked ? [item('assumption-locked-stack', `user-explicit locked ${locked}`)] : []),
    ],
    non_functional_requirements: spec.nonFunctionalRequirements.map((line, index) => item(`nfr-${index + 1}`, line)),
    acceptance_criteria: acceptance.length ? acceptance : [item('AC-REQUEST-001', 'The visible product matches the original request.')],
  });
}

function chooseProfile(kind: string | null, head: string | null, locks: { frontend: boolean; backend: boolean; database: boolean }): AppSpecProfile {
  const locked = locks.frontend || locks.backend || locks.database;
  if (kind && !locked) return 'brochure';
  if (kind && locked && !conflictsWithLegacy(kind, locks)) return 'brochure';
  if (head || locked) return 'application';
  if (kind) return 'brochure';
  return 'legacy-crud';
}

function conflictsWithLegacy(kind: string, locks: { frontend: boolean; backend: boolean; database: boolean }): boolean {
  if (kind === 'events' || kind === 'reports' || kind === 'realtime' || kind === 'api') return locks.backend || locks.database || locks.frontend;
  return locks.backend || locks.database;
}

function legacyKind(text: string): string | null {
  if (/multi-consumer|consumer group|high-volume event|event platform/.test(text)) return 'events';
  if (/realtime|collaborat|presence|cursor/.test(text)) return 'realtime';
  if (/csv|report/.test(text) && /async|background|large|expensive|generat/.test(text)) return 'reports';
  if (/developer api|api product|public api/.test(text)) return 'api';
  if (/booking|reservation|appointment/.test(text)) return 'booking';
  if (/\b(hosting|vps|dedicated servers?|shared hosting|web host)\b/.test(text)) return 'hosting';
  if (/yoga|brochure|landing|marketing|contact form/.test(text)) return 'marketing';
  if (/\b(website|web site|homepage)\b/.test(text) && !/\b(crm|records?|clients?|dashboard|application)\b/.test(text)) return 'marketing';
  return null;
}

function productHead(text: string): string | null {
  const match = /\b(application|app|platform|system)\b/.exec(text);
  if (!match || match.index === undefined) return null;
  const before = text.slice(0, match.index).trim().split(/\s+/);
  const words: string[] = [];
  for (let index = before.length - 1; index >= 0 && words.length < 4; index -= 1) {
    const word = before[index].replace(/[^a-z0-9-]/g, '');
    if (!word || STOP.has(word)) {
      if (words.length) break;
      continue;
    }
    words.unshift(word);
  }
  const head = words.join(' ').trim();
  if (!head || /^(web|website|landing|marketing|hosting)$/.test(head)) return null;
  return head;
}

function extractStack(text: string): { frontend: Decision<string> | null; backend: Decision<string> | null; database: Decision<string> | null } {
  const found: { frontend: Decision<string> | null; backend: Decision<string> | null; database: Decision<string> | null } = { frontend: null, backend: null, database: null };
  for (const entry of CATALOG) {
    const match = entry.pattern.exec(text);
    if (!match || match.index === undefined) continue;
    const slot = slotFor(text, match.index, entry.slot);
    if (found[slot]) continue;
    found[slot] = { value: entry.id, source: 'user-explicit', locked: true };
  }
  if (found.frontend?.value === 'react' && /\bnext\.?js\b/i.test(text)) found.frontend = { value: 'nextjs', source: 'user-explicit', locked: true };
  return found;
}

function slotFor(text: string, index: number, natural: 'frontend' | 'backend' | 'database'): 'frontend' | 'backend' | 'database' {
  const clauseStart = Math.max(text.lastIndexOf('.', index), text.lastIndexOf(',', index), text.lastIndexOf(';', index), text.lastIndexOf('\n', index)) + 1;
  const endings = ['.', ',', ';', '\n'].map(mark => text.indexOf(mark, index)).filter(position => position >= 0);
  const after = text.slice(index, endings.length ? Math.min(...endings) : text.length).toLowerCase();
  const before = text.slice(clauseStart, index).toLowerCase();
  const mentioned = [
    { slot: 'frontend' as const, at: roleAt(after, /\bfront-?end\b|\bfrontend\b/) },
    { slot: 'backend' as const, at: roleAt(after, /\bback-?end\b|\bbackend\b/) },
    { slot: 'database' as const, at: natural === 'database' ? roleAt(after, /\bpersist\w*\b|\bdatabase\b/) : -1 },
  ].filter(item => item.at >= 0).sort((left, right) => left.at - right.at);
  if (mentioned[0]) return mentioned[0].slot;
  if (/\bfront-?end\b|\bfrontend\b/.test(before) && !/\bback-?end\b|\bbackend\b/.test(before)) return 'frontend';
  if (/\bback-?end\b|\bbackend\b/.test(before) && !/\bfront-?end\b|\bfrontend\b/.test(before)) return 'backend';
  return natural;
}

function roleAt(text: string, pattern: RegExp): number {
  const match = pattern.exec(text);
  return match?.index ?? -1;
}

function applyDecisions(extracted: { frontend: Decision<string> | null; backend: Decision<string> | null; database: Decision<string> | null }, decisions: SpecAnswer[], request: string) {
  for (const decision of decisions) {
    const question = decision.question.toLowerCase();
    const slot = /front/.test(question) ? 'frontend' : /back|api/.test(question) ? 'backend' : /data|persist|sql/.test(question) ? 'database' : null;
    if (!slot || extracted[slot]?.locked) continue;
    const picked = CATALOG.find(entry => entry.pattern.test(decision.answer) && (entry.slot === slot || slot === 'database' && entry.slot === 'database'));
    if (!picked) continue;
    if (picked.pattern.test(request) && extracted[slot]?.source === 'user-explicit') continue;
    extracted[slot] = { value: picked.id, source: 'user-clarified', locked: true };
  }
}

function decisionOrDefault(current: Decision<string> | null, fallback: { value: string; label: string } | null, source: ProvenanceSource): Decision<string | null> {
  if (current) return current;
  if (!fallback) return { value: null, source, locked: false };
  return { value: fallback.value, source, locked: false };
}

function workflowsFrom(text: string): AppWorkflow[] {
  const pattern = new RegExp(`\\b(${VERB})\\b(?:\\s+and\\s+(${VERB}))?\\s+(?:a|an|the|simple|new)?\\s*([a-z][a-z0-9]*(?:\\s+[a-z][a-z0-9]*){0,3})`, 'g');
  const workflows: AppWorkflow[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const verbs = [match[1], match[2]].filter((item): item is string => Boolean(item));
    const object = match[3].replace(/\b(and|with|using|for|to|in|on|their|them)\b.*$/, '').trim();
    if (!object || /^(ui|page|authentication|admin|member)$/.test(object)) continue;
    for (const verb of verbs) {
      const id = slug(`${verb} ${object}`);
      if (seen.has(id)) continue;
      seen.add(id);
      workflows.push({ id, verb, object, label: `${verb} ${object}`.replace(/\s+/g, ' ') });
    }
  }
  return workflows.slice(0, 12);
}

const NOT_SUBJECTS = new Set([
  ...STOP,
  'change', 'update', 'filter', 'create', 'add', 'assign', 'view', 'delete', 'manage', 'edit', 'set',
  'loading', 'empty', 'error', 'success', 'http', 'response', 'request', 'ui', 'page', 'status', 'state', 'states',
  'dashboard', 'and', 'with', 'their', 'them', 'can', 'be', 'fulfillment', 'resolution', 'payment', 'publication', 'activation',
]);

export function workflowEntityName(workflow: AppWorkflow): string | null {
  if (/\bdashboard\b/.test(workflow.object)) return null;
  const noun = workflow.object
    .replace(/\b(status|state|list|view|page|by|simple|dashboard|fulfillment|resolution|payment|publication|activation)\b/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(word => word && !STOP.has(word))
    .pop();
  if (!noun || NOT_SUBJECTS.has(noun)) return null;
  const name = singular(noun);
  if (NOT_SUBJECTS.has(name) || name.length < 3) return null;
  return titleCase(name);
}

export function entityForWorkflow(workflow: AppWorkflow, entities: AppEntity[]): AppEntity | null {
  const name = workflowEntityName(workflow);
  if (!name) return null;
  return entities.find(entity => entity.name === name) ?? null;
}

function entitiesFrom(workflows: AppWorkflow[], text: string): AppEntity[] {
  const names = new Set<string>();
  for (const workflow of workflows) {
    const name = workflowEntityName(workflow);
    if (name) names.add(name.toLowerCase());
  }
  if (/\bassign\b/.test(text)) names.add('assignment');
  if (/\b(authenticat|roles?|users?)\b/.test(text)) names.add('user');
  for (const domain of explicitStateDomains(text)) {
    const name = subjectNoun(domain.subject);
    if (name) names.add(name);
  }
  for (const name of lifecycleSubjects(text)) names.add(name);
  const entities = [...names].slice(0, 8).map(name => ({ name: titleCase(name), plural: plural(name), source: 'safe-inference' as const, fields: [] as EntityField[] }));
  attachEntityFields(entities, text);
  return entities;
}

function explicitStateDomains(text: string): Array<{ subject: string; values: string[] }> {
  const found: Array<{ subject: string; values: string[] }> = [];
  const patterns = [
    /\b([a-z][a-z0-9]*)\s+can\s+be\s+([^.;]+)/g,
    /\b([a-z][a-z0-9]*(?:\s+[a-z][a-z0-9]*){0,2})\s+(?:status|state)s?\s*(?::|are\b|include\b)\s*([^.;]+)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const values = stateValues(match[2]);
      const noun = subjectNoun(match[1]);
      if (!noun || values.length < 2) continue;
      if (noun === 'user' && /\broles?\b/.test(text)) continue;
      found.push({ subject: match[1], values });
    }
  }
  return found;
}

function stateValues(clause: string): string[] {
  const values: string[] = [];
  const normalized = clause.replace(/\s*,\s*(?:and|or)\s+/g, ', ').replace(/\s+(?:and|or)\s+/g, ', ');
  for (const part of normalized.split(',')) {
    const token = part.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(token) || NOT_SUBJECTS.has(token)) continue;
    if (!values.includes(token)) values.push(token);
  }
  return values.slice(0, 8);
}

function lifecycleSubjects(text: string): string[] {
  const names: string[] = [];
  const pattern = /\b([a-z][a-z0-9]*)\s+(?:(?:fulfillment|resolution|payment|publication|activation)\s+)?(?:by\s+)?(?:status|state)s?\b/g;
  for (const match of text.matchAll(pattern)) {
    const name = singular(match[1]);
    if (NOT_SUBJECTS.has(match[1]) || NOT_SUBJECTS.has(name) || name.length < 3) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function subjectNoun(subject: string): string | null {
  const raw = subject.toLowerCase().split(/\s+/).filter(Boolean).at(-1);
  if (!raw) return null;
  const name = singular(raw);
  if (NOT_SUBJECTS.has(name) || name.length < 3) return null;
  return name;
}

function attachEntityFields(entities: AppEntity[], text: string): void {
  const explicit = explicitStateDomains(text);
  const lifecycle = new Set(lifecycleSubjects(text));
  for (const entity of entities) {
    const domain = explicit.find(item => subjectNoun(item.subject) === entity.name.toLowerCase());
    if (domain) {
      entity.fields.push({
        name: 'status',
        type: 'enum',
        required: true,
        enumValues: domain.values,
        defaultValue: domain.values[0],
        source: 'user-explicit',
      });
      continue;
    }
    if (!lifecycle.has(entity.name.toLowerCase())) continue;
    entity.fields.push({
      name: 'status',
      type: 'enum',
      required: true,
      enumValues: [...APPROVED_ENTITY_STATE_VALUES],
      defaultValue: APPROVED_ENTITY_STATE_DEFAULT,
      source: 'approved-default',
    });
  }
}

function pagesFrom(workflows: AppWorkflow[], entities: AppEntity[]): AppPage[] {
  const pages: AppPage[] = [];
  const add = (name: string, purpose: string) => {
    if (pages.some(page => page.name === name)) return;
    pages.push({ name, route: `/${slug(name)}`, purpose });
  };
  if (workflows.some(item => /dashboard/.test(item.object))) add('Dashboard', 'Show persisted project and task state.');
  for (const entity of entities) {
    if (entity.name === 'User' || entity.name === 'Assignment') continue;
    add(pluralTitle(entity.name), `Create and review ${entity.plural}.`);
  }
  if (entities.some(entity => entity.name === 'Project')) add('Project detail', 'Open one project and its tasks.');
  if (!pages.length) add('Workspace', 'Complete the requested workflows.');
  return pages;
}

function rolesFrom(text: string): AppRole[] {
  const pair = text.match(/\b([a-z]{3,24})\s+and\s+([a-z]{3,24})\s+roles\b/);
  const names = pair ? [pair[1], pair[2]] : [];
  return names.map(name => ({ name, source: 'user-explicit' as const }));
}

function permissionsFor(roles: AppRole[]): string[] {
  if (!roles.length) return [];
  return roles.map(role => `${role.name} can perform only the actions granted to ${role.name}.`);
}

function relationshipsFor(entities: AppEntity[]): string[] {
  const names = new Set(entities.map(entity => entity.name));
  const lines: string[] = [];
  if (names.has('Task') && names.has('Project')) lines.push('A task belongs to one project.');
  if (names.has('Assignment') && names.has('Task')) lines.push('An assignment connects a user to a task.');
  if (names.has('User')) lines.push('A user acts with one role at a time.');
  return lines;
}

function acceptanceStatement(workflow: AppWorkflow, entities: AppEntity[]): string {
  const entity = entityForWorkflow(workflow, entities);
  const state = entity?.fields.find(field => field.type === 'enum' && field.enumValues?.length);
  const tied = Boolean(state && entity && (/\b(status|state)s?\b/.test(workflow.object) || workflow.verb === 'filter'));
  if (tied && state && entity) {
    return `A user can ${workflow.label}. Persisted ${entity.name}.${state.name} must be one of ${state.enumValues!.join(', ')}.`;
  }
  return `A user can ${workflow.label}, and the result is visible in the product.`;
}

function persistenceStatement(entities: AppEntity[]): string {
  const names = entities.flatMap(entity => entity.fields.filter(field => field.enumValues?.length).map(field => `${entity.name}.${field.name}`));
  if (!names.length) return 'Stored records survive a reload.';
  return `Stored records survive a reload, including ${names.join(', ')}.`;
}

function acceptanceFor(input: { workflows: AppWorkflow[]; entities: AppEntity[]; roles: AppRole[]; authRequired: boolean; persistence: boolean; responsive: boolean; pages: AppPage[] }): AppCriterion[] {
  const criteria = input.workflows.map(workflow => ({
    id: `AC-${slug(workflow.id).toUpperCase().replace(/-/g, '_').slice(0, 40)}`,
    statement: acceptanceStatement(workflow, input.entities),
  }));
  if (input.persistence) criteria.push({ id: 'AC_PERSIST', statement: persistenceStatement(input.entities) });
  if (input.authRequired) criteria.push({ id: 'AC_AUTH_ROLE', statement: `Role authorization is enforced${input.roles.length ? ` for ${input.roles.map(role => role.name).join(' and ')}` : ''}.` });
  if (input.pages.some(page => page.name === 'Dashboard')) criteria.push({ id: 'AC_DASHBOARD', statement: 'The dashboard reflects persisted project and task state.' });
  if (input.responsive) criteria.push({ id: 'AC_RESPONSIVE', statement: 'The layout works on desktop and mobile.' });
  return criteria.length ? criteria : [{ id: 'AC_REQUEST', statement: 'The product matches the requested workflows.' }];
}

function blockReason(extracted: { frontend: Decision<string> | null; backend: Decision<string> | null; database: Decision<string> | null }, text: string): AppSpec['blocked'] {
  const backend = extracted.backend?.value;
  const frontend = extracted.frontend?.value;
  const database = extracted.database?.value;
  if ((/\bui only\b|\bstatic (html|site|page)\b/.test(text)) && backend) {
    return { code: 'BLOCKED_UNSUPPORTED_ARCHITECTURE', message: 'The request asks for a static interface and a separate backend. Clarify which one should be built.' };
  }
  if (backend && !SUPPORTED_BACKEND.has(backend)) return { code: 'BLOCKED_UNSUPPORTED_ARCHITECTURE', message: `${backend} is not available in the preview runtime.` };
  if (frontend && !SUPPORTED_FRONTEND.has(frontend)) return { code: 'BLOCKED_UNSUPPORTED_ARCHITECTURE', message: `${frontend} is not available in the preview runtime.` };
  if (database && !SUPPORTED_DATABASE.has(database)) return { code: 'BLOCKED_UNSUPPORTED_ARCHITECTURE', message: `${database} is not available in the preview runtime.` };
  return null;
}

function lockedForbidden(decision: Decision<string | null>, slot: string): string[] {
  if (!decision.locked || !decision.value) return [];
  return [`Do not replace the locked ${slot} (${decision.value}).`];
}

function audienceFrom(request: string): string[] {
  const match = request.match(/\bfor\s+([A-Za-z][A-Za-z\s]{2,60}?)(?=\.|,|\s+use\b|\s+users\b)/);
  if (!match) return [];
  return [match[1].trim().toLowerCase()];
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'item';
}

function singular(word: string): string {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ses')) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function plural(word: string): string {
  if (word.endsWith('s')) return word;
  if (word.endsWith('y')) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

function pluralTitle(name: string): string {
  return titleCase(plural(name.toLowerCase()));
}

function titleCase(value: string): string {
  return value.split(/[\s-]+/).filter(Boolean).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}
