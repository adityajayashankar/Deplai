import { cp, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import type { StepHandler } from './browser-acceptance';

export const FIXTURE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/runtime-stack');
export const FIXTURE_CREDENTIALS = {
  admin: { email: 'admin@preview.local', password: 'admin-preview' },
  member: { email: 'member@preview.local', password: 'member-preview' },
} as const;

export async function copyFixture(target: string): Promise<void> {
  await cp(FIXTURE_ROOT, target, {
    recursive: true,
    filter: source => !source.split(path.sep).includes('node_modules') && !source.split(path.sep).includes('.next'),
  });
}

export async function readFixtureFiles(root = FIXTURE_ROOT): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.next') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files[path.relative(root, full).replace(/\\/g, '/')] = await readFile(full, 'utf8');
    }
  };
  await walk(root);
  return files;
}

async function freshSession(browser: Browser, origin: string, project: string, task: string): Promise<void> {
  const fresh = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  try {
    const next = await fresh.newPage();
    await next.goto(origin, { waitUntil: 'domcontentloaded' });
    await signIn(next, 'admin');
    await next.getByTestId('project-row').filter({ hasText: project }).waitFor();
    await next.getByText(task, { exact: true }).waitFor();
  } finally {
    await fresh.close();
  }
}

export function projectManagementAdapter(nonce: string): Record<string, StepHandler> {
  const project = `Project ${nonce}`;
  const alpha = `Task ${nonce} alpha`;
  const beta = `Task ${nonce} beta`;
  return {
    'auth-context': async ({ page }) => {
      await signIn(page, 'admin');
      await page.getByRole('heading', { name: 'Team projects' }).waitFor();
      await page.getByRole('navigation', { name: 'Primary' }).waitFor();
      return { ok: true, detail: 'Admin session is visible.' };
    },
    'create-projects': async ({ page }) => {
      await page.getByLabel('Project name').fill(project);
      await page.getByRole('button', { name: 'Create project' }).click();
      await page.getByTestId('project-row').filter({ hasText: project }).waitFor();
      return { ok: true, detail: 'Project was created.' };
    },
    'create-tasks': async ({ page }) => {
      await page.getByLabel('Task project').selectOption({ label: project });
      await page.getByLabel('Task title').fill(alpha);
      await page.getByRole('button', { name: 'Create task' }).click();
      await page.getByText(alpha, { exact: true }).waitFor();
      await page.getByLabel('Task title').fill(beta);
      await page.getByRole('button', { name: 'Create task' }).click();
      await page.getByText(beta, { exact: true }).waitFor();
      return { ok: true, detail: 'Two tasks were created.' };
    },
    'assign-tasks': async ({ page }) => {
      const row = page.getByTestId('task-row').filter({ hasText: alpha });
      await row.getByLabel('Assignee').selectOption(FIXTURE_CREDENTIALS.admin.email);
      await page.waitForFunction(title => {
        const match = [...document.querySelectorAll('[data-testid="task-row"]')].find(item => item.textContent?.includes(title));
        const select = match?.querySelector('select[id^="assignee-"]');
        return select instanceof HTMLSelectElement && select.value === 'admin@preview.local';
      }, alpha);
      return { ok: true, detail: 'Task was assigned.' };
    },
    'change-task-status': async ({ page }) => {
      const row = page.getByTestId('task-row').filter({ hasText: alpha });
      await row.getByLabel('Status').selectOption('done');
      await page.waitForFunction(title => {
        const match = [...document.querySelectorAll('[data-testid="task-row"]')].find(item => item.textContent?.includes(title));
        const select = match?.querySelector('select[id^="status-"]');
        return select instanceof HTMLSelectElement && select.value === 'done';
      }, alpha);
      return { ok: true, detail: 'Task status changed.' };
    },
    'filter-tasks': async ({ page }) => {
      await page.getByLabel('Status filter').selectOption('done');
      await page.getByText(alpha, { exact: true }).waitFor();
      await page.getByText(beta, { exact: true }).waitFor({ state: 'hidden' });
      await page.getByLabel('Status filter').selectOption('all');
      await page.getByText(beta, { exact: true }).waitFor();
      return { ok: true, detail: 'Status filter kept the matching task.' };
    },
    'view-simple-project-dashboard': async ({ page }) => compareDashboard(page),
    dashboard: async ({ page }) => compareDashboard(page),
    reload: async ({ page, browser, origin }) => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByTestId('project-row').filter({ hasText: project }).waitFor();
      await freshSession(browser, origin, project, alpha);
      return { ok: true, detail: 'Reload and a new session still show the saved project and task.' };
    },
    'fresh-context': async ({ browser, origin }) => {
      await freshSession(browser, origin, project, alpha);
      return { ok: true, detail: 'A new browser context still shows the saved project and task after sign-in.' };
    },
    'role-boundary': async ({ page, origin }) => {
      const result = await page.evaluate(async (input: { origin: string; email: string; password: string; nonce: string }) => {
        const login = await fetch(`${input.origin}/backend/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: input.email, password: input.password }),
        });
        if (!login.ok) return { ok: false, detail: `Member login returned ${login.status}.` };
        const member = await login.json() as { token?: string };
        if (!member.token) return { ok: false, detail: 'Member login did not return a token.' };
        const denied = await fetch(`${input.origin}/backend/projects`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${member.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `Denied ${input.nonce}` }),
        });
        if (denied.status !== 403) return { ok: false, detail: `Member create project returned ${denied.status}.` };
        const listed = await fetch(`${input.origin}/backend/projects`, { headers: { Authorization: `Bearer ${member.token}` } });
        const body = await listed.json() as { projects?: Array<{ id: number }> };
        const projectId = body.projects?.[0]?.id;
        if (!projectId) return { ok: false, detail: 'Member could not read the saved project.' };
        const created = await fetch(`${input.origin}/backend/tasks`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${member.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: projectId, title: `Member ${input.nonce}` }),
        });
        if (created.status !== 200) return { ok: false, detail: `Member create task returned ${created.status}.` };
        return { ok: true, detail: 'Member project creation was rejected with 403 and task creation was allowed.' };
      }, { origin, email: FIXTURE_CREDENTIALS.member.email, password: FIXTURE_CREDENTIALS.member.password, nonce });
      if (!result || typeof result.ok !== 'boolean') return { ok: false, detail: 'Authorization check did not return a result.' };
      return result;
    },
    mobile: async ({ page }) => {
      await page.getByRole('button', { name: 'Tasks' }).click();
      const viewport = page.viewportSize();
      const action = await page.getByRole('button', { name: 'Create task' }).boundingBox();
      const nav = await page.getByRole('navigation', { name: 'Primary' }).boundingBox();
      if (!viewport || !action || !nav) return { ok: false, detail: 'Mobile controls were not measurable.' };
      if (action.x < 0 || action.x + action.width > viewport.width + 1) return { ok: false, detail: 'Create task is outside the mobile viewport.' };
      if (nav.width > viewport.width + 1) return { ok: false, detail: 'Primary navigation is wider than the mobile viewport.' };
      await page.getByLabel('Status filter').selectOption('done');
      await page.getByText(alpha, { exact: true }).waitFor();
      return { ok: true, detail: 'Mobile navigation, filter, and primary action are usable.' };
    },
  };
}

async function signIn(page: Page, role: 'admin' | 'member'): Promise<void> {
  const account = FIXTURE_CREDENTIALS[role];
  const email = page.getByLabel('Email');
  const currentUser = page.getByTestId('current-user');
  if (!(await currentUser.isVisible())) {
    // The Next.js fixture can stream its sign-in form after DOMContentLoaded.
    // Waiting for it prevents a fresh context from skipping authentication.
    await email.waitFor({ state: 'visible' });
    await email.fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    const login = page.waitForResponse(response => new URL(response.url()).pathname === '/backend/login' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Sign in' }).click();
    const response = await login;
    if (response.status() !== 200) throw new Error(`${role} login returned HTTP ${response.status()}.`);
  }
  await currentUser.waitFor();
}

async function compareDashboard(page: Page): Promise<{ ok: boolean; detail: string }> {
  await page.getByRole('button', { name: 'Dashboard' }).click();
  // A dashboard navigation can use values already loaded by the client. Fetch the
  // endpoint from the page so it uses the fixture's sessionStorage bearer token,
  // instead of requiring a second navigation response that may not occur.
  const result = await page.evaluate(async () => {
    const token = sessionStorage.getItem('preview-token');
    if (!token) return { status: 401, data: null };
    const response = await fetch('/backend/dashboard', {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    return {
      status: response.status,
      data: response.ok ? await response.json() : null,
    };
  });
  if (!result.data) return { ok: false, detail: `Dashboard API returned HTTP ${result.status}.` };
  const data = result.data as { projects: number; tasks: number; done: number; assigned: number };
  try {
    await page.waitForFunction(`(expected) => {
      const text = (id) => document.querySelector('[data-testid="' + id + '"]')?.textContent ?? '';
      return text('dashboard-projects') === String(expected.projects)
        && text('dashboard-tasks') === String(expected.tasks)
        && text('dashboard-done') === String(expected.done)
        && text('dashboard-assigned') === String(expected.assigned);
    }`, data);
  } catch {
    return { ok: false, detail: 'Dashboard counts do not match the API.' };
  }
  return { ok: true, detail: 'Dashboard counts match the API.' };
}

export type RuntimeBrowser = Browser;
