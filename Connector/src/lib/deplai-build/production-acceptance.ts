import path from 'node:path';
import type { Page } from 'playwright';
import type { AppSpec, AppWorkflow } from './app-spec';
import type { AcceptanceStep } from './acceptance-plan';
import type { StepHandler } from './browser-acceptance';
import type { ArchitectureSpec } from './architecture-spec';
import type { OpenApiContract } from './contract-compiler';

export type SeedAccount = { email: string; role: string; password: string };
export type LiveOperation = { path: string; method: string };

const FIXTURE_DIR = '/fixtures/runtime-stack';

export function isRuntimeFixtureDirectory(root: string): boolean {
  const normalized = path.resolve(root).replace(/\\/g, '/').toLowerCase();
  return normalized.endsWith(FIXTURE_DIR);
}

export function runtimePreconditions(files: Record<string, string>, architecture: ArchitectureSpec): string[] {
  const gaps: string[] = [];
  const has = (relative: string) => Object.prototype.hasOwnProperty.call(files, relative) && files[relative].trim().length > 0;
  if (architecture.database.value === 'postgres') {
    const migration = Object.keys(files).some(item => item.startsWith('database/migrations/') && item.endsWith('.sql'));
    if (!has('database/schema.sql') && !migration) gaps.push('database/schema.sql');
  }
  if (architecture.backend.value === 'fastapi') {
    if (!has('apps/api/main.py')) gaps.push('apps/api/main.py');
    if (!has('apps/api/requirements.txt')) gaps.push('apps/api/requirements.txt');
  }
  if (architecture.frontend.value === 'nextjs') {
    if (!has('apps/web/package.json')) gaps.push('apps/web/package.json');
    const entry = has('apps/web/app/page.tsx') || has('apps/web/app/layout.tsx') || has('apps/web/page.tsx');
    if (!entry) gaps.push('apps/web/app/page.tsx');
  }
  return gaps;
}

export function parseSeedAccounts(sql: string): SeedAccount[] {
  const match = /insert\s+into\s+users\s*\(([^)]+)\)\s*values\s*([\s\S]*?);/i.exec(sql);
  if (!match) return [];
  const columns = match[1].split(',').map(item => item.trim().replace(/"/g, '').toLowerCase());
  const emailAt = columns.indexOf('email');
  const roleAt = columns.indexOf('role');
  const passwordAt = columns.indexOf('password');
  if (emailAt < 0 || roleAt < 0 || passwordAt < 0) return [];
  const accounts: SeedAccount[] = [];
  for (const tuple of match[2].matchAll(/\(([^)]*)\)/g)) {
    const values = [...tuple[1].matchAll(/'([^']*)'/g)].map(item => item[1]);
    const email = values[emailAt];
    const role = values[roleAt];
    const password = values[passwordAt];
    if (email && role && password) accounts.push({ email, role, password });
  }
  return accounts;
}

export function normalizeApiPath(value: string): string {
  return value
    .replace(/\{[^}]+\}/g, '{id}')
    .replace(/\/assignment\b/g, '/assign')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function openApiOperations(contract: OpenApiContract | { paths?: Record<string, Record<string, unknown>> }): LiveOperation[] {
  const operations: LiveOperation[] = [];
  for (const [route, methods] of Object.entries(contract.paths ?? {})) {
    if (!methods || typeof methods !== 'object') continue;
    for (const method of Object.keys(methods)) {
      if (method.startsWith('x-') || method === 'parameters') continue;
      operations.push({ path: route, method: method.toLowerCase() });
    }
  }
  return operations;
}

export function openApiMaterialGaps(contract: OpenApiContract, live: LiveOperation[]): string[] {
  const gaps: string[] = [];
  for (const operation of openApiOperations(contract)) {
    if (operation.path === '/health') continue;
    if (!live.some(item => operationsMatch(operation, item))) gaps.push(`${operation.method.toUpperCase()} ${operation.path}`);
  }
  return gaps;
}

export function frontendApiGaps(source: string, live: LiveOperation[]): string[] {
  const gaps: string[] = [];
  for (const route of frontendPaths(source)) {
    if (route === '/health') continue;
    const normalized = normalizeApiPath(route);
    if (!live.some(item => normalizeApiPath(item.path) === normalized)) gaps.push(route);
  }
  return gaps;
}

