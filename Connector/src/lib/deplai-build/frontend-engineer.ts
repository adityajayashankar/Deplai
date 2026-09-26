import type { DesignPage, DesignSystem } from './design-director';
import type { ProductArtifact } from './product-analyst';

export type FrontendResult = { files: Array<{ path: string; contents: string }>; complete: boolean; reasons: string[] };

const forbidden = /(\/migrations\/|\/queue\/|secrets\.|runtime\.yaml|schema\.sql)/i;

export function implementFrontend(input: { writePaths: string[]; product: ProductArtifact; pages: DesignPage[]; system: DesignSystem; apiRoutes: Array<{ path: string; available: boolean }>; revision: string; worktreeRevision: string; consoleErrors?: string[]; buildPassed?: boolean }): FrontendResult {
  if (input.writePaths.some(path => forbidden.test(path))) return { files: [], complete: false, reasons: ['Frontend task refused a database, queue, secret, or runtime path'] };
  const reasons: string[] = [];
  const files = input.pages.map(page => {
    const path = `apps/web${page.route === '/home' ? '' : page.route}/page.tsx`.replace('apps/web//', 'apps/web/');
    const allowed = input.writePaths.some(prefix => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`) || path.startsWith(`${prefix}/`));
    if (!allowed) reasons.push(`Refused ${path}`);
    const api = input.apiRoutes.find(route => route.available);
    const binding = api ? `await fetch(${JSON.stringify(api.path)})` : 'const temporaryMock = true';
    const contents = `export default async function Page(){\n<main>\n<h1>${escape(input.product.purpose)}</h1>\n<nav aria-label="Primary">${escape(input.system.navigation)}</nav>\n<p>${escape(page.purpose)}</p>\n<form aria-label="${escape(page.primary_action)}"><label>${escape(page.primary_action)}<input name="request" /></label><button type="submit">${escape(page.primary_action)}</button></form>\n<p role="status">${escape(page.loading)}</p>\n<p>${escape(page.empty)}</p>\n<p role="alert">${escape(page.error)}</p>\n<section data-viewport="narrow">${escape(page.mobile)}</section>\n{${binding}}\n</main>\n}\n`;
    return { path, contents, mock: !api };
  });
  if (reasons.length) return { files: [], complete: false, reasons };
  if (input.consoleErrors?.length) reasons.push('Uncaught console errors');
  if (input.revision !== input.worktreeRevision) reasons.push('Preview revision does not match the task worktree');
  if (files.some(file => file.mock)) reasons.push(input.buildPassed ? 'Build success does not finish a screen that still uses a mock' : 'A temporary mock is still in the page');
  const complete = reasons.length === 0;
  return { files: files.map(({ path, contents }) => ({ path, contents })), complete, reasons };
}

function escape(value: string) {
  return value.replace(/[<>&]/g, character => character === '<' ? '&lt;' : character === '>' ? '&gt;' : '&amp;').slice(0, 240);
}
