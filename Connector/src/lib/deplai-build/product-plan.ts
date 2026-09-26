import type { BuildSpec } from './build-spec';
import { contradictsCategory } from './build-spec';

export type ProductPlan = {
  summary: string;
  pages: Array<{ name: string; purpose: string }>;
  flows: string[];
  content: string[];
  interactions: string[];
  primaryCta: string;
  notRequired: string[];
  emphasis: string[];
  reviewRoutes: string[];
};

export function nominateReviewRoutes(plan: ProductPlan, extra: string[] = []): string[] {
  const routes: string[] = [];
  for (const route of [...plan.reviewRoutes, ...extra]) {
    if (!/^#[A-Za-z0-9_-]+$/.test(route) || routes.includes(route)) continue;
    routes.push(route);
  }
  return routes.slice(0, 6);
}

export function planProduct(spec: BuildSpec): ProductPlan {
  const emphasis = Object.values(spec.userDecisions).filter(answer => !contradictsCategory(spec.product.category, answer));
  if (spec.product.category === 'hosting') return {
    summary: `${spec.product.name} hosting site`,
    pages: spec.pages.map(page => ({ name: page.name, purpose: page.purpose })),
    flows: ['Discover the service', 'Compare authorized plans', spec.product.primaryGoal],
    content: ['Hero', 'Hosting offer', spec.contentPolicy === 'placeholder' ? 'Placeholder plans' : 'Authorized plans', 'Local next step'],
    interactions: ['Choose a plan', 'Move to the next step without claiming a server was created'],
    primaryCta: spec.product.primaryGoal,
    notRequired: ['Client records', 'Sales pipeline', 'Invented uptime', 'Invented regions', 'Invented hardware', 'A second product shell'],
    emphasis,
    reviewRoutes: nominatedRoutes(spec.pages),
  };
  if (spec.product.category === 'crm') return {
    summary: 'Team client list',
    pages: spec.pages.map(page => ({ name: page.name, purpose: page.purpose })),
    flows: ['Open the client list', 'Add a client', 'See the count change'],
    content: ['Client list', 'Empty state', 'Add client'],
    interactions: ['Submit a client name'],
    primaryCta: 'Add client',
    notRequired: ['Hosting plans', 'Public marketing pages'],
    emphasis,
    reviewRoutes: [],
  };
  if (spec.complexity === 'complex-application') return {
    summary: spec.product.description,
    pages: [
      { name: 'Tickets', purpose: 'Work the queue' },
      { name: 'Agents', purpose: 'See who is assigned' },
      { name: 'Knowledge', purpose: 'Read articles' },
      { name: 'Billing', purpose: 'Review invoices' },
      { name: 'Admin', purpose: 'Manage access' },
    ],
    flows: ['Open an area', 'Complete that area\'s primary action'],
    content: ['Tickets', 'Agents', 'Knowledge base', 'Billing', 'Admin console'],
    interactions: ['Switch areas', 'Create a ticket', 'Search an article'],
    primaryCta: 'New ticket',
    notRequired: ['An unrelated CRM shell'],
    emphasis,
    reviewRoutes: nominatedRoutes([
      { name: 'Tickets' },
      { name: 'Agents' },
      { name: 'Knowledge' },
      { name: 'Billing' },
      { name: 'Admin' },
    ]),
  };
  if (spec.complexity === 'surgical') return {
    summary: spec.originalRequest,
    pages: [{ name: 'Change', purpose: spec.originalRequest }],
    flows: ['Apply the requested change only'],
    content: [spec.originalRequest],
    interactions: [],
    primaryCta: 'Apply',
    notRequired: ['A full application shell'],
    emphasis,
    reviewRoutes: [],
  };
  return {
    summary: spec.product.description,
    pages: spec.pages.map(page => ({ name: page.name, purpose: page.purpose })),
    flows: ['Read the offering', 'Take the next step'],
    content: [spec.product.description],
    interactions: ['Submit the request'],
    primaryCta: spec.product.category === 'booking' ? 'Book time' : 'Continue',
    notRequired: ['Unrelated products'],
    emphasis,
    reviewRoutes: nominatedRoutes(spec.pages),
  };
}

function nominatedRoutes(pages: Array<{ name: string }>): string[] {
  const routes: string[] = [];
  for (const page of pages) {
    const slug = page.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!slug || slug === 'home' || slug === 'change') continue;
    const route = `#${slug}`;
    if (!routes.includes(route)) routes.push(route);
  }
  return routes.slice(0, 6);
}