export function compileProductionHandlers(input: {
  app: AppSpec;
  plan: AcceptanceStep[];
  accounts: SeedAccount[];
  live: LiveOperation[];
  nonce: string;
}): Record<string, StepHandler> {
  const context: AcceptanceMemory = { created: {}, accounts: input.accounts, nonce: input.nonce, live: input.live };
  const handlers: Record<string, StepHandler> = {};
  for (const step of input.plan) {
    const workflow = input.app.workflows.find(item => item.id === step.id);
    handlers[step.id] = handlerFor(step, workflow, context);
  }
  return handlers;
}

type AcceptanceMemory = {
  created: Record<string, string[]>;
  accounts: SeedAccount[];
  nonce: string;
  live: LiveOperation[];
};

function handlerFor(step: AcceptanceStep, workflow: AppWorkflow | undefined, memory: AcceptanceMemory): StepHandler {
  if (step.id === 'auth-context') return ({ page }) => signInStep(page, memory);
  if (step.id === 'reload') return ({ page }) => reloadStep(page, memory);
  if (step.id === 'role-boundary') return ({ page, origin }) => roleStep(page, origin, memory);
  if (step.id === 'mobile') return ({ page }) => mobileStep(page);
  if (step.id === 'dashboard' || workflow?.verb === 'view' || /dashboard/.test(step.id)) return ({ page }) => dashboardStep(page);
  if (workflow?.verb === 'create') return ({ page }) => createStep(page, workflow, memory);
  if (workflow?.verb === 'assign') return ({ page }) => assignStep(page, workflow, memory);
  if (workflow?.verb === 'change' || workflow?.verb === 'update') return ({ page }) => statusStep(page, workflow, memory);
  if (workflow?.verb === 'filter') return ({ page }) => filterStep(page, workflow, memory);
  return async () => ({ ok: false, detail: `Acceptance step ${step.id} has no executable action in the specification.` });
}

async function signInStep(page: Page, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const account = primaryAccount(memory.accounts);
  if (!account) return { ok: false, detail: 'The generated schema does not seed a role account, so sign-in cannot be proven.' };
  await signIn(page, account);
  return { ok: true, detail: `Signed in as ${account.role}.` };
}

async function createStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  const count = /filter/.test(workflow.object) || workflow.object.endsWith('s') ? 2 : 1;
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = `${titleCase(singular)} ${memory.nonce}-${index + 1}`;
    await fillLabeled(page, singular, name);
    const parent = parentEntity(workflow.object, memory);
    if (parent) {
      const select = page.getByLabel(new RegExp(`${titleCase(singular)} ${parent}|^${parent}$`, 'i')).first();
      if (!(await select.count())) throw new Error(`The rendered page has no ${parent} selector for ${singular}.`);
      await select.selectOption({ label: memory.created[parent][0] });
    }
    await page.getByRole('button', { name: new RegExp(`^create ${singular}$`, 'i') }).click();
    await recordLocator(page, singular, name).waitFor();
    names.push(name);
  }
  memory.created[singular] = names;
  return { ok: true, detail: `Created ${names.length} ${singular} record${names.length === 1 ? '' : 's'}.` };
}

async function assignStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  const name = memory.created[singular]?.[0];
  const account = primaryAccount(memory.accounts);
  if (!name || !account) return { ok: false, detail: `Nothing was created to assign for ${workflow.label}.` };
  const row = rowFor(page, singular, name);
  await row.getByLabel(/assign/i).selectOption(account.email);
  await page.waitForFunction((input: { title: string; email: string }) => {
    const match = [...document.querySelectorAll('[data-testid="task-row"], li, tr')].find(item => item.textContent?.includes(input.title));
    return Boolean(match && [...match.querySelectorAll('select')].some(select => select instanceof HTMLSelectElement && select.value === input.email));
  }, { title: name, email: account.email });
  return { ok: true, detail: 'Assignment was saved through the form.' };
}

