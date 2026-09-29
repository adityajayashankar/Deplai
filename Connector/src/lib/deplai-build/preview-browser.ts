import { createHash } from 'node:crypto';
import http from 'node:http';
import { previewBinding, previewDocument, previewIsCurrent, type PreviewBinding } from './preview-app';
import { encodePng, REVIEW_VIEWPORTS, shotsBelongToExecution, type PixelShot } from './pixel-critic';

export type VersionedCaptureRequest = {
  userId: string;
  previewId: string;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  executionId: string;
  interviewId: string;
  routes: string[];
};

export type RenderCapture = {
  status: 'captured';
  source: 'playwright';
  executionId: string;
  shots: PixelShot[];
  missingRoutes: string[];
} | {
  status: 'unavailable';
  reason: string;
} | {
  status: 'rejected';
  reason: string;
};

type RenderResponse = { status(): number } | null;
type RenderRoute = { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> };
type RenderPage = {
  goto(url: string, options: { waitUntil: 'commit'; timeout: number }): Promise<RenderResponse>;
  waitForFunction(fn: (...args: never[]) => unknown, arg: unknown, options: { timeout: number }): Promise<unknown>;
  evaluate<T>(fn: (...args: never[]) => T | Promise<T>, arg?: unknown): Promise<T>;
  screenshot(options: { type: 'png' }): Promise<Uint8Array>;
  route(pattern: string, handler: (route: RenderRoute) => Promise<void>): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  close(): Promise<void>;
};
type RenderBrowser = { newPage(options: { viewport: { width: number; height: number }; deviceScaleFactor?: number }): Promise<RenderPage>; close(): Promise<void> };

export type CaptureOptions = {
  launch?: () => Promise<RenderBrowser>;
  readinessTimeoutMs?: number;
  signal?: AbortSignal;
};

const shotsByExecution = new Map<string, PixelShot[]>();
let serverPromise: Promise<number> | null = null;
let renderServer: http.Server | null = null;
let sharedBrowser: Promise<RenderBrowser> | null = null;
const pngCache = new Map<string, Buffer>();

export function executionShots(executionId: string): PixelShot[] {
  return (shotsByExecution.get(executionId) ?? []).map(cloneShot);
}

export function replaceExecutionShots(executionId: string, shots: PixelShot[]): void {
  if (!shotsBelongToExecution(executionId, shots)) throw new Error('Screenshot execution does not match the review execution.');
  shotsByExecution.set(executionId, shots.map(cloneShot));
}

export function clearExecutionShots(executionId?: string): void {
  if (executionId) shotsByExecution.delete(executionId);
  else shotsByExecution.clear();
}

