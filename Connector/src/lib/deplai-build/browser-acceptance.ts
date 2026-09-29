import { createHash } from 'node:crypto';
import type { Browser, Page } from 'playwright';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import type { AcceptanceStep } from './acceptance-plan';
import { REVIEW_VIEWPORTS, type PixelShot } from './pixel-critic';
import { healthyPreview } from './preview-registry';
import { PREVIEW_TIMEOUTS } from './preview-runtime-types';

export type StepHandler = (input: { page: Page; browser: Browser; origin: string; stepId: string }) => Promise<{ ok: boolean; detail: string }>;

export type AcceptanceFlow = {
  flow: string;
  status: 'passed' | 'failed';
  steps: string[];
  requests: Array<{ url: string; status: number }>;
  consoleErrors: string[];
  screenshotIds: string[];
};

export type AcceptanceReport = {
  ok: boolean;
  cancelled: boolean;
  previewId: string;
  executionId: string;
  revisionId: string;
  origin: string;
  steps: Array<{ id: string; status: 'passed' | 'failed'; detail: string }>;
  requests: Array<{ url: string; status: number }>;
  consoleErrors: string[];
  screenshotIds: string[];
  shots: PixelShot[];
  flows: AcceptanceFlow[];
  accessibility: Array<{ viewport: 'desktop' | 'mobile'; engineVersion: string; violations: Array<{ id: string; impact: string; nodes: number }> ; error?: string }>;
};

const BENIGN = [
  /favicon\.ico/i,
  /React DevTools/i,
  /Download the React DevTools/i,
  /Failed to load resource: the server responded with a status of 403 \(Forbidden\)/i,
  /Failed to load resource: the server responded with a status of 401 \(Unauthorized\)/i,
];
let openBrowsers = 0;

export function openBrowserCount(): number {
  return openBrowsers;
}

export function isBenignBrowserNoise(text: string): boolean {
  return BENIGN.some(pattern => pattern.test(text));
}

export async function browserRuntimeAvailable(): Promise<{ ok: boolean; summary: string }> {
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true });
    openBrowsers += 1;
    return { ok: true, summary: 'Chromium launched.' };
  } catch (error) {
    return { ok: false, summary: error instanceof Error ? error.message : 'Chromium did not launch.' };
  } finally {
    if (browser) {
      openBrowsers = Math.max(0, openBrowsers - 1);
      await browser.close().catch(() => undefined);
    }
  }
}

export async function launchPreviewProbe(previewId: string): Promise<{ ok: boolean; launched: boolean; summary: string }> {
  const live = healthyPreview(previewId);
  if (!live) return { ok: false, launched: false, summary: 'Preview is not registered for browser verification.' };
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true });
    openBrowsers += 1;
    const page = await browser.newPage();
    const response = await page.goto(`${live.origin}/health`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    const headers = response?.headers() ?? {};
    const shot = await page.screenshot({ type: 'png' });
    const matched = headers['x-deplai-preview'] === live.previewId
      && headers['x-deplai-execution'] === live.executionId
      && headers['x-deplai-revision'] === live.revisionId;
    return {
      ok: matched && shot.byteLength > 32,
      launched: true,
      summary: matched ? `Preview ${live.previewId} identity matched.` : 'Preview identity headers did not match.',
    };
  } catch (error) {
    return { ok: false, launched: true, summary: error instanceof Error ? error.message : 'Browser probe failed.' };
  } finally {
    if (browser) {
      openBrowsers = Math.max(0, openBrowsers - 1);
      await browser.close().catch(() => undefined);
    }
  }
}

