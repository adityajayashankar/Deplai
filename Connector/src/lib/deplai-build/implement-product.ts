import type { BuildSpec } from './build-spec';
import type { DesignDirection } from './design-direction';
import type { ImplementationPlan } from './implementation-plan';
import type { ProductPlan } from './product-plan';

export type RenderedProduct = {
  files: Record<string, string>;
  preview: string;
  trace: Array<{ requirement: string; implementation: string }>;
  completedRequirements: string[];
};

// Preview baseline and the fixture renderer used when no production agent model is attached.
// Agent-backed builds seed this output, then require executeBuildTask to change the worktree before review.
export function renderProduct(spec: BuildSpec, plan: ProductPlan, design: DesignDirection, architecture: ImplementationPlan): RenderedProduct {
  if (spec.appSpec?.profile === 'application') return applicationScaffold(spec);
  if (spec.complexity === 'surgical') return surgical(spec);
  if (spec.product.category === 'hosting') return hosting(spec, plan, design, architecture);
  if (spec.complexity === 'complex-application') return platform(spec, plan);
  if (spec.product.category === 'crm') return crm(spec);
  if (spec.complexity === 'application' || spec.complexity === 'large') return expandedOffering(spec, plan);
  if (spec.product.category === 'booking') return booking(spec);
  if (spec.product.category === 'marketing' && /yoga|studio|class/.test(spec.originalRequest.toLowerCase())) return studio(spec);
  return general(spec, plan);
}

function applicationScaffold(spec: BuildSpec): RenderedProduct {
  const name = escapeHtml(spec.product.name);
  const body = `<p data-deplai-seed="unresolved">DEPLAI_SEED_UNRESOLVED</p><h1>${name}</h1><p>This scaffold is not the finished ${name} application.</p><button type="button" class="cta">Continue</button>`;
  const css = 'body{margin:0;font-family:Segoe UI,sans-serif}h1{font-size:28px}@media(max-width:720px){body{padding:16px}}';
  const preview = `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title><style>${css}</style></head><body><main>${body}</main></body></html>`;
  const files: Record<string, string> = {
    'README.md': `# ${spec.product.name}\n\nDEPLAI_SEED_UNRESOLVED\n\n${spec.originalRequest}\n`,
    'apps/web/index.html': preview,
    'apps/web/styles.css': css,
  };
  return { files, preview, trace: [{ requirement: spec.product.description, implementation: 'seed' }], completedRequirements: [] };
}

function hosting(spec: BuildSpec, plan: ProductPlan, design: DesignDirection, architecture: ImplementationPlan): RenderedProduct {
  const offer = spec.assumptions.find(item => item.key === 'offering')?.value;
  const offerLabel = typeof offer === 'string' && offer.trim() ? offer.trim() : 'Hosting';
  const vps = /vps/i.test(`${offerLabel} ${plan.emphasis.join(' ')}`);
  const placeholder = spec.contentPolicy === 'placeholder' || spec.contentPolicy === 'approved-default';
  const names = vps ? ['VPS Starter', 'VPS Growth', 'VPS Scale'] : [`${offerLabel} Starter`, `${offerLabel} Growth`, `${offerLabel} Scale`];
  const prices = placeholder ? spec.claims.map(claim => claim.value) : [];
  const cards = names.map((name, index) => {
    const price = prices[index] ?? '';
    const source = placeholder ? ' data-source="placeholder"' : '';
    return `<article class="plan"${source}><p class="eyebrow">${placeholder ? 'Placeholder' : 'Plan'}</p><h3>${escapeHtml(name)}</h3>${price ? `<p class="price">${escapeHtml(price)}</p>` : ''}<p>${placeholder ? 'Illustrative price only. Not a published specification.' : 'Shown from accepted product data.'}</p><button type="button" class="choose" data-plan="${escapeAttr(name)}">Choose plan</button></article>`;
  }).join('');
  const designIds = design.constraints.map(constraint => constraint.id).join(' ');
  const audience = spec.product.audience.filter(Boolean).join(', ') || 'visitors';
  const notice = placeholder ? '<p class="notice">Demo content. The brand placeholder and prices on this page are not an offer.</p>' : '';
  const hero = `<section id="hero" data-design="${designIds}"><p class="kicker">Hosting services</p><h1>${escapeHtml(spec.product.name)}</h1><p class="lede">${escapeHtml(spec.product.name)} offers ${escapeHtml(offerLabel.toLowerCase())} for ${escapeHtml(audience)}.</p><a id="primary-cta" class="cta" href="#next">${escapeHtml(plan.primaryCta)}</a></section>`;
  const pricing = `<section id="plans"><h2>Plans</h2><p>Each card is a hosting plan. ${placeholder ? 'Prices are placeholder data.' : 'Only authorized plan data is shown.'}</p><div class="plans">${cards}</div></section>`;
  const next = `<section id="next"><h2>${escapeHtml(plan.primaryCta)}</h2><p>The next step stays in this preview.</p><form id="next-form"><label>Work email<input name="email" type="email" required autocomplete="email"></label><label>Plan<select name="plan">${names.map(name => `<option>${escapeHtml(name)}</option>`).join('')}</select></label><button class="cta" type="submit">${escapeHtml(plan.primaryCta)}</button><p id="next-result" role="status"></p></form></section>`;
  const body = `${notice}${hero}${pricing}${next}`;
  const css = hostingCss();
  const script = hostingScript(spec.backendScope === 'ui-only');
  const nav = '<a href="#plans">Plans</a><a href="#next">Next</a>';
  const index = documentShell(spec.product.name, body, false, '', '', nav);
  const preview = documentShell(spec.product.name, body, true, css, script, nav);
  const files: Record<string, string> = {
    'README.md': `# ${spec.product.name}\n\n${spec.product.description}\n\nBuilt from build spec ${spec.id} version ${spec.version}.\n`,
    'package.json': `${JSON.stringify({ name: slugFile(spec.product.name), private: true }, null, 2)}\n`,
    'apps/web/index.html': index,
    'apps/web/styles.css': css,
    'apps/web/main.js': script,
  };
  return { files, preview, trace: architecture.trace, completedRequirements: spec.requirements.functional };
}

