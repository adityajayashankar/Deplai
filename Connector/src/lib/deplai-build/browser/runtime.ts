import type { Browser, BrowserContext, Page } from 'playwright';

/**
 * Host-side Playwright runtime for nextjs-v1 previews. It only visits the loopback preview
 * origin it was opened for; every other request is aborted, so generated code cannot use
 * the browser to reach the network.
 */

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
} as const;
export type ViewportName = keyof typeof VIEWPORTS;

export type LayoutIssue = { kind: 'horizontal-overflow' | 'offscreen-element' | 'covered-control' | 'small-tap-target' | 'clipped-text' | 'broken-image' | 'empty-page'; detail: string; selector: string };

export type LayoutDiagnostics = {
  documentWidth: number;
  viewportWidth: number;
  horizontalOverflowPx: number;
  issues: LayoutIssue[];
};

export type InteractiveElement = { ref: string; role: string; name: string; tag: string; type: string | null; href: string | null; disabled: boolean };

export type BrowserSnapshot = {
  route: string;
  url: string;
  finalUrl: string;
  viewport: ViewportName;
  status: number | null;
  title: string;
  screenshot: Buffer;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: Array<{ url: string; status: number | null; method: string }>;
  layout: LayoutDiagnostics;
  headings: string[];
  text: string;
  interactive: InteractiveElement[];
  capturedAt: string;
};

const MAX_SCREENSHOT_HEIGHT = 3_200;
export const SNAPSHOT_REF_ATTRIBUTE = 'data-deplai-ref';

export class BrowserRuntime {
  private constructor(private readonly browser: Browser, readonly origin: string) {}

  static async open(origin: string): Promise<BrowserRuntime> {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) throw new Error('Browser runtime only visits loopback previews.');
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    return new BrowserRuntime(browser, parsed.origin);
  }

  async context(viewport: ViewportName): Promise<BrowserContext> {
    const spec = VIEWPORTS[viewport];
    const context = await this.browser.newContext({ viewport: { width: spec.width, height: spec.height }, isMobile: spec.isMobile, hasTouch: spec.hasTouch, deviceScaleFactor: 1, serviceWorkers: 'block' });
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(`${this.origin}/`) || url === this.origin || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
      return route.abort('blockedbyclient');
    });
    return context;
  }

  /** Opens a route in a fresh context and captures a snapshot. */
  async snapshot(route: string, viewport: ViewportName): Promise<BrowserSnapshot> {
    const context = await this.context(viewport);
    try {
      const page = await context.newPage();
      const recorder = recordPage(page, this.origin);
      const response = await page.goto(new URL(route, this.origin).toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
      await settle(page);
      return await capture(page, { route, viewport, status: response?.status() ?? null, recorder });
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.browser.close().catch(() => undefined);
  }
}

export type PageRecorder = { consoleErrors: string[]; pageErrors: string[]; failedRequests: BrowserSnapshot['failedRequests'] };

export function recordPage(page: Page, origin: string): PageRecorder {
  const recorder: PageRecorder = { consoleErrors: [], pageErrors: [], failedRequests: [] };
  page.on('console', message => { if (message.type() === 'error' && recorder.consoleErrors.length < 20) recorder.consoleErrors.push(message.text().slice(0, 500)); });
  page.on('pageerror', error => { if (recorder.pageErrors.length < 20) recorder.pageErrors.push(`${error.name}: ${error.message}`.slice(0, 500)); });
  page.on('response', response => {
    const url = response.url();
    if (response.status() >= 400 && url.startsWith(origin) && recorder.failedRequests.length < 30) recorder.failedRequests.push({ url: url.slice(origin.length) || '/', status: response.status(), method: response.request().method() });
  });
  page.on('requestfailed', request => {
    const url = request.url();
    if (url.startsWith(origin) && recorder.failedRequests.length < 30) recorder.failedRequests.push({ url: url.slice(origin.length) || '/', status: null, method: request.method() });
  });
  return recorder;
}

export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  await page.waitForTimeout(250);
}

