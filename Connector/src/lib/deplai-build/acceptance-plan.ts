import type { AppSpec } from './app-spec';

export type AcceptanceStep = { id: string; action: string; expected: string; viewport: 'desktop' | 'mobile' };

export function compileAcceptancePlan(app: AppSpec): AcceptanceStep[] {
  const steps: AcceptanceStep[] = [];
  if (app.auth.required) steps.push({ id: 'auth-context', action: 'Open the product as the first role', expected: 'A signed-in workspace is visible', viewport: 'desktop' });
  for (const workflow of app.workflows) {
    steps.push({ id: workflow.id, action: workflow.label, expected: `The product shows the result of ${workflow.label}`, viewport: 'desktop' });
  }
  if (app.acceptanceCriteria.some(item => item.id === 'AC_PERSIST')) {
    steps.push({ id: 'reload', action: 'Reload the page', expected: 'Created projects, tasks, assignments, and status remain', viewport: 'desktop' });
  }
  if (app.roles.length > 1) {
    steps.push({ id: 'role-boundary', action: `Sign in as ${app.roles.map(role => role.name).join(' and ')}`, expected: 'A member cannot perform an admin-only action', viewport: 'desktop' });
  }
  if (app.pages.some(page => page.name === 'Dashboard')) {
    steps.push({ id: 'dashboard', action: 'Open the dashboard', expected: 'The dashboard shows the persisted records', viewport: 'desktop' });
  }
  steps.push({ id: 'mobile', action: 'Repeat the primary workflow on a narrow viewport', expected: 'The layout fits and the primary action is reachable', viewport: 'mobile' });
  return steps;
}
