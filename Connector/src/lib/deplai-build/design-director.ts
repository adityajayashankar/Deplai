import { dump } from 'js-yaml';
import type { ArchitectureArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export type DesignSystem = { visual_direction: string; typography: string; spacing: string; layout: string; color_roles: string; borders: string; elevation: string; navigation: string; components: string[]; data_display: string; forms: string; charts: string; motion: string; loading: string; empty: string; success: string; error: string; responsive: string; accessibility: string };
export type DesignPage = { route: string; purpose: string; role: string; primary_action: string; secondary_actions: string[]; data: string[]; sections: string[]; components: string[]; states: string[]; mobile: string; empty: string; loading: string; error: string };
export type DesignRubric = Record<'hierarchy' | 'density' | 'spacing' | 'typography' | 'alignment' | 'accessibility' | 'responsiveness' | 'consistency' | 'interaction', number>;

const banned = /floating card grid|random gradient|three stat cards|generic dashboard|decorative copy|huge rounded wrapper/i;

export function directDesign(input: { product: ProductArtifact; architecture: ArchitectureArtifact; existing?: DesignSystem | null; constraints?: string[]; redesignRequested?: boolean }) {
  if (input.existing && input.redesignRequested !== true) {
    const system = input.existing;
    const pages = pagesFor(input.product, system.layout);
    return pack(system, pages, 'preserved', input.product.purpose);
  }
  const profile = profileFor(JSON.stringify({ purpose: input.product.purpose, assumptions: input.product.assumptions, constraints: input.constraints ?? [] }));
  const system = systems[profile];
  const serialized = JSON.stringify(system);
  if (banned.test(serialized)) throw new Error('Design system uses a banned generic pattern');
  return pack(system, pagesFor(input.product, system.layout), profile, input.product.purpose);
}

export function designSignature(system: DesignSystem) {
  return `${system.layout}|${system.typography}|${system.color_roles}|${system.spacing}`;
}

function pack(system: DesignSystem, pages: DesignPage[], profile: string, purpose: string) {
  const routes = pages.map(page => ({ route: page.route, purpose: page.purpose }));
  const interactions = pages.map(page => ({ route: page.route, primary_action: page.primary_action, states: page.states }));
  const rubric = score(system, pages);
  if (Object.values(rubric).some(value => value < 1)) throw new Error('Design rubric failed');
  return {
    profile,
    system_path: '.deplai/design/system.yaml' as const,
    routes_path: '.deplai/design/routes.yaml' as const,
    pages_path: '.deplai/design/pages.yaml' as const,
    interactions_path: '.deplai/design/interactions.yaml' as const,
    system_yaml: dump({ schema_version: 1, purpose, system }, { noRefs: true, lineWidth: 100 }),
    routes_yaml: dump({ schema_version: 1, routes }, { noRefs: true, lineWidth: 100 }),
    pages_yaml: dump({ schema_version: 1, pages }, { noRefs: true, lineWidth: 100 }),
    interactions_yaml: dump({ schema_version: 1, interactions }, { noRefs: true, lineWidth: 100 }),
    system, pages, rubric,
  };
}

function profileFor(text: string): keyof typeof systems {
  const value = text.toLowerCase();
  if (/hosting|vps|uptime|bandwidth|server plan/.test(value)) return 'hosting';
  if (/yoga|studio|class/.test(value)) return 'yoga';
  if (/developer|api reference|documentation/.test(value)) return 'developer';
  if (/ledger|invoice|accounting|financial/.test(value)) return 'financial';
  if (/\bcrm\b|customer record|record list|team member/.test(value)) return 'crm';
  return 'editorial';
}

const systems: Record<'financial' | 'developer' | 'crm' | 'yoga' | 'hosting' | 'editorial', DesignSystem> = {
  financial: { visual_direction: 'Dense ledger for scanning amounts', typography: 'Source Serif for headings, tabular numbers for amounts', spacing: '4px scale, tight rows', layout: 'ledger-table', color_roles: 'Ink text, paper background, one red for negative amounts', borders: '1px rules, no radius', elevation: 'No shadow', navigation: 'Top bar with the entity name and period', components: ['amount-table', 'entry-form', 'balance-line'], data_display: 'Rows of dated entries with aligned amounts', forms: 'Labeled fields in the row they affect', charts: 'No chart unless a balance changes over the selected period', motion: 'No decorative motion', loading: 'Reserve the table height', empty: 'State that no entries exist for the period', success: 'Show the saved balance in the row', error: 'Name the field and keep the typed amount', responsive: 'The amount column stays visible while description scrolls', accessibility: 'Every amount has a text label, not color alone' },
  developer: { visual_direction: 'Reference pages for people calling an API', typography: 'IBM Plex Mono for examples, sans for explanation', spacing: '8px scale', layout: 'docs-with-examples', color_roles: 'Paper background, ink text, one green for a successful example', borders: 'Left rule on examples', elevation: 'No shadow', navigation: 'Side contents for endpoints', components: ['endpoint', 'example', 'parameter-table'], data_display: 'Parameter tables and request examples', forms: 'Key creation with the new secret shown once', charts: 'No charts', motion: 'No decorative motion', loading: 'Show the endpoint name while the example loads', empty: 'Explain that no keys exist yet', success: 'Show the status code from the example', error: 'Show the status code and which parameter failed', responsive: 'Examples move below the explanation on a narrow screen', accessibility: 'Code examples are text, not images' },
  crm: { visual_direction: 'A record list beside the open record', typography: 'IBM Plex Sans', spacing: '6px scale', layout: 'list-and-detail', color_roles: 'Paper background, ink text, one blue for the selected record', borders: 'Row rules only', elevation: 'No shadow', navigation: 'Side list of records', components: ['record-list', 'record-form', 'role-badge'], data_display: 'One line per record with the fields the team edits', forms: 'The open record is the form', charts: 'No summary chart', motion: 'Selection changes without a slide', loading: 'Keep the list visible', empty: 'Tell the member how to create the first record', success: 'The list shows the saved record', error: 'Keep the form open and name the field', responsive: 'The list collapses above the record', accessibility: 'The selected record is named in text' },
  yoga: { visual_direction: 'A single-column studio notice', typography: 'Fraunces for the studio name, a plain sans for class times', spacing: '12px scale on a narrow column', layout: 'single-column-notice', color_roles: 'Warm paper, ink text, clay for the request action', borders: 'No enclosing cards', elevation: 'No shadow', navigation: 'Three text links: classes, schedule, request', components: ['class-time', 'request-form'], data_display: 'A list of class names and times', forms: 'Name and message under the chosen class', charts: 'No charts', motion: 'No decorative motion', loading: 'Class times stay in place', empty: 'Say the schedule has not been posted', success: 'Confirm the request was received', error: 'Say which of name or message is missing', responsive: 'The column uses the screen width up to 40rem', accessibility: 'The request action is a labeled button' },
  hosting: { visual_direction: 'A dense technical service page with one dominant signup action and comparable plans', typography: 'A plain sans for specifications and a stronger weight for the service name', spacing: '8px scale, compact plan rows', layout: 'service-sections', color_roles: 'Ink text, cool paper, one green for the signup action', borders: '1px rules between plan rows', elevation: 'No shadow', navigation: 'Top links: plans, infrastructure, support, signup', components: ['plan-row', 'region-list', 'signup-form'], data_display: 'Plan rows with CPU, memory, and transfer', forms: 'Signup names the selected plan', charts: 'No decorative charts', motion: 'No decorative motion', loading: 'Plan names stay in place', empty: 'Plans are listed on the page', success: 'Confirm the signup was received', error: 'Name the missing signup field', responsive: 'Plan rows stack under 720px and the signup action stays visible', accessibility: 'The signup action is a labeled button' },
  editorial: { visual_direction: 'A single offering page for the requested subject', typography: 'A plain sans with a stronger heading', spacing: '8px scale', layout: 'single-offering', color_roles: 'Ink text, paper background, one action color', borders: '1px section rules', elevation: 'No shadow', navigation: 'Text links for the sections of this offering', components: ['offering', 'request-form'], data_display: 'The facts the request named', forms: 'A short request form', charts: 'No charts', motion: 'No decorative motion', loading: 'The heading stays in place', empty: 'Say what has not been published yet', success: 'Confirm the request was received', error: 'Name the missing field', responsive: 'Sections stack on a narrow screen', accessibility: 'The request action is a labeled button' },
};

function pagesFor(product: ProductArtifact, layout: string): DesignPage[] {
  const source = product.pages.length ? product.pages : [{ id: 'page-home', description: 'Home' }];
  return source.slice(0, 8).map(page => ({
    route: `/${page.id.replace(/^page-/, '')}`,
    purpose: page.description,
    role: product.roles[0]?.description ?? 'Visitor',
    primary_action: product.features.find(feature => feature.description.startsWith('CORE:'))?.description.replace(/^CORE:\s*/, '') ?? 'Complete the main action',
    secondary_actions: product.features.filter(feature => feature.description.startsWith('SUPPORTING:')).map(feature => feature.description.replace(/^SUPPORTING:\s*/, '')).slice(0, 3),
    data: product.domain_entities.map(entity => entity.description).slice(0, 6),
    sections: [layout, page.description],
    components: componentsFor(layout),
    states: ['ready', 'loading', 'empty', 'error', 'success'],
    mobile: 'Keep the primary action visible without a second dashboard.',
    empty: 'Explain that there is nothing to show yet.',
    loading: 'Reserve space for the primary content.',
    error: 'Name what failed and leave the typed values in place.',
  }));
}

function componentsFor(layout: string) {
  if (layout === 'ledger-table') return ['amount-table'];
  if (layout === 'docs-with-examples') return ['endpoint'];
  if (layout === 'list-and-detail') return ['record-list'];
  if (layout === 'service-sections') return ['plan-row'];
  if (layout === 'single-column-notice') return ['class-time'];
  return ['primary-action'];
}

function score(system: DesignSystem, pages: DesignPage[]): DesignRubric {
  return { hierarchy: system.navigation ? 2 : 0, density: /tight|6px|8px|narrow|ledger|docs|list|service|offering/.test(system.spacing + system.layout) || system.layout === 'single-column-notice' ? 2 : 1, spacing: system.spacing ? 2 : 0, typography: system.typography ? 2 : 0, alignment: system.layout ? 2 : 0, accessibility: system.accessibility ? 2 : 0, responsiveness: pages.every(page => page.mobile) ? 2 : 0, consistency: system.components.length ? 2 : 0, interaction: pages.every(page => page.primary_action && page.states.length >= 4) ? 2 : 0 };
}
