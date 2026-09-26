import type { ProductDecision } from './product-interview';
import type { classifyRequest } from './product-analyst';

type Kind = ReturnType<typeof classifyRequest>;
type Screen = { id: string; label: string; headline: string; lede: string; emptyTitle: string; emptyBody: string; fieldLabel: string; placeholder: string; submit: string; mode: 'collect' | 'dashboard' | 'note' };

export type FreshApp = { name: string; summary: string; screens: Screen[]; kpiLabel: string };

export function composeApp(kind: Kind, decisions: ProductDecision[]): FreshApp {
  const byPrompt = (fragment: string) => decisions.find(item => item.question.includes(fragment));
  if (kind === 'hosting') return hostingOffer();
  if (kind === 'marketing') return studio(byPrompt('visitor')?.choiceId ?? 'attend', byPrompt('show first')?.choiceId ?? 'classes');
  if (kind === 'booking') return bookings(byPrompt('being booked')?.choiceId ?? 'appointment', byPrompt('same time')?.choiceId ?? 'block');
  const tracked = byPrompt('keep track');
  if (!tracked) return unspecified(decisions);
  const record = tracked.choiceId || 'clients';
  const audience = byPrompt('first day')?.choiceId ?? 'admin';
  const home = byPrompt('first screen')?.choiceId ?? 'list';
  const visibility = byPrompt('see a record')?.choiceId ?? 'organization';
  const noun = record === 'deals' ? 'deal' : record === 'tasks' ? 'task' : record === 'custom' ? cleanNoun(byPrompt('keep track')?.answer ?? 'record') : 'client';
  const plural = noun.endsWith('s') ? noun : `${noun}s`;
  const title = plural[0].toUpperCase() + plural.slice(1);
  const seen = visibility === 'owner' ? 'Only you can see what you add.' : visibility === 'custom' ? (byPrompt('see a record')?.answer ?? 'People in your organization can see these.') : 'People in your organization can see these. Nobody outside it can.';
  const list: Screen = { id: 'records', label: title, headline: title, lede: seen, emptyTitle: `No ${plural} yet`, emptyBody: `Add the first ${noun} when you are ready.`, fieldLabel: 'Name', placeholder: noun === 'client' ? 'Northwind' : `New ${noun}`, submit: `Add ${noun}`, mode: 'collect' };
  const dashboard: Screen = { id: 'dashboard', label: 'Dashboard', headline: 'This week', lede: `How many ${plural} were added in this preview.`, emptyTitle: 'Nothing added yet', emptyBody: 'The count stays at zero until you add one.', fieldLabel: '', placeholder: '', submit: '', mode: 'dashboard' };
  const screens = home === 'dashboard' ? [dashboard, list] : [list, dashboard];
  if (audience === 'admin') screens.push({ id: 'team', label: 'Team', headline: 'Team', lede: 'An admin invites the people who share this organization.', emptyTitle: 'Just you for now', emptyBody: 'Invites come after this first version. The records above already stay inside the organization.', fieldLabel: '', placeholder: '', submit: '', mode: 'note' });
  return { name: record === 'deals' ? 'Deal desk' : record === 'tasks' ? 'Team tasks' : 'Team CRM', summary: `${title} for one organization.`, screens, kpiLabel: `${title} this week` };
}

function hostingOffer(): FreshApp {
  const plans: Screen = { id: 'plans', label: 'Plans', headline: 'Hosting plans', lede: 'Compare the plans that were supplied or marked as placeholders.', emptyTitle: 'Plans appear after their source is accepted', emptyBody: 'Choose a plan to continue in this preview.', fieldLabel: 'Work email', placeholder: 'you@company.com', submit: 'Get started', mode: 'collect' };
  return { name: 'Hosting services', summary: 'A public hosting site with plans and a local next step.', screens: [plans], kpiLabel: 'Plan choices' };
}

function unspecified(decisions: ProductDecision[]): FreshApp {
  const subject = decisions[0]?.answer || 'This request';
  return { name: subject.slice(0, 48), summary: 'A first version of the confirmed request.', screens: [{ id: 'home', label: 'Home', headline: subject.slice(0, 80), lede: 'This page follows the request that was confirmed.', emptyTitle: 'Nothing else was specified', emptyBody: 'The page stays on the confirmed subject.', fieldLabel: 'Name', placeholder: 'Your name', submit: 'Send', mode: 'collect' }], kpiLabel: 'Requests' };
}

