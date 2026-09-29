import path from 'node:path';
import type { Browser, Locator, Page } from 'playwright';
import type { AppSpec, AppWorkflow } from './app-spec';
import type { AcceptanceStep } from './acceptance-plan';
import type { StepHandler } from './browser-acceptance';
import type { ArchitectureSpec } from './architecture-spec';
import type { OpenApiContract } from './contract-compiler';

export type SeedAccount = { id: string; identity: string; identityField: string; role: string; password: string };
export type LiveOperation = { path: string; method: string };

const FIXTURE_DIR = '/fixtures/runtime-stack';
const UI_SETTLE_MS = 10_000;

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
  const statusByEntity = Object.fromEntries(input.app.entities.map(entity => {
    const field = entity.fields.find(item => item.name === 'status' && item.enumValues?.length);
    return [entity.name.toLowerCase(), field?.enumValues?.find(value => value !== field.defaultValue && value === field.enumValues?.at(-1)) ?? field?.enumValues?.find(value => value !== field.defaultValue) ?? null];
  }));
  const context: AcceptanceMemory = { created: {}, accounts: input.accounts, nonce: input.nonce, live: input.live, statusByEntity };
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
  statusByEntity: Record<string, string | null>;
};

function handlerFor(step: AcceptanceStep, workflow: AppWorkflow | undefined, memory: AcceptanceMemory): StepHandler {
  if (step.id === 'auth-context') return ({ page }) => signInStep(page, memory);
  if (step.id === 'reload') return ({ page }) => reloadStep(page, memory);
  if (step.id === 'fresh-context') return ({ browser, origin }) => freshContextStep(browser, origin, memory);
  if (step.id === 'role-boundary') return ({ browser, origin }) => roleStep(browser, origin, memory);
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
  if (!account) return { ok: false, detail: 'The verifier did not provision a role account, so sign-in cannot be proven.' };
  await signIn(page, account);
  return { ok: true, detail: `Signed in as ${account.role}.` };
}

async function createStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  await openEntityView(page, singular);
  const count = /filter/.test(workflow.object) || workflow.object.endsWith('s') ? 2 : 1;
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = `${titleCase(singular)} ${memory.nonce}-${index + 1}`;
    await fillLabeled(page, singular, name);
    const parent = parentEntity(workflow.object, memory);
    if (parent) {
      const select = page.getByLabel(new RegExp(`${titleCase(singular)} ${parent}|^${parent}$`, 'i')).first();
      if (!(await visible(select))) throw new Error(`The rendered page has no ${parent} selector for ${singular}.`);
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
  await openEntityView(page, singular);
  const name = memory.created[singular]?.[0];
  const account = primaryAccount(memory.accounts);
  if (!name || !account) return { ok: false, detail: `Nothing was created to assign for ${workflow.label}.` };
  const row = rowFor(page, singular, name);
  await row.getByLabel(/assign/i).selectOption({ label: account.identity });
  await page.waitForFunction((input: { title: string; id: string }) => {
    const match = [...document.querySelectorAll('[data-testid="task-row"], li, tr')].find(item => item.textContent?.includes(input.title));
    return Boolean(match && [...match.querySelectorAll('select')].some(select => select instanceof HTMLSelectElement && select.value === input.id));
  }, { title: name, id: account.id });
  return { ok: true, detail: 'Assignment was saved through the form.' };
}

async function statusStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  await openEntityView(page, singular);
  const name = memory.created[singular]?.[0];
  if (!name) return { ok: false, detail: `Nothing was created to update for ${workflow.label}.` };
  const row = rowFor(page, singular, name);
  const status = row.getByLabel(/^status\b/i);
  if (!(await visible(status))) return { ok: false, detail: 'The rendered row has no status control.' };
  const target = memory.statusByEntity[singular];
  if (!target) return { ok: false, detail: `The ${singular} contract has no alternate status value.` };
  await status.selectOption(target);
  await page.waitForFunction((input: { title: string; value: string }) => {
    const match = [...document.querySelectorAll('[data-testid], li, tr')].find(item => item.textContent?.includes(input.title));
    return Boolean(match && [...match.querySelectorAll('select')].some(select => select instanceof HTMLSelectElement && select.value === input.value));
  }, { title: name, value: target });
  return { ok: true, detail: 'Status was saved through the form.' };
}