function crm(spec: BuildSpec): RenderedProduct {
  const body = `<h1>${escapeHtml(spec.product.name)}</h1><nav><button type="button" data-screen="clients">Clients</button><button type="button" data-screen="dashboard">Dashboard</button></nav><section id="panel"><h2>Clients</h2><p class="empty">No clients yet</p><p>Add a client to the list.</p><form><label>Name<input name="name" required placeholder="Northwind"></label><button type="submit">Add client</button></form></section>`;
  const css = `body{margin:0;font-family:Segoe UI,sans-serif;color:#1c1917;background:#fafaf9}main{padding:28px}button,input{font:inherit;padding:8px 10px}nav{display:flex;gap:8px}@media(max-width:720px){main{padding:16px}}`;
  const script = `const panel=document.getElementById('panel');document.querySelectorAll('nav button').forEach(button=>button.addEventListener('click',()=>{panel.querySelector('h2').textContent=button.textContent;}));document.querySelector('form').addEventListener('submit',async event=>{event.preventDefault();const input=event.target.elements.name;const response=await fetch(window.__DATA_URL,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:input.value})});if(!response.ok)return;input.value='';const empty=panel.querySelector('.empty');if(empty)empty.remove();});document.documentElement.dataset.buildReady='true';`;
  const preview = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(spec.product.name)}</title><style>${css}</style></head><body><main>${body}</main><script>window.__DATA_URL=${JSON.stringify('/api/build/preview/__ID__/data')};${script}</script></body></html>`;
  const files = {
    'README.md': `# ${spec.product.name}\n\n${spec.product.description}\n`,
    'apps/web/index.html': `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(spec.product.name)}</title><link rel="stylesheet" href="styles.css"></head><body><main>${body}</main><script src="records.js"></script></body></html>`,
    'apps/web/styles.css': css,
    'apps/web/records.js': script,
    'apps/api/server.mjs': 'const records=[];\nexport function listRecords(){return records.map(record=>({...record}));}\nexport function addRecord(name){const clean=String(name||\'\').trim();if(!clean)throw new Error(\'Enter a name.\');const record={id:records.length+1,name:clean};records.push(record);return record;}\n',
  };
  return { files, preview, trace: [{ requirement: 'Client list', implementation: 'apps/web/records.js' }], completedRequirements: spec.requirements.functional };
}