export async function executeAcceptancePlan(input: {
  plan: AcceptanceStep[];
  origin: string;
  previewId: string;
  executionId: string;
  revisionId: string;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  handlers: Record<string, StepHandler>;
  signal?: AbortSignal;
}): Promise<AcceptanceReport> {
  const report = emptyReport(input);
  const live = healthyPreview(input.previewId);
  if (!live || live.origin !== input.origin || live.executionId !== input.executionId || live.revisionId !== input.revisionId) {
    report.steps.push({ id: 'preview-identity', status: 'failed', detail: 'Preview identity does not match the running runtime.' });
    report.flows.push(flow('preview-identity', 'failed', ['Preview identity does not match the running runtime.'], report));
    return report;
  }
  let browser: Browser | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREVIEW_TIMEOUTS.browserFlowMs);
  const stop = () => controller.abort();
  input.signal?.addEventListener('abort', stop, { once: true });
  try {
    browser = await chromium.launch({ headless: true });
    openBrowsers += 1;
    const onAbort = () => { void browser?.close(); };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    watch(page, report);
    if (controller.signal.aborted) {
      report.cancelled = true;
      return report;
    }
    const identity = await assertPreviewIdentity(page, input);
    if (!identity.ok) {
      report.steps.push({ id: 'preview-identity', status: 'failed', detail: identity.detail });
      report.flows.push(flow('preview-identity', 'failed', [identity.detail], report));
      return report;
    }
    await page.goto(input.origin, { waitUntil: 'domcontentloaded' });
    let desktop: PixelShot | null = null;
    for (const step of input.plan) {
      if (controller.signal.aborted) {
        report.cancelled = true;
        report.steps.push({ id: step.id, status: 'failed', detail: 'Browser acceptance was cancelled.' });
        break;
      }
      if (step.viewport === 'mobile' && !desktop) {
        report.accessibility.push(await scanAccessibility(page, 'desktop'));
        desktop = await capture(page, input, 'desktop');
        report.shots.push(desktop);
      }
      const size = REVIEW_VIEWPORTS.find(viewport => viewport.viewport === step.viewport) ?? REVIEW_VIEWPORTS[0];
      await page.setViewportSize({ width: size.width, height: size.height });
      const handler = input.handlers[step.id];
      const result = handler
        ? await handler({ page, browser, origin: input.origin, stepId: step.id }).catch(error => ({ ok: false, detail: error instanceof Error ? error.message : 'Acceptance step failed.' }))
        : { ok: false, detail: `No acceptance handler for ${step.id}.` };
      const overflow = await measureOverflow(page);
      const passed = Boolean(result?.ok) && !overflow;
      const detail = overflow ? `${result?.detail ?? ''} Horizontal overflow is present.` : (result?.detail ?? 'Acceptance step returned no result.');
      report.steps.push({ id: step.id, status: passed ? 'passed' : 'failed', detail });
      if (step.viewport === 'mobile') {
        report.accessibility.push(await scanAccessibility(page, 'mobile'));
        report.shots.push(await capture(page, input, 'mobile'));
      }
    }
    if (!input.plan.some(step => step.viewport === 'mobile') && !report.shots.some(shot => shot.viewport === 'mobile')) {
      report.steps.push({ id: 'mobile', status: 'failed', detail: 'Mobile viewport was not exercised.' });
    }
  } catch (error) {
    if (controller.signal.aborted || input.signal?.aborted) report.cancelled = true;
    report.steps.push({ id: 'browser', status: 'failed', detail: error instanceof Error ? error.message : 'Browser acceptance failed.' });
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', stop);
    if (browser) {
      openBrowsers = Math.max(0, openBrowsers - 1);
      await browser.close().catch(() => undefined);
    }
  }
  report.screenshotIds = report.shots.map(shot => shot.sha256);
  const accessibilityFailures = report.accessibility.flatMap(item => item.error ? [`${item.viewport}: ${item.error}`] : item.violations.filter(violation => violation.impact === 'serious' || violation.impact === 'critical').map(violation => `${item.viewport}: ${violation.id} (${violation.impact}, ${violation.nodes} nodes)`));
  report.steps.push({ id: 'accessibility', status: report.accessibility.some(item => item.viewport === 'desktop') && report.accessibility.some(item => item.viewport === 'mobile') && !accessibilityFailures.length ? 'passed' : 'failed', detail: accessibilityFailures.length ? accessibilityFailures.slice(0, 8).join('; ') : `axe-core scanned ${report.accessibility.map(item => item.viewport).join(' and ')}.` });
  report.flows = report.steps.map(step => flow(step.id, step.status, [step.detail], report));
  const noisy = report.consoleErrors.filter(item => !isBenignBrowserNoise(item));
  report.consoleErrors = noisy;
  const desktop = report.shots.find(shot => shot.viewport === 'desktop' && !shot.overflow);
  const mobile = report.shots.find(shot => shot.viewport === 'mobile' && !shot.overflow);
  report.ok = !report.cancelled
    && report.steps.length > 0
    && report.steps.every(step => step.status === 'passed')
    && noisy.length === 0
    && Boolean(desktop && mobile);
  return report;
}