async function filterStep(page: Page, workflow: AppWorkflow, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const singular = singularOf(workflow.object);
  await openEntityView(page, singular);
  const names = memory.created[singular] ?? [];
  if (names.length < 2) return { ok: false, detail: `Filter needs two ${singular} records and the page created ${names.length}.` };
  const filter = page.getByLabel(/filter.*status|status.*filter|^filter$/i).first();
  if (!(await visible(filter))) return { ok: false, detail: 'The rendered page has no status filter.' };
  const target = memory.statusByEntity[singular];
  if (!target) return { ok: false, detail: `The ${singular} contract has no status filter value.` };
  const options = await filter.locator('option').evaluateAll(nodes => nodes.map(node => ({ value: (node as HTMLOptionElement).value, label: node.textContent?.trim() ?? '' })));
  if (!options.some(option => option.value === target || option.label.toLowerCase() === target.toLowerCase())) {
    return { ok: false, detail: `The status filter has no "${target}" option. Options: ${options.map(option => `${option.value || '""'} (${option.label})`).join(', ')}.` };
  }
  const everything = options.find(option => option.value === '' || /^all\b/i.test(option.value) || /^all\b/i.test(option.label));
  if (!everything) return { ok: false, detail: 'The status filter has no option that shows every status, such as an empty value or "All".' };
  await filter.selectOption(target);
  await recordLocator(page, singular, names[0]).waitFor();
  await recordLocator(page, singular, names[1]).waitFor({ state: 'hidden' });
  await filter.selectOption({ value: everything.value });
  await recordLocator(page, singular, names[1]).waitFor();
  return { ok: true, detail: 'The status filter kept the matching record and restored the rest.' };
}

async function dashboardStep(page: Page): Promise<{ ok: boolean; detail: string }> {
  await page.getByRole('button', { name: /^dashboard$/i }).click();
  const response = await page.request.get(new URL('/backend/dashboard', page.url()).toString());
  if (!response.ok()) return { ok: false, detail: `Dashboard API returned HTTP ${response.status()}.` };
  const data = await response.json() as Record<string, unknown>;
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
  if (account) {
    const identity = page.getByLabel(new RegExp(`^${account.identityField}$`, 'i'));
    await visible(identity.or(page.getByRole('navigation')));
    if (await identity.first().isVisible()) await signIn(page, account);
  }
  for (const record of records) {
    await openEntityView(page, record.singular);
    await recordLocator(page, record.singular, record.name).waitFor();
  }
  return { ok: true, detail: 'Reload still shows the saved records.' };
}

async function freshContextStep(browser: Browser, origin: string, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const records = Object.entries(memory.created).flatMap(([singular, names]) => names.map(name => ({ singular, name })));
  if (!records.length) return { ok: false, detail: 'Fresh-context persistence has no created record to check.' };
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const account = primaryAccount(memory.accounts);
    if (account) await signIn(page, account);
    for (const record of records) {
      await openEntityView(page, record.singular);
      await recordLocator(page, record.singular, record.name).waitFor();
    }
    return { ok: true, detail: 'A fresh browser context loaded persisted records.' };
  } finally { await context.close(); }
}