function platform(spec: BuildSpec, plan: ProductPlan): RenderedProduct {
  const areas = plan.pages.map(page => {
    const id = page.name.toLowerCase();
    return `<section id="${id}"><h2>${escapeHtml(page.name)}</h2><p>${escapeHtml(page.purpose)}. This area belongs to ${escapeHtml(spec.product.description)}.</p>${areaBody(id)}</section>`;
  }).join('');
  const nav = plan.pages.map(page => `<a href="#${page.name.toLowerCase()}">${escapeHtml(page.name)}</a>`).join('');
  const body = `<header><p class="kicker">Workspace</p><h1>${escapeHtml(spec.product.name)}</h1><nav>${nav}</nav></header>${areas}<form id="ticket-form"><label>Ticket title<input name="title" required></label><button id="primary-cta" class="cta" type="submit">New ticket</button><p id="ticket-result" role="status"></p></form>`;
  const css = `body{margin:0;font-family:Segoe UI,sans-serif;color:#14211c;background:#f4f7f5}header,section,form{padding:20px 24px;border-bottom:1px solid #d5ddd8}nav{display:flex;gap:12px;flex-wrap:wrap}h1{margin:0;font-size:32px}button,input{font:inherit;padding:8px 10px}.cta{background:#1f3a2e;color:#fff;border:0}@media(max-width:720px){nav{flex-direction:column}h1{font-size:26px}}`;
  const script = `document.getElementById('ticket-form').addEventListener('submit',event=>{event.preventDefault();document.getElementById('ticket-result').textContent='Ticket queued in this workspace.';});`;
  const tags = plan.pages.map(page => `<script src="components/${page.name.toLowerCase()}.js"></script>`).join('');
  const files: Record<string, string> = {
    'README.md': `# ${spec.product.name}\n\n${spec.product.description}\n`,
    'apps/web/index.html': documentShell(spec.product.name, body, false).replace('<script src="main.js"></script>', `${tags}<script src="main.js"></script>`),
    'apps/web/styles.css': css,
    'apps/web/main.js': `${script}\n${plan.pages.map(page => `// components/${page.name.toLowerCase()}.js`).join('\n')}\n`,
  };
  for (const page of plan.pages) {
    const id = page.name.toLowerCase();
    files[`apps/web/components/${id}.js`] = `window.productAreas = window.productAreas || {};\nwindow.productAreas.${id} = function render${page.name.replace(/[^A-Za-z]/g, '')}(root) {\n  const heading = document.createElement('h2');\n  heading.textContent = ${JSON.stringify(page.name)};\n  const copy = document.createElement('p');\n  copy.textContent = ${JSON.stringify(page.purpose)};\n  root.replaceChildren(heading, copy);\n};\n`;
  }
  files['apps/api/server.mjs'] = 'export function createTicket(title){const clean=String(title||\'\').trim();if(!clean)throw new Error(\'Enter a title.\');return {id:1,title:clean,status:\'open\'};}\n';
  return { files, preview: documentShell(spec.product.name, body, true, css, script), trace: plan.pages.map(page => ({ requirement: page.name, implementation: `apps/web/components/${page.name.toLowerCase()}.js` })), completedRequirements: spec.requirements.functional };
}

function areaBody(id: string) {
  if (id === 'tickets') return '<ul><li>Open tickets show status, requester, and assignee.</li></ul>';
  if (id === 'agents') return '<ul><li>Agents show who is on queue.</li></ul>';
  if (id === 'knowledge') return '<ul><li>Knowledge articles stay searchable.</li></ul>';
  if (id === 'billing') return '<ul><li>Billing lists invoices for this workspace.</li></ul>';
  return '<ul><li>Admin manages who can open the console.</li></ul>';
}

function expandedOffering(spec: BuildSpec, plan: ProductPlan): RenderedProduct {
  const subject = escapeHtml(spec.product.name);
  const sections = ['Overview', 'Details', 'Workflow', 'Next step'].map(name => `<section id="${name.toLowerCase().replace(' ', '-')}"><h2>${name}</h2><p>${subject}. ${escapeHtml(spec.product.description)}</p></section>`).join('');
  const body = `<section id="hero"><h1>${subject}</h1><p>${escapeHtml(plan.summary)}</p><a id="primary-cta" class="cta" href="#next-step">${escapeHtml(plan.primaryCta)}</a></section>${sections}`;
  const css = `body{margin:0;font-family:Segoe UI,sans-serif;color:#14211c;background:#f4f7f5}header,section{padding:20px 24px;border-bottom:1px solid #d5ddd8}.cta{display:inline-block;background:#1f3a2e;color:#fff;padding:10px 14px;text-decoration:none}@media(max-width:720px){h1{font-size:28px}section{padding:16px}}`;
  const files: Record<string, string> = {
    'README.md': `# ${spec.product.name}\n\n${spec.originalRequest}\n`,
    'apps/web/index.html': documentShell(spec.product.name, body, false, '', '', '', 'main.js'),
    'apps/web/styles.css': css,
    'apps/web/main.js': 'document.querySelector(\'#primary-cta\')?.addEventListener(\'click\',()=>{});\n',
  };
  return { files, preview: documentShell(spec.product.name, body, true, css, ''), trace: [{ requirement: spec.product.description, implementation: 'apps/web/index.html' }], completedRequirements: spec.requirements.functional };
}

