import type { AppSpec } from './app-spec';
import type { ArchitectureSpec } from './architecture-spec';

export type DesignSpec = {
  version: 2;
  productExperience: string;
  informationArchitecture: string[];
  pageHierarchy: Array<{ name: string; route: string; purpose: string }>;
  layoutSystem: string;
  navigation: string[];
  typography: { body: string; heading: string; scale: string[] };
  spacing: string;
  surfaceSystem: string;
  componentLanguage: string[];
  forms: string;
  tables: string;
  cards: string;
  modals: string;
  states: { empty: string; loading: string; error: string; success: string };
  mobileBehavior: string;
  desktopBehavior: string;
  accessibility: string[];
  motion: string;
  references: string[];
};

export function compileDesignSpec(app: AppSpec, _architecture?: ArchitectureSpec): DesignSpec {
  const application = app.profile === 'application';
  const pages = app.pages.length ? app.pages : [{ name: 'Home', route: '/', purpose: app.product.summary }];
  return {
    version: 2,
    productExperience: application
      ? `${app.identity.name} is a working ${app.productType} workspace for ${app.audience.join(', ')}.`
      : 'A single public page for the requested offer.',
    informationArchitecture: pages.map(page => page.name),
    pageHierarchy: pages.map(page => ({ name: page.name, route: page.route, purpose: page.purpose })),
    layoutSystem: application ? 'Application shell with a persistent navigation region and a content canvas.' : 'One column',
    navigation: application ? pages.map(page => page.name) : ['Home'],
    typography: application
      ? { body: 'A plain sans for interface text', heading: 'A stronger weight for page titles', scale: ['14px body', '16px label', '20px section', '28px page title'] }
      : { body: 'plain sans', heading: 'plain sans', scale: ['16px'] },
    spacing: application ? '8px scale with 24px page padding and 16px between sections' : '16px',
    surfaceSystem: application ? 'Paper background, ink text, one accent for the primary action, and 1px rules.' : 'Default page surface',
    componentLanguage: application ? ['app-nav', 'data-table', 'record-form', 'status-control', 'empty-state'] : ['heading', 'button'],
    forms: 'Labeled fields, visible validation, and a primary submit action.',
    tables: application ? 'Rows for the main records with status, assignee, and actions.' : 'Not required',
    cards: 'Use a card only when it represents one record, not as decoration.',
    modals: 'Use a dialog for a focused create or edit action and return focus on close.',
    states: {
      empty: 'Explain how to create the first record.',
      loading: 'Reserve the layout while data loads.',
      error: 'Name the failed action and keep the typed values.',
      success: 'Show the saved record in the list.',
    },
    mobileBehavior: 'Navigation collapses, tables scroll inside the viewport, and the primary action stays reachable.',
    desktopBehavior: 'Navigation stays visible beside the content canvas.',
    accessibility: app.accessibilityRequirements,
    motion: 'No decorative motion.',
    references: [],
  };
}