async function roleStep(browser: Browser, origin: string, memory: AcceptanceMemory): Promise<{ ok: boolean; detail: string }> {
  const accounts = [...new Map(memory.accounts.map(account => [account.role, account])).values()];
  if (accounts.length < 2) return { ok: false, detail: 'Role authorization needs two distinct provisioned principals.' };
  for (const account of accounts) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await signIn(page, account);
      const loggedOut = await page.request.post(`${origin}/backend/auth/logout`);
      if (loggedOut.status() !== 204) return { ok: false, detail: `${account.role} logout returned HTTP ${loggedOut.status()}.` };
      const revoked = await page.request.get(`${origin}/backend/auth/me`);
      if (revoked.status() !== 401) return { ok: false, detail: `${account.role} session remained valid after logout.` };
    } finally { await context.close(); }
  }
  const protectedRead = memory.live.find(item => item.method === 'get' && !item.path.includes('{') && !/health|login|sign-?in|token/i.test(item.path));
  if (!protectedRead) return { ok: false, detail: 'The live API has no unparameterized protected read for an unknown-principal check.' };
  const response = await fetch(`${origin}/backend${protectedRead.path}`, { headers: { Authorization: 'Bearer invalid-verification-identity', 'X-User-Id': 'invalid-verification-identity' } });
  if (response.status !== 401 && response.status !== 403) return { ok: false, detail: `Unknown principal received HTTP ${response.status} on ${protectedRead.path}.` };
  const forged = await fetch(`${origin}/backend${protectedRead.path}?x_user_id=${accounts[0].id}`, { headers: { 'X-User-Id': accounts[0].id } });
  if (forged.status !== 401 && forged.status !== 403) return { ok: false, detail: `A caller-chosen persisted user ID received HTTP ${forged.status} without a session.` };
  return { ok: true, detail: `${accounts.length} roles authenticated; unknown and caller-chosen identities were denied.` };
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

/** Waits for UI that renders after a fetch, such as a sign-in form shown once session restore settles. */
async function visible(locator: Locator, timeout = UI_SETTLE_MS): Promise<boolean> {
  return locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);
}

async function signIn(page: Page, account: SeedAccount): Promise<void> {
  const identity = page.getByLabel(new RegExp(`^${account.identityField}$`, 'i'));
  if (!(await visible(identity))) throw new Error(`The generated application has no labeled ${account.identityField} sign-in form.`);
  await identity.fill(account.identity);
  await page.getByLabel(/^password$/i).fill(account.password);
  const login = page.waitForResponse(response => new URL(response.url()).pathname === '/backend/auth/login' && response.request().method() === 'POST');
  await page.getByRole('button', { name: /sign in|log in/i }).click();
  const loginResponse = await login;
  if (loginResponse.status() !== 200) throw new Error(`The ${account.role} login returned HTTP ${loginResponse.status()}.`);
  await identity.waitFor({ state: 'hidden' });
  await page.getByRole('navigation').or(page.getByRole('button', { name: /create|dashboard/i })).first().waitFor();
  const principalResponse = await page.request.get(new URL('/backend/auth/me', page.url()).toString());
  if (principalResponse.status() !== 200) throw new Error(`The ${account.role} session did not authenticate /auth/me.`);
  const principal = await principalResponse.json() as Record<string, unknown>;
  if (String(principal.id) !== account.id || principal.role !== account.role || principal[account.identityField] !== account.identity) {
    throw new Error(`The ${account.role} session resolved to the wrong persisted principal.`);
  }
}

async function fillLabeled(page: Page, singular: string, value: string): Promise<void> {
  const title = titleCase(singular);
  const labels = [`${title} name`, `${title} title`, title];
  await visible(labels.map(label => page.getByLabel(label, { exact: true })).reduce((all, next) => all.or(next)));
  for (const label of labels) {
    const field = page.getByLabel(label, { exact: true });
    if (await field.count()) {
      await field.fill(value);
      return;
    }
  }
  throw new Error(`The rendered page has no labeled field for ${title}.`);
}

async function openEntityView(page: Page, singular: string): Promise<void> {
  const plural = singular.endsWith('s') ? singular : singular.endsWith('y') ? `${singular.slice(0, -1)}ies` : `${singular}s`;
  const tab = page.getByRole('button', { name: new RegExp(`^${plural}$`, 'i') });
  if (await tab.count()) await tab.click();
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
  return accounts[0] ?? null;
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