function booking(spec: BuildSpec): RenderedProduct {
  const body = `<h1>Bookings</h1><p>Hold one open time. A second person is blocked.</p><form><label>Name<input name="name" required></label><button id="primary-cta" type="submit">Book time</button></form><p>No appointments yet</p>`;
  const css = `body{font-family:Segoe UI,sans-serif;margin:24px}@media(max-width:720px){body{margin:16px}}`;
  const files = { 'README.md': `# Bookings\n\n${spec.product.description}\n`, 'apps/web/index.html': documentShell('Bookings', body, false, '', '', '', null), 'apps/web/styles.css': css };
  return { files, preview: documentShell('Bookings', body, true, css, ''), trace: [{ requirement: 'Book one appointment', implementation: 'apps/web/index.html' }], completedRequirements: spec.requirements.functional };
}

function studio(spec: BuildSpec): RenderedProduct {
  const body = `<h1>Studio</h1><p>Class names and times are the first thing on the page.</p><form><label>Name<input name="name" required></label><button id="primary-cta" type="submit">Send request</button></form>`;
  const css = `body{font-family:Georgia,serif;margin:24px}@media(max-width:720px){body{margin:16px}}`;
  return { files: { 'README.md': `# Studio\n\n${spec.product.description}\n`, 'apps/web/index.html': documentShell('Studio', body, false, '', '', '', null), 'apps/web/styles.css': css }, preview: documentShell('Studio', body, true, css, ''), trace: [{ requirement: 'Classes', implementation: 'apps/web/index.html' }], completedRequirements: spec.requirements.functional };
}

function general(spec: BuildSpec, plan: ProductPlan): RenderedProduct {
  const body = `<h1>${escapeHtml(spec.product.name)}</h1><p>${escapeHtml(spec.product.description)}</p><a id="primary-cta" class="cta" href="#next">${escapeHtml(plan.primaryCta)}</a><section id="next"><p>This page stays on the requested subject.</p></section>`;
  const css = `body{font-family:Segoe UI,sans-serif;margin:24px;color:#14211c}.cta{background:#1f3a2e;color:#fff;padding:8px 12px;text-decoration:none}@media(max-width:720px){body{margin:16px}}`;
  return { files: { 'README.md': `# ${spec.product.name}\n\n${spec.originalRequest}\n`, 'apps/web/index.html': documentShell(spec.product.name, body, false, '', '', '', null), 'apps/web/styles.css': css }, preview: documentShell(spec.product.name, body, true, css, ''), trace: [{ requirement: spec.product.description, implementation: 'apps/web/index.html' }], completedRequirements: spec.requirements.functional };
}

function surgical(spec: BuildSpec): RenderedProduct {
  const source = `export const requestedChange = ${JSON.stringify(spec.originalRequest)};\nexport function applyChange(){ return requestedChange; }\n`;
  const preview = `<!doctype html><html><head><meta charset="utf-8"><title>Change</title></head><body><h1>Change</h1><p>${escapeHtml(spec.originalRequest)}</p></body></html>`;
  return { files: { 'README.md': `# Change\n\n${spec.originalRequest}\n`, 'apps/web/change.js': source }, preview, trace: [{ requirement: spec.originalRequest, implementation: 'apps/web/change.js' }], completedRequirements: spec.requirements.functional };
}

