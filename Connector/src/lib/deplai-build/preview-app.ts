import { randomUUID } from 'node:crypto';
import type { DesignPage, DesignSystem } from './design-director';

export type PreviewModel = { purpose: string; navigation: string; pages: Array<{ route: string; title: string; purpose: string; action: string; empty: string; error: string }>; tables: string[]; kpis: string[]; dataUrl: string };
export type PreviewBinding = { buildSpecId: string; buildSpecVersion: number; executionId: string; interviewId: string; conversationId: string };
type Row = { id: string; name: string; organization_id: string };
type Session = { userId: string; model: PreviewModel; rows: Row[]; createdAt: number; document?: string; binding?: PreviewBinding };

const sessions = new Map<string, Session>();

export function openPreview(userId: string, input: { purpose: string; system: DesignSystem; pages: DesignPage[]; tables: string[]; kpis: string[] }) {
  const id = randomUUID();
  const model: PreviewModel = {
    purpose: input.purpose,
    navigation: input.system.navigation,
    pages: input.pages.slice(0, 8).map(page => ({ route: page.route, title: page.purpose, purpose: page.purpose, action: page.primary_action, empty: page.empty, error: page.error })),
    tables: input.tables.slice(0, 12),
    kpis: input.kpis.slice(0, 8),
    dataUrl: `/api/build/preview/${id}/data`,
  };
  remember({ userId, model, rows: [], createdAt: Date.now() }, id);
  return { id, url: `/api/build/preview/${id}`, model };
}

export function servePreview(userId: string, document: string, kpis: string[], binding?: PreviewBinding) {
  const id = randomUUID();
  const model: PreviewModel = { purpose: '', navigation: '', pages: [], tables: [], kpis, dataUrl: `/api/build/preview/${id}/data` };
  remember({ userId, model, rows: [], createdAt: Date.now(), document, binding }, id);
  return { id, url: `/api/build/preview/${id}` };
}

export function restorePreviewSession(id: string, userId: string, document: string, binding: PreviewBinding) {
  if (!/^[0-9a-f-]{36}$/i.test(id) || !document.trim()) return false;
  const existing = sessions.get(id);
  if (existing && existing.userId !== userId) return false;
  if (existing?.document && existing.binding) return true;
  const model: PreviewModel = { purpose: '', navigation: '', pages: [], tables: [], kpis: [], dataUrl: `/api/build/preview/${id}/data` };
  remember({ userId, model, rows: existing?.rows ?? [], createdAt: existing?.createdAt ?? Date.now(), document, binding: existing?.binding ?? binding }, id);
  return true;
}

export function previewBinding(id: string, userId: string): PreviewBinding | null {
  const session = sessions.get(id);
  if (!session || session.userId !== userId || !session.binding) return null;
  return { ...session.binding };
}

export function previewIsCurrent(id: string, userId: string, expected: PreviewBinding) {
  const binding = previewBinding(id, userId);
  return Boolean(binding && binding.buildSpecId === expected.buildSpecId && binding.buildSpecVersion === expected.buildSpecVersion && binding.executionId === expected.executionId && binding.interviewId === expected.interviewId && binding.conversationId === expected.conversationId);
}

export function replacePreviewExecution(id: string, userId: string) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId || !session.binding) return false;
  session.binding = { ...session.binding, executionId: randomUUID() };
  return true;
}

export function revokePreview(id: string, userId: string) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId) return false;
  sessions.delete(id);
  return true;
}

export function listPreviewIds(userId: string) {
  return [...sessions.entries()].filter(([, session]) => session.userId === userId).map(([id]) => id);
}

export function attachPreviewDocument(id: string, userId: string, document: string) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId) return false;
  session.document = document;
  return true;
}

export function previewDocument(id: string, userId: string) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId) return null;
  if (session.document) return session.document;
  const payload = JSON.stringify(session.model).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Preview</title><style>body{margin:0;font-family:Georgia,serif;background:#f6f2e9;color:#161616}header,main{padding:24px}nav{display:flex;gap:12px;flex-wrap:wrap}a{color:#161616}form,ul,section{margin-top:16px}input,button{font:inherit;padding:8px;border:2px solid #161616;background:#fff}button{background:#161616;color:#fff}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #161616;text-align:left;padding:8px}</style></head><body><header><p id="nav"></p><h1 id="title"></h1></header><main id="app"></main><script id="model" type="application/json">${payload}</script><script>${client}</script></body></html>`;
}

export function readPreview(id: string, userId: string) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId) return null;
  return { rows: session.rows.map(row => ({ ...row })), kpis: session.model.kpis.map(name => ({ name, value: session.rows.length, status: session.rows.length ? 'measured' : 'unavailable' })) };
}

export function writePreview(id: string, userId: string, name: string) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId) return null;
  const clean = name.trim();
  if (clean.length < 1 || clean.length > 80) throw new Error('Enter a name for this preview record.');
  const row = { id: randomUUID(), name: clean, organization_id: 'preview-org' };
  session.rows.push(row);
  return row;
}

function remember(session: Session, id: string) {
  sessions.set(id, session);
  if (sessions.size <= 40) return;
  const oldest = [...sessions.entries()].sort((left, right) => left[1].createdAt - right[1].createdAt)[0];
  if (oldest) sessions.delete(oldest[0]);
}

const client = `const model = JSON.parse(document.getElementById('model').textContent);
const app = document.getElementById('app');
document.getElementById('title').textContent = model.purpose;
const nav = document.getElementById('nav');
for (const page of model.pages) { const link = document.createElement('a'); link.href = '#' + page.route; link.textContent = page.title; nav.appendChild(link); }
async function draw() {
  const route = location.hash.replace('#', '') || model.pages[0].route;
  const page = model.pages.find(item => item.route === route) || model.pages[0];
  app.replaceChildren();
  const purpose = document.createElement('p'); purpose.textContent = page.purpose; app.append(purpose);
  const data = await fetch(model.dataUrl).then(response => response.json());
  const list = document.createElement('ul');
  if (!data.rows.length) { const empty = document.createElement('p'); empty.textContent = page.empty; app.append(empty); }
  for (const row of data.rows) { const item = document.createElement('li'); item.textContent = row.name; list.append(item); }
  app.append(list);
  const form = document.createElement('form');
  const label = document.createElement('label'); label.textContent = page.action;
  const input = document.createElement('input'); input.name = 'name'; input.required = true;
  const button = document.createElement('button'); button.type = 'submit'; button.textContent = page.action;
  label.append(input); form.append(label, button); app.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const response = await fetch(model.dataUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: input.value }) });
    if (!response.ok) { const error = document.createElement('p'); error.textContent = page.error; app.append(error); return; }
    input.value = ''; await draw();
  });
  const kpis = document.createElement('section');
  for (const kpi of data.kpis) { const line = document.createElement('p'); line.textContent = kpi.status === 'measured' ? kpi.name + ': ' + kpi.value : kpi.name + ': no application data'; kpis.append(line); }
  app.append(kpis);
}
window.addEventListener('hashchange', () => { void draw(); });
void draw();`;
