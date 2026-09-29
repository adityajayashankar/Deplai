import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AppSpec } from './app-spec';
import { compileProductionHandlers, type SeedAccount } from './production-acceptance';

const account: SeedAccount = { id: '7', identity: 'verifier-admin', identityField: 'name', role: 'admin', password: 'pw' };

function page(formDelayMs: number | null): string {
  const form = formDelayMs === null
    ? ''
    : `setTimeout(() => {
        document.body.innerHTML = '<form id="f"><label for="n">Name</label><input id="n"><label for="p">Password</label><input id="p" type="password"><button>Sign in</button></form>';
        document.getElementById('f').addEventListener('submit', async (event) => {
          event.preventDefault();
          await fetch('/backend/auth/login', { method: 'POST', credentials: 'include' });
          document.body.innerHTML = '<nav><button>Dashboard</button></nav>';
        });
      }, ${formDelayMs});`;
  return `<!doctype html><html><body><p>Loading…</p><script>${form}</script></body></html>`;
}

async function serve(html: string): Promise<{ origin: string; server: Server }> {
  const server = createServer((request, response) => {
    if (request.url === '/backend/auth/login') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
      return;
    }
    if (request.url === '/backend/auth/me') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: 7, name: account.identity, role: account.role }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(html);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

function taskPage(options: string): string {
  return `<!doctype html><html><body>
    <label for="t">Task name</label><input id="t"><button id="c">Create task</button>
    <label for="s">Status filter</label><select id="s">${options}</select><ul id="l"></ul>
    <script>
      const tasks = [];
      let filter = '';
      const render = () => {
        document.getElementById('l').innerHTML = tasks.filter(t => !filter || filter === 'all' || t.status === filter).map(t => '<li data-testid="task-row">' + t.name + '</li>').join('');
      };
      document.getElementById('c').addEventListener('click', () => {
        tasks.push({ name: document.getElementById('t').value, status: tasks.length ? 'todo' : 'done' });
        render();
      });
      document.getElementById('s').addEventListener('change', event => { filter = event.target.value; render(); });
    </script></body></html>`;
}

test('the status filter resets through whatever option shows every status, and a missing option is named', { timeout: 90_000 }, async () => {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return; }
  const browser = await chromium.launch({ headless: true }).catch(() => null);
  if (!browser) return;
  const app = {
    entities: [{ name: 'Task', fields: [{ name: 'status', enumValues: ['todo', 'in_progress', 'done'], defaultValue: 'todo' }] }],
    workflows: [{ id: 'create-tasks', verb: 'create', object: 'tasks' }, { id: 'filter-tasks', verb: 'filter', object: 'tasks' }],
    auth: { required: false },
    acceptanceCriteria: [],
  } as unknown as AppSpec;
  const statuses = '<option value="todo">todo</option><option value="in_progress">in progress</option><option value="done">Done</option>';
  const cases = [
    { options: `<option value="">All statuses</option>${statuses}`, ok: true, detail: /restored the rest/ },
    { options: `<option value="all">All</option>${statuses}`, ok: true, detail: /restored the rest/ },
    { options: statuses, ok: false, detail: /no option that shows every status/ },
    { options: '<option value="">All</option><option value="todo">todo</option>', ok: false, detail: /no "done" option/ },
  ];
  try {
    for (const item of cases) {
      const { origin, server } = await serve(taskPage(item.options));
      const context = await browser.newContext();
      const handlers = compileProductionHandlers({ app, plan: [{ id: 'create-tasks', action: 'Create', expected: 'Created', viewport: 'desktop' }, { id: 'filter-tasks', action: 'Filter', expected: 'Filtered', viewport: 'desktop' }], accounts: [], live: [], nonce: 'n2' });
      try {
        const tab = await context.newPage();
        await tab.goto(origin, { waitUntil: 'domcontentloaded' });
        const created = await handlers['create-tasks']({ page: tab, browser, origin, stepId: 'create-tasks' });
        assert.equal(created.ok, true, created.detail);
        const result: { ok: boolean; detail: string } = await handlers['filter-tasks']({ page: tab, browser, origin, stepId: 'filter-tasks' }).catch((error: Error) => ({ ok: false, detail: error.message }));
        assert.equal(result.ok, item.ok, result.detail);
        assert.match(result.detail, item.detail);
      } finally {
        await context.close();
        server.close();
      }
    }
  } finally { await browser.close(); }
});

test('sign-in waits for a form that renders after session restore, and a page without one still fails', { timeout: 90_000 }, async () => {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return; }
  const browser = await chromium.launch({ headless: true }).catch(() => null);
  if (!browser) return;
  const app = { entities: [], workflows: [], auth: { required: true }, acceptanceCriteria: [] } as unknown as AppSpec;
  const handlers = compileProductionHandlers({ app, plan: [{ id: 'auth-context', action: 'Sign in', expected: 'Signed in', viewport: 'desktop' }], accounts: [account], live: [], nonce: 'n1' });
  try {
    for (const [delay, ok] of [[800, true], [null, false]] as const) {
      const { origin, server } = await serve(page(delay));
      const context = await browser.newContext();
      try {
        const tab = await context.newPage();
        await tab.goto(origin, { waitUntil: 'domcontentloaded' });
        const result: { ok: boolean; detail: string } = await handlers['auth-context']({ page: tab, browser, origin, stepId: 'auth-context' }).catch((error: Error) => ({ ok: false, detail: error.message }));
        assert.equal(result.ok, ok, result.detail);
        if (!ok) assert.match(result.detail, /no labeled name sign-in form/);
      } finally {
        await context.close();
        server.close();
      }
    }
  } finally { await browser.close(); }
});