function documentShell(title: string, body: string, inline: boolean, css = '', script = '', nav = '', scriptFile: string | null = 'main.js') {
  const header = `<header class="bar"><strong>${escapeHtml(title)}</strong><button class="nav-toggle" type="button" aria-expanded="false">Menu</button><nav>${nav}</nav></header>`;
  if (!inline) {
    const scriptTag = scriptFile ? `<script src="${scriptFile}"></script>` : '';
    return prettyHtml(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><link rel="stylesheet" href="styles.css"></head><body>${header}<main>${body}</main>${scriptTag}</body></html>`);
  }
  return prettyHtml(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${css}</style></head><body>${header}<main>${body}</main><script>${script}\ndocument.documentElement.dataset.buildReady='true';</script></body></html>`);
}

function prettyHtml(value: string) {
  return `${value.replace(/></g, '>\n<')}\n`;
}

function hostingCss() {
  return `html{box-sizing:border-box}*,*::before,*::after{box-sizing:inherit}
body{margin:0;color:#14211c;background:#f4f7f5;font-family:"Segoe UI",Candara,sans-serif;font-size:16px;line-height:1.5}
.bar{display:flex;align-items:center;gap:16px;padding:16px 24px;background:#14211c;color:#f3f6f4}
.bar nav{display:flex;gap:16px}
.bar a{color:inherit;text-decoration:none;font-size:14px}
.nav-toggle{display:none;margin-left:auto;background:#24352c;color:inherit;border:1px solid #8aa396;border-radius:8px;padding:8px 12px}
main{max-width:1120px;margin:0 auto;padding:8px 24px 72px}
.notice{margin:24px 0 0;padding:12px 16px;border:1px solid #d7c27a;border-radius:12px;background:#fff8e8;font-size:14px}
section{padding:40px 0;border-bottom:1px solid #d5ddd8}
h1{margin:8px 0;font-size:56px;line-height:1.05;letter-spacing:-.04em}
h2{margin:0 0 8px;font-size:32px;letter-spacing:-.03em}
h3{margin:0;font-size:18px}
.lede{max-width:38rem;font-size:18px}
.kicker,.eyebrow{margin:0;text-transform:uppercase;letter-spacing:.08em;font-size:12px}
.plans{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px;margin-top:24px}
.plan{padding:24px;background:#fff;border:1px solid #d5ddd8;border-radius:12px}
.price{margin:12px 0;font-size:32px;font-weight:700}
.cta,button{font:inherit;cursor:pointer}
.cta{display:inline-block;margin-top:16px;background:#1f6b45;color:#fff;text-decoration:none;border:1px solid #145c38;border-radius:8px;padding:12px 16px}
button.choose{background:#fff;color:#14211c;border:1px solid #c5d0c8;border-radius:8px;padding:10px 14px}
label{display:block;margin:16px 0;font-size:14px}
input{display:block;width:min(100%,360px);margin-top:6px;padding:12px;font:inherit;border:1px solid #c5d0c8;border-radius:8px;background:#fff}
select{display:block;width:min(100%,360px);margin-top:6px;padding:12px;font:inherit;border:1px solid #c5d0c8;border-radius:8px;background:#fff}
button:hover,.cta:hover{filter:brightness(1.05)}
button:focus-visible,.cta:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #1f6b45;outline-offset:2px}
@media(max-width:720px){.nav-toggle{display:inline-flex}.bar nav{display:none;position:absolute;left:0;right:0;top:56px;flex-direction:column;padding:12px 20px;background:#14211c}.bar nav.open{display:flex}h1{font-size:36px}.plans{grid-template-columns:1fr}main{padding:8px 16px 48px}}
`;
}

function hostingScript(uiOnly: boolean) {
  const result = uiOnly
    ? 'Saved in this preview only. No server was contacted.'
    : 'Saved in this preview only.';
  return `const toggle=document.querySelector('.nav-toggle');
const nav=document.querySelector('.bar nav');
toggle?.addEventListener('click',()=>{const open=nav.classList.toggle('open');toggle.setAttribute('aria-expanded',String(open));});
document.querySelectorAll('.choose').forEach(button=>button.addEventListener('click',()=>{
  const select=document.querySelector('#next-form select');
  if(select) select.value=button.dataset.plan;
  document.getElementById('next')?.scrollIntoView({block:'start'});
}));
document.getElementById('next-form')?.addEventListener('submit',event=>{
  event.preventDefault();
  const form=event.currentTarget;
  const result=document.getElementById('next-result');
  const email=form.elements.email.value.trim();
  const plan=form.elements.plan.value;
  result.textContent = email && plan ? ${JSON.stringify(result)} + ' Plan: ' + plan + '.' : 'Enter an email and a plan.';
});
`;
}

function slugFile(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site';
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
}

function escapeAttr(value: string) {
  return escapeHtml(value);
}