/** tsx/esbuild keepNames wraps nested functions in `__name(...)`, which does not exist in the page. */
const NAME_SHIM = 'globalThis.__name = globalThis.__name || function (fn) { return fn; };';

export async function capture(page: Page, input: { route: string; viewport: ViewportName; status: number | null; recorder: PageRecorder }): Promise<BrowserSnapshot> {
  await page.evaluate(NAME_SHIM).catch(() => undefined);
  const facts = await page.evaluate(inspectPage, { refAttribute: SNAPSHOT_REF_ATTRIBUTE, minTap: input.viewport === 'mobile' ? 32 : 0 }).catch(() => null);
  const height = Math.min(MAX_SCREENSHOT_HEIGHT, Math.max(VIEWPORTS[input.viewport].height, facts?.documentHeight ?? 0));
  const screenshot = await page.screenshot({ type: 'png', fullPage: true, clip: { x: 0, y: 0, width: VIEWPORTS[input.viewport].width, height }, animations: 'disabled' }).catch(() => page.screenshot({ type: 'png' }));
  return {
    route: input.route,
    url: new URL(input.route, page.url()).toString(),
    finalUrl: page.url(),
    viewport: input.viewport,
    status: input.status,
    title: (await page.title().catch(() => '')).slice(0, 200),
    screenshot,
    consoleErrors: [...input.recorder.consoleErrors],
    pageErrors: [...input.recorder.pageErrors],
    failedRequests: [...input.recorder.failedRequests],
    layout: facts?.layout ?? { documentWidth: 0, viewportWidth: VIEWPORTS[input.viewport].width, horizontalOverflowPx: 0, issues: [{ kind: 'empty-page', detail: 'The page could not be inspected.', selector: 'body' }] },
    headings: facts?.headings ?? [],
    text: facts?.text ?? '',
    interactive: facts?.interactive ?? [],
    capturedAt: new Date().toISOString(),
  };
}

/** Semantic observation without a screenshot; refs are re-stamped on every call. */
export async function observe(page: Page, viewport: ViewportName): Promise<{ url: string; title: string; text: string; headings: string[]; interactive: InteractiveElement[] }> {
  await page.evaluate(NAME_SHIM).catch(() => undefined);
  const facts = await page.evaluate(inspectPage, { refAttribute: SNAPSHOT_REF_ATTRIBUTE, minTap: viewport === 'mobile' ? 32 : 0 }).catch(() => null);
  return { url: page.url(), title: (await page.title().catch(() => '')).slice(0, 200), text: facts?.text ?? '', headings: facts?.headings ?? [], interactive: facts?.interactive ?? [] };
}

type InspectResult = { documentHeight: number; layout: LayoutDiagnostics; headings: string[]; text: string; interactive: InteractiveElement[] };

