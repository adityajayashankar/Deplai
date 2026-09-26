import type { BuildSpec } from './build-spec';

export type ReviewReport = { pass: boolean; issues: string[] };

const riskyClaim = /\b(99\.9%|uptime guarantee|service level agreement|\bsla\b|soc\s*2|iso\s*27001|refund policy|data centers?\s+in)\b/i;
const hardwareClaim = /\d+\s*vcpu|\d+\s*gb ram|\d+\s*tb\b/i;
const regionClaim = /\b(us,\s*eu,\s*(and\s*)?apac|apac)\b/i;

export function reviewStructure(spec: BuildSpec, preview: string): ReviewReport & { productMismatch: boolean } {
  const issues: string[] = [];
  const text = visible(preview);
  if (!/<h1[\s>]/i.test(preview)) issues.push('The page has no primary heading.');
  if (spec.complexity !== 'surgical' && !/id="primary-cta"|class="cta"|<button\b/i.test(preview)) issues.push('The page has no primary action.');
  if (spec.product.category === 'hosting') {
    const sections = preview.match(/<section\b/gi)?.length ?? 0;
    if (sections < Math.min(3, Math.max(1, spec.pages.length))) issues.push('The page is missing the sections in the build spec.');
    if (/team crm|add client|sales pipeline/i.test(text)) issues.push('The page uses CRM terminology.');
    if (!/hosting/i.test(text)) issues.push('The page does not read as hosting.');
  }
  const productMismatch = issues.some(issue => /CRM|does not read as hosting/.test(issue));
  return { pass: issues.length === 0, productMismatch, issues };
}

export function reviewVisualQuality(spec: BuildSpec, _preview: string, css: string): ReviewReport {
  const issues: string[] = [];
  const designed = spec.product.category === 'hosting' || spec.product.category === 'marketing';
  if (designed && spec.complexity !== 'surgical') {
    if (!/button[^{]*\{[^}]*border\s*:/i.test(css) && !/\.cta[^{]*\{[^}]*border\s*:/i.test(css)) issues.push('Buttons rely on browser-default presentation.');
    if (!/input[^{]*\{[^}]*border\s*:/i.test(css)) issues.push('Fields rely on browser-default presentation.');
    if (!/select[^{]*\{[^}]*border\s*:/i.test(css)) issues.push('Selects rely on browser-default presentation.');
    if (!/border-radius\s*:/i.test(css)) issues.push('The design system has no corner treatment.');
    if ((css.match(/font-size\s*:/gi) ?? []).length < 3) issues.push('Typography has no scale.');
    if (!/max-width\s*:/i.test(css)) issues.push('The layout has no content width.');
    if (!/@media/i.test(css)) issues.push('Responsive behavior is missing.');
    if (!/background\s*:/i.test(css)) issues.push('Surfaces are unstyled.');
  }
  return { pass: issues.length === 0, issues };
}

export function reviewProduct(spec: BuildSpec, preview: string): ReviewReport & { productMismatch: boolean } {
  const issues: string[] = [];
  const text = visible(preview);
  const title = /<title>([^<]*)<\/title>/i.exec(preview)?.[1] ?? '';
  if (!spec.allowsPlatformBrand && (/\bdeplai\b/i.test(text) || /\bdeplai\b/i.test(title))) issues.push('The platform name is used as the customer brand.');
  if (spec.backendScope === 'ui-only' && /start provisioning|provisioning request|was provisioned|server was created/i.test(text)) issues.push('A UI-only build claims a backend provisioning action.');
  if (hardwareClaim.test(text) && !spec.assumptions.some(item => item.key === 'hardware' && item.source === 'user')) issues.push('Hardware specifications were not provided by the user.');
  if (regionClaim.test(text) && !spec.assumptions.some(item => item.key === 'regions' && item.source === 'user')) issues.push('Regions were not provided by the user.');
  if (riskyClaim.test(text)) issues.push('A high-risk service claim was not provided by the user.');
  if (/\$\s?\d/.test(text)) {
    if (spec.contentPolicy === 'placeholder' && !/data-source="placeholder"/i.test(preview)) issues.push('Prices are shown without a placeholder source.');
    if (spec.contentPolicy !== 'placeholder' && spec.contentPolicy !== 'user' && spec.contentPolicy !== 'repository' && spec.contentPolicy !== 'approved-default') issues.push('Prices were not authorized.');
  }
  if (spec.product.category === 'hosting' && spec.brand.source !== 'unresolved' && spec.product.name && !text.includes(spec.product.name) && !title.includes(spec.product.name)) issues.push('The accepted brand is not on the page.');
  if (spec.product.category === 'hosting' && /team crm|add client|sales pipeline/i.test(text)) issues.push('The page is a CRM rather than the requested hosting site.');
  const productMismatch = issues.some(issue => /CRM rather than/.test(issue));
  return { pass: issues.length === 0, productMismatch, issues };
}

export function reviewCode(files: Record<string, string>): ReviewReport {
  const issues: string[] = [];
  const productFiles = Object.entries(files).filter(([path]) => !path.startsWith('.deplai/') && !path.endsWith('.md') && path !== 'package.json');
  const stubs = productFiles.filter(([path, contents]) => path.includes('/components/') && contents.split('\n').filter(line => line.trim()).length <= 3);
  if (stubs.length >= 3) issues.push(`Stub components without implementation: ${stubs.map(([path]) => path).join(', ')}.`);
  const referenced = `${files['apps/web/index.html'] ?? ''}\n${files['apps/web/main.js'] ?? ''}`;
  for (const [path] of productFiles) {
    if (!path.includes('/components/')) continue;
    const base = path.split('/').pop() ?? path;
    if (!referenced.includes(base)) issues.push(`Unused component ${path}.`);
  }
  const script = files['apps/web/main.js'];
  if (script && referenced.includes('main.js') && script.split('\n').filter(line => line.trim()).length < 4) issues.push('The interaction script does not implement behavior.');
  return { pass: issues.length === 0, issues };
}

export function responsiveIssues(preview: string, css: string, mobileOverflow = false) {
  const issues: string[] = [];
  if (!/@media/i.test(`${preview}\n${css}`) && (preview.match(/<section\b/gi) ?? []).length > 1) issues.push('Narrow screens have no layout rule.');
  if (mobileOverflow) issues.push('The mobile render overflows.');
  return issues;
}

function visible(preview: string) {
  return preview.replace(/<head[\s\S]*?<\/head>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
}