async function statusStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  const name = memory.created[singular]?.[0];
  if (!name) return { ok: false, detail: `Nothing was created to update for ${workflow.label}.` };
  const row = rowFor(page, singular, name);
  const status = row.getByLabel(/^status$/i);
  if (!(await status.count())) return { ok: false, detail: 'The rendered row has no status control.' };
  await status.selectOption('done');
  await page.waitForFunction((title: string) => {
    const match = [...document.querySelectorAll('[data-testid="task-row"], li, tr')].find(item => item.textContent?.includes(title));
    return Boolean(match && [...match.querySelectorAll('select')].some(select => select instanceof HTMLSelectElement && select.value === 'done'));
  }, name);
  return { ok: true, detail: 'Status was saved through the form.' };
}

async function filterStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  const names = memory.created[singular] ?? [];
  if (names.length < 2) return { ok: false, detail: `Filter needs two ${singular} records and the page created ${names.length}.` };
  const filter = page.getByLabel(/status filter|^filter$/i).first();
  if (!(await filter.count())) return { ok: false, detail: 'The rendered page has no status filter.' };
  await filter.selectOption('done');
  await recordLocator(page, singular, names[0]).waitFor();
  await recordLocator(page, singular, names[1]).waitFor({ state: 'hidden' });
  await filter.selectOption('all');
  await recordLocator(page, singular, names[1]).waitFor();
  return { ok: true, detail: 'The status filter kept the matching record and restored the rest.' };
}

async function dashboardStep(page: Page): Promise<{ ok: boolean; detail: string }> {
  const pending = page.waitForResponse(response => /\/dashboard(?:\?|$)/.test(new URL(response.url()).pathname) && response.request().method() === 'GET' && response.ok());
  await page.getByRole('button', { name: /^dashboard$/i }).click();
  const data = await (await pending).json() as Record<string, unknown>;
  const keys = Object.keys(data).filter(key => typeof data[key] === 'number');
  if (!keys.length) return { ok: false, detail: 'The dashboard API did not return numeric counts.' };
  const expected: Record<string, number> = {};
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'number') expected[key] = value;
  }
  try {
    await page.waitForFunction((counts: Record<string, number>) => {
      return Object.keys(counts).every(key => document.querySelector(`[data-testid="dashboard-${key}"]`)?.textContent === String(counts[key]));
    }, expected);
  } catch {
    return { ok: false, detail: 'Dashboard counts do not match the API response.' };
  }
  return { ok: true, detail: 'Dashboard counts match the API.' };
}

async function reloadStep(page: Page, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const records = Object.entries(memory.created).flatMap(([singular, names]) => names.map(name => ({ singular, name })));
  if (!records.length) return { ok: false, detail: 'Reload has no created record to check.' };
  await page.reload({ waitUntil: 'domcontentloaded' });
  const account = primaryAccount(memory.accounts);
  if (account && await page.getByLabel(/^email$/i).count()) await signIn(page, account);
  for (const record of records) await recordLocator(page, record.singular, record.name).waitFor();
  return { ok: true, detail: 'Reload still shows the saved records.' };
}