/** Runs inside the page. Must stay self-contained. */
function inspectPage(options: { refAttribute: string; minTap: number }): InspectResult {
  const describe = (element: Element): string => {
    const id = element.id ? `#${element.id}` : '';
    const cls = typeof element.className === 'string' && element.className.trim() ? `.${element.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
    const text = (element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${element.tagName.toLowerCase()}${id}${cls}${text ? ` "${text}"` : ''}`;
  };
  const visible = (element: Element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.05 && rect.width > 0 && rect.height > 0;
  };
  // Mobile emulation zooms out to fit wide content, which widens innerWidth to the document; the layout viewport does not move.
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const documentWidth = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0);
  const issues: LayoutIssue[] = [];
  const overflow = Math.max(0, documentWidth - viewportWidth);
  if (overflow > 1) issues.push({ kind: 'horizontal-overflow', detail: `Document is ${documentWidth}px wide in a ${viewportWidth}px viewport.`, selector: 'html' });
  const all = Array.from(document.body?.querySelectorAll('*') ?? []).slice(0, 4_000);
  let offscreen = 0;
  for (const element of all) {
    if (offscreen >= 6) break;
    if (!visible(element)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.right > viewportWidth + 2 && rect.width < documentWidth + 1 && getComputedStyle(element).position !== 'fixed') {
      const parent = element.parentElement;
      if (parent && parent.getBoundingClientRect().right > viewportWidth + 2) continue;
      issues.push({ kind: 'offscreen-element', detail: `Extends ${Math.round(rect.right - viewportWidth)}px past the right edge.`, selector: describe(element) });
      offscreen += 1;
    }
  }
  const controls = Array.from(document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link]')).filter(visible).slice(0, 300);
  let covered = 0;
  let small = 0;
  for (const control of controls) {
    const rect = control.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
    const x = Math.min(viewportWidth - 1, Math.max(0, rect.left + rect.width / 2));
    const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
    const top = document.elementFromPoint(x, y);
    if (top && top !== control && !control.contains(top) && !top.contains(control) && covered < 5) {
      issues.push({ kind: 'covered-control', detail: `Covered by ${describe(top)}.`, selector: describe(control) });
      covered += 1;
    }
    if (options.minTap && (rect.width < options.minTap && rect.height < options.minTap) && small < 5) {
      issues.push({ kind: 'small-tap-target', detail: `${Math.round(rect.width)}x${Math.round(rect.height)}px tap target.`, selector: describe(control) });
      small += 1;
    }
  }
  let clipped = 0;
  for (const element of all) {
    if (clipped >= 5) break;
    if (!visible(element) || element.children.length > 0) continue;
    const style = getComputedStyle(element);
    if ((style.overflowX === 'hidden' || style.overflow === 'hidden') && style.textOverflow !== 'ellipsis' && element.scrollWidth > element.clientWidth + 2 && (element.textContent || '').trim().length > 3) {
      issues.push({ kind: 'clipped-text', detail: `Text is cut off (${element.scrollWidth}px content in ${element.clientWidth}px).`, selector: describe(element) });
      clipped += 1;
    }
  }
  for (const image of Array.from(document.images).slice(0, 200)) {
    if (image.complete && image.naturalWidth === 0 && visible(image)) {
      issues.push({ kind: 'broken-image', detail: `Image failed to load: ${(image.currentSrc || image.src).slice(0, 120)}`, selector: describe(image) });
      if (issues.filter(item => item.kind === 'broken-image').length >= 5) break;
    }
  }
  const text = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < 40) issues.push({ kind: 'empty-page', detail: `Only ${text.length} characters of visible text.`, selector: 'body' });
  const roleOf = (element: Element): string => {
    const explicit = element.getAttribute('role');
    if (explicit) return explicit;
    const tag = element.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button') return 'button';
      return 'textbox';
    }
    return tag;
  };
  const nameOf = (element: Element): string => {
    const aria = element.getAttribute('aria-label');
    if (aria) return aria;
    const labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy) return labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ');
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
      const label = element.labels?.[0]?.textContent;
      if (label) return label;
      if ('placeholder' in element && element.placeholder) return element.placeholder;
      return element.name || '';
    }
    return (element.textContent || '').trim() || element.getAttribute('title') || '';
  };
  const interactive: InteractiveElement[] = [];
  controls.slice(0, 80).forEach((element, index) => {
    const ref = `e${index + 1}`;
    element.setAttribute(options.refAttribute, ref);
    interactive.push({
      ref,
      role: roleOf(element),
      name: nameOf(element).replace(/\s+/g, ' ').trim().slice(0, 80),
      tag: element.tagName.toLowerCase(),
      type: element.getAttribute('type'),
      href: element.getAttribute('href'),
      disabled: (element as HTMLButtonElement).disabled === true || element.getAttribute('aria-disabled') === 'true',
    });
  });
  return {
    documentHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
    layout: { documentWidth, viewportWidth, horizontalOverflowPx: overflow, issues },
    headings: Array.from(document.querySelectorAll('h1, h2, h3')).filter(visible).slice(0, 20).map(item => `${item.tagName.toLowerCase()}: ${(item.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 100)}`),
    text: text.slice(0, 4_000),
    interactive,
  };
}