function studio(goal: string, shown: string): FreshApp {
  const ask = goal !== 'read';
  const home: Screen = { id: 'home', label: 'Studio', headline: shown === 'story' ? 'The studio' : 'Classes', lede: shown === 'story' ? 'A short introduction, then the schedule.' : 'Class names and times are the first thing on the page.', emptyTitle: 'The schedule has not been posted', emptyBody: 'Class times will show here.', fieldLabel: '', placeholder: '', submit: '', mode: 'note' };
  const contact: Screen = { id: 'contact', label: 'Request', headline: goal === 'membership' ? 'Membership' : 'Ask to attend', lede: 'Leave a name and a message. The studio replies from there.', emptyTitle: 'No requests yet', emptyBody: 'A request stores the name and message on this page.', fieldLabel: 'Name', placeholder: 'Your name', submit: 'Send request', mode: 'collect' };
  return { name: 'Studio', summary: 'A public page for the studio.', screens: ask ? [home, contact] : [home], kpiLabel: 'Requests' };
}

function bookings(what: string, clash: string): FreshApp {
  const noun = what === 'room' ? 'room' : 'appointment';
  return {
    name: 'Bookings',
    summary: `Book one ${noun} at a time.`,
    kpiLabel: 'Bookings this week',
    screens: [{ id: 'schedule', label: 'Schedule', headline: 'Schedule', lede: clash === 'waitlist' ? 'A taken time stays taken. The next person is recorded as waiting.' : 'A time can be held once. The next person is blocked.', emptyTitle: `No ${noun}s yet`, emptyBody: `Add the first ${noun}.`, fieldLabel: 'Name', placeholder: noun === 'room' ? 'Studio A' : 'Ada', submit: `Book ${noun}`, mode: 'collect' }],
  };
}