async function assertPreviewIdentity(page: Page, input: { origin: string; previewId: string; executionId: string; revisionId: string }): Promise<{ ok: boolean; detail: string }> {
  const response = await page.goto(`${input.origin}/__deplai/health`, { waitUntil: 'domcontentloaded' });
  if (response?.status() !== 200) return { ok: false, detail: 'The preview identity endpoint is unavailable.' };
  const headers = response?.headers() ?? {};
  if (headers['x-deplai-preview'] !== input.previewId || headers['x-deplai-execution'] !== input.executionId || headers['x-deplai-revision'] !== input.revisionId) {
    return { ok: false, detail: 'Preview response identity does not match this execution.' };
  }
  const body = await response?.json().catch(() => null) as { previewId?: string; executionId?: string; revisionId?: string } | null;
  if (!body || body.previewId !== input.previewId || body.executionId !== input.executionId || body.revisionId !== input.revisionId) {
    return { ok: false, detail: 'Preview health payload does not match this execution.' };
  }
  return { ok: true, detail: 'Preview identity matched.' };
}

async function capture(page: Page, input: { executionId: string; conversationId: string; buildSpecId: string; buildSpecVersion: number; previewId: string }, viewport: 'desktop' | 'mobile'): Promise<PixelShot> {
  const size = REVIEW_VIEWPORTS.find(item => item.viewport === viewport) ?? REVIEW_VIEWPORTS[0];
  await page.setViewportSize({ width: size.width, height: size.height });
  const png = await page.screenshot({ type: 'png' });
  const overflow = await measureOverflow(page);
  return {
    executionId: input.executionId,
    conversationId: input.conversationId,
    buildSpecId: input.buildSpecId,
    buildSpecVersion: input.buildSpecVersion,
    previewId: input.previewId,
    viewport,
    route: '/',
    width: size.width,
    height: size.height,
    sha256: createHash('sha256').update(png).digest('hex'),
    byteLength: png.byteLength,
    overflow,
    png,
  };
}

export async function measureOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
}

function watch(page: Page, report: AcceptanceReport): void {
  page.on('console', message => {
    if (message.type() === 'error' && !isBenignBrowserNoise(message.text())) report.consoleErrors.push(message.text().slice(0, 500));
  });
  page.on('pageerror', error => {
    if (!isBenignBrowserNoise(error.message)) report.consoleErrors.push(error.message.slice(0, 500));
  });
  page.on('requestfailed', request => {
    const text = request.failure()?.errorText ?? '';
    if (/ERR_ABORTED/i.test(text) || /favicon/i.test(request.url())) return;
    report.consoleErrors.push(`${request.url()} ${text}`.slice(0, 500));
  });
  page.on('response', response => {
    report.requests.push({ url: response.url(), status: response.status() });
    if (response.status() >= 500) report.consoleErrors.push(`HTTP ${response.status()} ${response.url()}`.slice(0, 500));
    if (response.status() === 404 && !/favicon/i.test(response.url())) report.consoleErrors.push(`HTTP 404 ${response.url()}`.slice(0, 500));
  });
}

function emptyReport(input: { previewId: string; executionId: string; revisionId: string; origin: string }): AcceptanceReport {
  return {
    ok: false,
    cancelled: false,
    previewId: input.previewId,
    executionId: input.executionId,
    revisionId: input.revisionId,
    origin: input.origin,
    steps: [],
    requests: [],
    consoleErrors: [],
    screenshotIds: [],
    shots: [],
    flows: [],
    accessibility: [],
  };
}

async function scanAccessibility(page: Page, viewport: 'desktop' | 'mobile'): Promise<AcceptanceReport['accessibility'][number]> {
  try {
    const result = await new AxeBuilder({ page }).analyze();
    return {
      viewport,
      engineVersion: result.testEngine.version,
      violations: result.violations.map(item => ({ id: item.id, impact: item.impact ?? 'unknown', nodes: item.nodes.length })),
    };
  } catch (error) {
    return { viewport, engineVersion: 'unavailable', violations: [], error: error instanceof Error ? error.message.slice(0, 300) : 'axe-core failed.' };
  }
}

function flow(id: string, status: 'passed' | 'failed', steps: string[], report: AcceptanceReport): AcceptanceFlow {
  return { flow: id, status, steps, requests: [...report.requests], consoleErrors: [...report.consoleErrors], screenshotIds: [...report.screenshotIds] };
}