export async function closePreviewRuntime(): Promise<void> {
  const browser = sharedBrowser;
  sharedBrowser = null;
  if (browser) await browser.then(item => item.close()).catch(() => undefined);
  const server = renderServer;
  renderServer = null;
  serverPromise = null;
  if (!server) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1_500);
    server.closeAllConnections?.();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function captureVersionedPreview(input: VersionedCaptureRequest, options?: CaptureOptions): Promise<RenderCapture> {
  const timeout = options?.readinessTimeoutMs ?? 8000;
  let browser: RenderBrowser | null = null;
  let closeBrowser = false;
  try {
    const port = await ensurePreviewRenderServer();
    const opened = await openBrowser(options);
    browser = opened.browser;
    closeBrowser = opened.close;
    const routes = ['/', ...normalizeRoutes(input.routes)];
    const shots: PixelShot[] = [];
    const missingRoutes: string[] = [];
    for (const route of routes) {
      if (options?.signal?.aborted) return { status: 'unavailable', reason: 'Preview capture was cancelled.' };
      for (const viewport of REVIEW_VIEWPORTS) {
        if (options?.signal?.aborted) return { status: 'unavailable', reason: 'Preview capture was cancelled.' };
        const captured = await captureRoute(browser, port, input, route, viewport, timeout);
        if (captured.status === 'missing') {
          missingRoutes.push(route);
          break;
        }
        if (captured.status !== 'shot') return captured.result;
        shots.push(captured.shot);
      }
    }
    if (!shots.some(shot => shot.viewport === 'desktop' && shot.route === '/') || !shots.some(shot => shot.viewport === 'mobile' && shot.route === '/')) {
      return { status: 'unavailable', reason: 'Chromium did not capture both the desktop and mobile preview.' };
    }
    replaceExecutionShots(input.executionId, shots);
    return { status: 'captured', source: 'playwright', executionId: input.executionId, shots, missingRoutes };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Chromium did not capture the preview.';
    if (/Cannot find (?:package|module) ['"]playwright['"]|playwright.*not (?:installed|found)/i.test(message)) {
      return { status: 'unavailable', reason: 'Playwright is not installed, so pixel review did not run.' };
    }
    if (/Executable doesn't exist|browserType\.launch|Failed to launch (?:chromium|chrome)/i.test(message)) {
      return { status: 'unavailable', reason: 'Chromium is not installed for Playwright, so pixel review did not run. Run npm run browsers:install in Connector.' };
    }
    return { status: 'unavailable', reason: `Chromium failed: ${message}` };
  } finally {
    if (closeBrowser) await browser?.close().catch(() => undefined);
  }
}

/** Pixel buffers for tests that are not launching Chromium. Production review uses captureVersionedPreview. */
export function recordedPixelCapture(input: VersionedCaptureRequest, seed = 3): RenderCapture {
  const expected: PreviewBinding = {
    buildSpecId: input.buildSpecId,
    buildSpecVersion: input.buildSpecVersion,
    executionId: input.executionId,
    interviewId: input.interviewId,
    conversationId: input.conversationId,
  };
  if (!previewIsCurrent(input.previewId, input.userId, expected)) return { status: 'rejected', reason: 'Preview is stale and was not captured.' };
  const shots = REVIEW_VIEWPORTS.map(viewport => shotFromPng(input, viewport.viewport, viewport.width, viewport.height, patternedPng(viewport.width, viewport.height, seed), '/', false));
  return { status: 'captured', source: 'playwright', executionId: input.executionId, shots, missingRoutes: [] };
}

async function captureRoute(browser: RenderBrowser, port: number, input: VersionedCaptureRequest, route: string, viewport: { viewport: 'desktop' | 'mobile'; width: number; height: number }, timeout: number): Promise<{ status: 'shot'; shot: PixelShot } | { status: 'missing' } | { status: 'stop'; result: RenderCapture }> {
  const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 1 });
  try {
    page.setDefaultTimeout(timeout);
    const origin = `http://127.0.0.1:${port}/`;
    await page.route('**/*', async (handled) => {
      if (handled.request().url().startsWith(origin)) await handled.continue();
      else await handled.abort();
    });
    const target = `${renderUrl(port, input)}${route === '/' ? '' : route}`;
    const response = await page.goto(target, { waitUntil: 'commit', timeout });
    const status = response?.status() ?? 0;
    if (status === 409) return { status: 'stop', result: { status: 'rejected', reason: 'Preview is stale and was not captured.' } };
    if (status === 404) return { status: 'stop', result: { status: 'rejected', reason: 'Preview is unversioned and was not captured.' } };
    if (status !== 200) return { status: 'stop', result: { status: 'unavailable', reason: `Chromium failed: the preview responded ${status}.` } };
    try {
      await page.waitForFunction(() => document.documentElement.dataset.buildReady === 'true', undefined, { timeout });
    } catch {
      return { status: 'stop', result: { status: 'unavailable', reason: 'Chromium failed: the preview did not become ready.' } };
    }
    const identity = await page.evaluate(() => ({
      conversation: document.querySelector('meta[name="deplai-conversation"]')?.getAttribute('content') ?? '',
      spec: document.querySelector('meta[name="deplai-build-spec"]')?.getAttribute('content') ?? '',
      execution: document.querySelector('meta[name="deplai-execution"]')?.getAttribute('content') ?? '',
    }));
    if (identity.conversation !== input.conversationId || identity.spec !== `${input.buildSpecId}@${input.buildSpecVersion}` || identity.execution !== input.executionId) {
      return { status: 'stop', result: { status: 'rejected', reason: 'Preview identity does not match this execution.' } };
    }
    if (route !== '/') {
      const elementId = route.slice(1);
      const present = await page.evaluate((id) => Boolean(document.getElementById(String(id))), elementId);
      if (!present) return { status: 'missing' };
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    const png = Buffer.from(await page.screenshot({ type: 'png' }));
    return { status: 'shot', shot: shotFromPng(input, viewport.viewport, viewport.width, viewport.height, png, route, overflow) };
  } finally {
    await page.close().catch(() => undefined);
  }
}