function cleanNoun(value: string) {
  const clean = value.toLowerCase().replace(/[^a-z0-9 '-]/g, '').trim().slice(0, 32);
  return clean || 'record';
}

const styles = `body{margin:0;color:#1c1917;background:#fafaf9;font-family:Segoe UI,sans-serif}
.shell{display:grid;grid-template-columns:220px 1fr;min-height:100vh}
.nav{background:#1c1917;color:#fafaf9;padding:28px 16px}
.nav p{margin:0 0 24px;font-weight:700}
.nav button{display:block;width:100%;margin:0 0 6px;padding:10px 12px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer}
.nav button[aria-current=page]{background:#fafaf9;color:#1c1917}
main{padding:36px}
h1{margin:0;font-size:36px;letter-spacing:-.03em}
.lede{max-width:38rem;color:#57534e}
.panel{margin-top:28px;max-width:40rem}
.empty{padding:20px;border:1px dashed #d6d3d1;border-radius:12px;background:#fff}
form{display:flex;gap:8px;margin-top:16px}
input{flex:1;padding:10px 12px;border:1px solid #d6d3d1;border-radius:8px;font:inherit}
button.submit{background:#1c1917;color:#fff;border:0;border-radius:8px;padding:10px 14px;font:inherit;cursor:pointer}
ul{list-style:none;padding:0;margin:16px 0 0}
li{padding:12px 0;border-bottom:1px solid #e7e5e4}
.metric{margin-top:28px}
.metric strong{display:block;font-size:48px;line-height:1}
@media(max-width:720px){.shell{grid-template-columns:1fr}.nav{display:flex;gap:8px;align-items:center;overflow:auto}.nav p{margin:0 12px 0 0}.nav button{width:auto}}`;

const client = `const model = JSON.parse(document.getElementById('model').textContent);
const nav = document.getElementById('nav');
const title = document.getElementById('title');
const lede = document.getElementById('lede');
const panel = document.getElementById('panel');
const metricLabel = document.getElementById('metric-label');
const metricValue = document.getElementById('metric-value');
let current = model.screens[0].id;
for (const screen of model.screens) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = screen.label;
  button.addEventListener('click', () => { current = screen.id; void draw(); });
  nav.append(button);
}
async function draw() {
  const screen = model.screens.find(item => item.id === current) || model.screens[0];
  for (const button of nav.querySelectorAll('button')) button.setAttribute('aria-current', button.textContent === screen.label ? 'page' : 'false');
  title.textContent = screen.headline;
  lede.textContent = screen.lede;
  panel.replaceChildren();
  const data = await fetch(model.dataUrl).then(response => response.json());
  metricLabel.textContent = model.kpiLabel;
  metricValue.textContent = String(data.rows.length);
  if (screen.mode === 'dashboard') return;
  if (!data.rows.length || screen.mode === 'note') {
    const empty = document.createElement('div');
    empty.className = 'empty';
    const heading = document.createElement('strong');
    heading.textContent = screen.emptyTitle;
    const body = document.createElement('p');
    body.textContent = screen.emptyBody;
    empty.append(heading, body);
    panel.append(empty);
  }
  if (screen.mode === 'note') return;
  if (data.rows.length) {
    const list = document.createElement('ul');
    for (const row of data.rows) {
      const item = document.createElement('li');
      item.textContent = row.name;
      list.append(item);
    }
    panel.append(list);
  }
  const form = document.createElement('form');
  const input = document.createElement('input');
  input.name = 'name';
  input.required = true;
  input.placeholder = screen.placeholder;
  input.setAttribute('aria-label', screen.fieldLabel);
  const button = document.createElement('button');
  button.className = 'submit';
  button.type = 'submit';
  button.textContent = screen.submit;
  form.append(input, button);
  panel.append(form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const response = await fetch(model.dataUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: input.value }) });
    if (!response.ok) return;
    input.value = '';
    await draw();
  });
}
void draw();`;

export function renderAppFiles(app: FreshApp, dataUrl: string, decisions: ProductDecision[]) {
  const model = JSON.stringify({ name: app.name, screens: app.screens, kpiLabel: app.kpiLabel, dataUrl }).replace(/</g, '\\u003c');
  const index = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(app.name)}</title><link rel="stylesheet" href="styles.css"></head><body><div class="shell"><aside class="nav"><p>${escapeHtml(app.name)}</p><nav id="nav"></nav></aside><main><h1 id="title"></h1><p class="lede" id="lede"></p><div class="panel" id="panel"></div><section class="metric"><span id="metric-label"></span><strong id="metric-value">0</strong></section></main></div><script id="model" type="application/json">${model}</script><script src="app.js"></script></body></html>`;
  const preview = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(app.name)}</title><style>${styles}</style></head><body><div class="shell"><aside class="nav"><p>${escapeHtml(app.name)}</p><nav id="nav"></nav></aside><main><h1 id="title"></h1><p class="lede" id="lede"></p><div class="panel" id="panel"></div><section class="metric"><span id="metric-label"></span><strong id="metric-value">0</strong></section></main></div><script id="model" type="application/json">${model}</script><script>${client}</script></body></html>`;
  const decisionsDoc = ['# Decisions', '', ...decisions.map(item => `- ${item.question} ${item.answer}`)].join('\n') + '\n';
  const readme = `# ${app.name}\n\n${app.summary}\n\nThis is a new codebase for the account that confirmed the decisions in \`.deplai/decisions.md\`. It was not copied from another user.\n\nThe preview serves \`apps/web\` for that account only. Records saved in the preview stay with that preview.\n`;
  const packageJson = JSON.stringify({ name: app.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app', private: true, scripts: { start: 'node apps/api/server.mjs' } }, null, 2) + '\n';
  const server = `const records = [];\nexport function listRecords() { return records.map(record => ({ ...record })); }\nexport function addRecord(name) {\n  const clean = String(name || '').trim();\n  if (!clean) throw new Error('Enter a name.');\n  const record = { id: records.length + 1, name: clean };\n  records.push(record);\n  return record;\n}\n`;
  return {
    preview,
    files: {
      'README.md': readme,
      'package.json': packageJson,
      'apps/web/index.html': index,
      'apps/web/styles.css': styles,
      'apps/web/app.js': client,
      'apps/api/server.mjs': server,
      '.deplai/decisions.md': decisionsDoc,
    },
  };
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
}