async function roleStep(page: Page, origin: string, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const admin = primaryAccount(memory.accounts);
  const member = memory.accounts.find(account => account !== admin && account.role !== admin?.role);
  if (!admin || !member) return { ok: false, detail: 'Role authorization needs two seeded accounts.' };
  const posts = memory.live.filter(item => item.method === 'post' && !item.path.includes('{') && !/login|sign-?in|token/i.test(item.path));
  if (!posts.length) return { ok: false, detail: 'The live API has no write operation to test authorization.' };
  const result = await page.evaluate(async (input: { origin: string; email: string; password: string; nonce: string; paths: string[] }) => {
    const login = await fetch(`${input.origin}/backend/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: input.email, password: input.password }),
    });
    if (!login.ok) return { ok: false, detail: `Member login returned ${login.status}.` };
    const body = await login.json() as { token?: string };
    if (!body.token) return { ok: false, detail: 'Member login did not return a token.' };
    const denied: string[] = [];
    for (const route of input.paths) {
      const concrete = route.replace(/\{[^}]+\}/g, '1');
      const response = await fetch(`${input.origin}/backend${concrete.startsWith('/') ? concrete : `/${concrete}`}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Denied ${input.nonce}`, title: `Denied ${input.nonce}`, project_id: 1, assignee: input.email, status: 'done' }),
      });
      if (response.status === 403) denied.push(`${route} ${response.status}`);
    }
    if (!denied.length) return { ok: false, detail: 'Member writes were not rejected by the server.' };
    return { ok: true, detail: `Server rejected ${denied[0]}.` };
  }, { origin, email: member.email, password: member.password, nonce: memory.nonce, paths: posts.map(item => item.path) });
  if (!result || typeof result.ok !== 'boolean') return { ok: false, detail: 'Authorization check did not return a result.' };
  return result;
}

async function mobileStep(page: Page): Promise<{ ok: boolean; detail: string }> {
  const tasks = page.getByRole('button', { name: /^tasks$/i });
  if (await tasks.count()) await tasks.click();
  const viewport = page.viewportSize();
  const action = await page.getByRole('button', { name: /^create /i }).first().boundingBox();
  if (!viewport || !action) return { ok: false, detail: 'Mobile primary action was not measurable.' };
  if (action.x < 0 || action.x + action.width > viewport.width + 1) return { ok: false, detail: 'The primary action is outside the mobile viewport.' };
  return { ok: true, detail: 'The primary action fits the mobile viewport.' };
}

async function signIn(page: Page, account: SeedAccount): Promise<void> {
  const email = page.getByLabel(/^email$/i);
  if (await email.count()) {
    await email.fill(account.email);
    await page.getByLabel(/^password$/i).fill(account.password);
    await page.getByRole('button', { name: /sign in|log in/i }).click();
    await email.waitFor({ state: 'hidden' });
  }
  await page.getByRole('navigation').or(page.getByRole('button', { name: /create|dashboard/i })).first().waitFor();
}

async function fillLabeled(page: Page, singular: string, value: string): Promise<void> {
  const title = titleCase(singular);
  for (const label of [`${title} name`, `${title} title`, title]) {
    const field = page.getByLabel(label, { exact: true });
    if (await field.count()) {
      await field.fill(value);
      return;
    }
  }
  throw new Error(`The rendered page has no labeled field for ${title}.`);
}

function recordLocator(page: Page, singular: string, name: string) {
  return page.getByTestId(`${singular}-row`).filter({ hasText: name }).or(page.locator('li, tr, [role="row"]').filter({ hasText: name })).first();
}

function rowFor(page: Page, singular: string, name: string) {
  return recordLocator(page, singular, name);
}

function parentEntity(object: string, memory: AcceptanceMemory): string | null {
  const singular = singularOf(object);
  for (const name of Object.keys(memory.created)) {
    if (name !== singular && memory.created[name].length) return name;
  }
  return null;
}

function primaryAccount(accounts: SeedAccount[]): SeedAccount | null {
  return accounts.find(account => account.role === 'admin') ?? accounts[0] ?? null;
}

function singularOf(object: string): string {
  const cleaned = object.replace(/\b(status|dashboard|simple|project)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const noun = cleaned.split(' ').filter(Boolean).pop() || object.split(' ').filter(Boolean)[0] || 'record';
  if (noun.endsWith('ies')) return `${noun.slice(0, -3)}y`;
  if (noun.endsWith('ses')) return noun.slice(0, -2);
  if (noun.endsWith('s') && !noun.endsWith('ss')) return noun.slice(0, -1);
  return noun;
}

function titleCase(value: string): string {
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}

function operationsMatch(contract: LiveOperation, live: LiveOperation): boolean {
  if (normalizeApiPath(contract.path) === normalizeApiPath(live.path) && contract.method === live.method) return true;
  if (contract.method === 'patch' && live.method === 'post' && normalizeApiPath(live.path) === `${normalizeApiPath(contract.path)}/status`) return true;
  return false;
}

function frontendPaths(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(/['"`](\/(?:backend\/)?[A-Za-z][^'"`\s]*)['"`]/g)) {
    let route = match[1].replace(/\/\$\{[^}]+\}/g, '/{id}');
    const interpolated = route.indexOf('${');
    if (interpolated >= 0) route = route.slice(0, interpolated);
    route = route.replace(/^\/backend(?=\/)/, '').split('?')[0].replace(/\/+$/, '');
    if (route.startsWith('/') && route !== '/' && route !== '/backend') found.add(route);
  }
  return [...found];
}
