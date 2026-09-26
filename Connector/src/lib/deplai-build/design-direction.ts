import { contradictsCategory, type BuildSpec } from './build-spec';

export type DesignConstraint = { id: string; decision: string; consequence: string };
export type DesignDirection = {
  alignedWithRequest: boolean;
  rejectedNotes: string[];
  tone: string[];
  hierarchy: string[];
  composition: string;
  typography: string;
  density: string;
  navigation: string;
  cta: string;
  motion: string;
  responsive: string;
  constraints: DesignConstraint[];
  grid: string;
  contentWidth: string;
  typeScale: string;
  fonts: string;
  spacing: string;
  surfaces: string;
  borders: string;
  buttons: string;
  forms: string;
  pricing: string;
  states: string;
};

export function directionFromSpec(spec: BuildSpec, guidelines?: Record<string, unknown>): DesignDirection {
  const rejectedNotes = spec.forbiddenAssumptions.filter(item => item.startsWith('Rejected guideline'));
  const alignedWithRequest = !rejectedNotes.length && guidelinesDoNotDrift(spec, guidelines);
  if (spec.product.category === 'hosting') return {
    alignedWithRequest,
    rejectedNotes,
    tone: ['precise', spec.product.primaryGoal ? 'operational' : 'quiet'],
    hierarchy: ['One dominant hero action', 'Plan comparison before secondary detail', 'Body copy stays quieter than the brand'],
    composition: 'Service header, a measured hero, then plan cards and a local next step',
    typography: 'A sans for the interface and a heavier weight for the brand',
    density: 'Comfortable section rhythm. Plan cards stay compact without collapsing into a raw table.',
    navigation: 'Plans and the next step',
    cta: spec.product.primaryGoal,
    motion: 'Hover and focus only. No decorative motion.',
    responsive: 'Plan cards stack below 720px. The header action stays reachable.',
    grid: '12-column content grid with a consistent 24px gutter',
    contentWidth: '1120px content width, centered',
    typeScale: '56px brand, 32px section, 18px lede, 15px body',
    fonts: 'A designed sans stack, not the browser default serif',
    spacing: '8px rhythm: 16, 24, 40, and 72px section gaps',
    surfaces: 'Cool paper page, white cards, ink header',
    borders: '1px cool borders and 12px card radius',
    buttons: 'Filled primary action and quiet secondary controls. No native button chrome.',
    forms: 'Labeled fields with a designed border, radius, and focus ring',
    pricing: spec.contentPolicy === 'placeholder' ? 'Plan cards show demo prices with a visible placeholder label' : 'Plan cards show only authorized figures',
    states: 'Hover, focus-visible, and a local result message',
    constraints: [
      { id: 'dominant-hero-cta', decision: 'Primary action must dominate the hero.', consequence: 'The hero contains one visually dominant action.' },
      { id: 'technical-density', decision: 'Plan comparison is specific and compact.', consequence: 'Plans are designed cards. Specifications appear only from the user, the repository, or an approved placeholder.' },
      { id: 'domain-copy', decision: 'Copy stays on hosting.', consequence: 'Do not invent uptime, regions, hardware, or provisioning.' },
    ],
  };
  if (spec.product.category === 'crm') return {
    alignedWithRequest,
    rejectedNotes,
    tone: ['operational', 'quiet'],
    hierarchy: ['The client list is the page'],
    composition: 'List with an add action',
    typography: 'Plain sans',
    density: 'Rows, not a marketing hero',
    navigation: 'Clients and dashboard',
    cta: 'Add client',
    motion: 'No decorative motion',
    constraints: [{ id: 'record-list', decision: 'The first screen is the client list.', consequence: 'An empty state names clients before any are added.' }],
    ...plainSystem('The list uses the full width on a narrow screen'),
  };
  return {
    alignedWithRequest,
    rejectedNotes,
    tone: ['direct'],
    hierarchy: ['The requested subject is the heading'],
    composition: spec.complexity === 'surgical' ? 'A single change, not a product shell' : 'One column for the requested subject',
    typography: 'Plain sans',
    density: spec.complexity === 'complex-application' ? 'Separate areas with their own headings' : 'Enough space to read the subject',
    navigation: spec.complexity === 'complex-application' ? 'Tickets, agents, knowledge, billing, admin' : 'Home',
    cta: spec.product.primaryGoal,
    motion: 'No decorative motion',
    constraints: [{ id: 'subject-visible', decision: 'The request names the product.', consequence: 'The heading uses the requested subject.' }],
    ...plainSystem('Sections stack on a narrow screen'),
  };
}

function plainSystem(responsive: string) {
  return {
    grid: 'One column',
    contentWidth: '40rem',
    typeScale: '32px heading and 16px body',
    fonts: 'Plain sans',
    spacing: '16px rhythm',
    surfaces: 'Paper background',
    borders: 'Hairline dividers',
    buttons: 'Labeled actions',
    forms: 'Labeled fields',
    pricing: 'No public price list',
    states: 'The result of the primary action stays on the page',
    responsive,
  };
}

function guidelinesDoNotDrift(spec: BuildSpec, guidelines?: Record<string, unknown>) {
  if (!guidelines) return true;
  const blob = JSON.stringify({
    name: guidelines.project_name,
    type: guidelines.app_type,
    scenes: guidelines.scenes,
    instructions: guidelines.instructions_to_main_agent,
  });
  return !contradictsCategory(spec.product.category, blob);
}