function renderUrl(port: number, input: VersionedCaptureRequest): string {
  const params = new URLSearchParams({
    user: input.userId,
    conversation: input.conversationId,
    spec: input.buildSpecId,
    version: String(input.buildSpecVersion),
    execution: input.executionId,
    interview: input.interviewId,
  });
  return `http://127.0.0.1:${port}/preview/${input.previewId}?${params.toString()}`;
}

function ensurePreviewRenderServer(): Promise<number> {
  if (!serverPromise) {
    serverPromise = new Promise((resolve, reject) => {
      const server = http.createServer((request, response) => {
        let target: URL;
        try {
          target = new URL(request.url || '/', 'http://127.0.0.1');
        } catch {
          response.writeHead(400).end('unversioned');
          return;
        }
        const match = /^\/preview\/([0-9a-f-]{36})$/i.exec(target.pathname);
        if (!match) {
          response.writeHead(404).end('unversioned');
          return;
        }
        const previewId = match[1];
        const userId = target.searchParams.get('user') || '';
        const expected: PreviewBinding = {
          buildSpecId: target.searchParams.get('spec') || '',
          buildSpecVersion: Number(target.searchParams.get('version')),
          executionId: target.searchParams.get('execution') || '',
          interviewId: target.searchParams.get('interview') || '',
          conversationId: target.searchParams.get('conversation') || '',
        };
        const binding = previewBinding(previewId, userId);
        if (!binding) {
          response.writeHead(404, { 'Cache-Control': 'no-store' }).end('unversioned');
          return;
        }
        if (!previewIsCurrent(previewId, userId, expected)) {
          response.writeHead(409, { 'Cache-Control': 'no-store' }).end('stale');
          return;
        }
        const html = previewDocument(previewId, userId);
        if (!html) {
          response.writeHead(404, { 'Cache-Control': 'no-store' }).end('unversioned');
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, max-age=0',
          'X-Deplai-Build-Spec': `${binding.buildSpecId}@${binding.buildSpecVersion}`,
          'X-Deplai-Execution': binding.executionId,
          'X-Deplai-Conversation': binding.conversationId,
        }).end(html);
      });
      renderServer = server;
      server.unref();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Preview render server did not bind.'));
          return;
        }
        resolve(address.port);
      });
      server.on('error', reject);
    });
    serverPromise.catch(() => { serverPromise = null; });
  }
  return serverPromise;
}

async function openBrowser(options?: CaptureOptions): Promise<{ browser: RenderBrowser; close: boolean }> {
  if (options?.launch) return { browser: await options.launch(), close: true };
  if (!sharedBrowser) {
    sharedBrowser = import('playwright').then((loaded) => {
      const chromium = (loaded as unknown as { chromium?: { launch: (options: { headless: boolean }) => Promise<RenderBrowser> } }).chromium;
      if (!chromium) throw new Error('Playwright did not provide Chromium.');
      return chromium.launch({ headless: true });
    }).catch((error: unknown) => {
      sharedBrowser = null;
      throw error;
    });
  }
  return { browser: await sharedBrowser, close: false };
}

function shotFromPng(input: VersionedCaptureRequest, viewport: 'desktop' | 'mobile', width: number, height: number, png: Buffer, route: string, overflow: boolean): PixelShot {
  return {
    executionId: input.executionId,
    conversationId: input.conversationId,
    buildSpecId: input.buildSpecId,
    buildSpecVersion: input.buildSpecVersion,
    previewId: input.previewId,
    viewport,
    route,
    width,
    height,
    sha256: createHash('sha256').update(png).digest('hex'),
    byteLength: png.length,
    overflow,
    png,
  };
}

function patternedPng(width: number, height: number, seed: number): Buffer {
  const key = `${width}x${height}:${seed}`;
  const cached = pngCache.get(key);
  if (cached) return cached;
  const png = encodePng(width, height, (x, y) => [(x + seed * 17) % 256, (y * 3 + seed) % 256, (seed * 29 + x) % 256]);
  pngCache.set(key, png);
  return png;
}

function normalizeRoutes(routes: string[]): string[] {
  const unique: string[] = [];
  for (const route of routes) {
    if (!/^#[A-Za-z0-9_-]+$/.test(route) || unique.includes(route)) continue;
    unique.push(route);
  }
  return unique.slice(0, 6);
}

function cloneShot(shot: PixelShot): PixelShot {
  return { ...shot, png: Buffer.from(shot.png) };
}
