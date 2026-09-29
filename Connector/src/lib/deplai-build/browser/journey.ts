import type { Page } from 'playwright';
import type { AgentModel } from '../agent-model';
import { JOURNEY_AGENT_PROMPT } from '../agent-os/prompts/critics';
import { wrapUntrusted } from '../agent-os/context/assembler';
import type { PreviewAccount } from '../v1/preview';
import type { AcceptanceJourney } from '../v1/product-spec';
import { observe, recordPage, settle, SNAPSHOT_REF_ATTRIBUTE, type BrowserRuntime } from './runtime';

/**
 * GLM-driven journey agent. The model chooses one semantic action per turn; Deplai
 * executes it in Playwright and decides success with deterministic postconditions, never
 * on the model's word alone. Passwords are never sent to the model.
 */

export type JourneyStep = { action: string; detail: string; ok: boolean; url: string };
export type Postcondition = { name: string; ok: boolean; detail: string };

export type JourneyResult = {
  journeyId: string;
  title: string;
  role: string;
  status: 'passed' | 'failed' | 'blocked';
  reason: string | null;
  claim: string | null;
  steps: JourneyStep[];
  postconditions: Postcondition[];
  finalUrl: string;
  screenshot: Buffer | null;
  pageErrors: string[];
  modelCalls: number;
  durationMs: number;
  /** Runs of this journey in the epoch; a failure without postcondition evidence is rerun once to confirm it. */
  attempts?: number;
};

type Action =
  | { action: 'click'; ref: string }
  | { action: 'fill'; ref: string; value: string }
  | { action: 'select'; ref: string; value: string }
  | { action: 'press'; key: string }
  | { action: 'goto'; path: string }
  | { action: 'back' }
  | { action: 'scroll' }
  | { action: 'done'; claim: string }
  | { action: 'fail'; reason: string };

const KEYS = new Set(['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'Space']);
const MUTATING = /\b(add|create|save|submit|update|edit|delete|remove|checkout|place|book|reserve|register|sign ?up|purchase|order|assign|move|schedule|restock|adjust)\b/i;
const REF = /^e\d{1,3}$/;

export function parseAction(output: string): Action {
  const text = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON action');
  const value = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  const str = (key: string, max = 300) => (typeof value[key] === 'string' ? (value[key] as string).slice(0, max) : '');
  switch (value.action) {
    case 'click': if (REF.test(str('ref'))) return { action: 'click', ref: str('ref') }; break;
    case 'fill': if (REF.test(str('ref'))) return { action: 'fill', ref: str('ref'), value: str('value', 500) }; break;
    case 'select': if (REF.test(str('ref'))) return { action: 'select', ref: str('ref'), value: str('value', 200) }; break;
    case 'press': if (KEYS.has(str('key'))) return { action: 'press', key: str('key') }; break;
    case 'goto': if (/^\/(?!\/)[^\s\\]*$/.test(str('path'))) return { action: 'goto', path: str('path') }; break;
    case 'back': return { action: 'back' };
    case 'scroll': return { action: 'scroll' };
    case 'done': return { action: 'done', claim: str('claim', 500) };
    case 'fail': return { action: 'fail', reason: str('reason', 500) };
  }
  throw new Error(`Invalid action: ${JSON.stringify(value).slice(0, 200)}`);
}

/** Multi-part journeys (create, then edit, then delete) need more actions than a single lookup. */
export function journeyStepBudget(journey: Pick<AcceptanceJourney, 'steps'>): number {
  return Math.min(30, Math.max(20, journey.steps.length * 5));
}

export const REPEAT_NUDGE = 3;
export const REPEAT_LIMIT = 6;

/** How many times the latest action signature repeats at the end of the list. */
export function trailingRepeats(signatures: string[]): number {
  const last = signatures.at(-1);
  let count = 0;
  for (let index = signatures.length - 1; index >= 0 && signatures[index] === last; index -= 1) count += 1;
  return last === undefined ? 0 : count;
}

export function credentialPlaceholders(accounts: PreviewAccount[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const account of accounts) {
    const prefix = account.role === 'ADMIN' ? 'ADMIN' : 'USER';
    map[`$${prefix}_EMAIL`] = account.email;
    map[`$${prefix}_PASSWORD`] = account.password;
  }
  return map;
}

export function substitute(value: string, placeholders: Record<string, string>): string {
  return placeholders[value.trim()] ?? value;
}

/** A claim passes when the text it quotes, or most of its significant words, are visible on the page. */
export function claimVisible(claim: string, pageText: string): { ok: boolean; detail: string } {
  const haystack = pageText.toLowerCase().replace(/\s+/g, ' ');
  const quoted = [...claim.matchAll(/["“']([^"”']{3,80})["”']/g)].map(match => match[1].toLowerCase().trim());
  if (quoted.length) {
    const found = quoted.filter(item => haystack.includes(item));
    return { ok: found.length > 0, detail: found.length ? `Visible: "${found[0]}"` : `None of the quoted texts are visible: ${quoted.slice(0, 3).map(item => `"${item}"`).join(', ')}` };
  }
  const words = [...new Set(claim.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(word => word.length > 3 && !['page', 'shows', 'now', 'with', 'that', 'this', 'there', 'visible', 'displayed', 'successfully'].includes(word)))];
  if (!words.length) return { ok: false, detail: 'The claim names nothing checkable.' };
  const hits = words.filter(word => haystack.includes(word));
  return { ok: hits.length / words.length >= 0.6, detail: `${hits.length}/${words.length} claim words visible` };
}

function accountBlock(accounts: PreviewAccount[]): string {
  if (!accounts.length) return 'No preview accounts.';
  return accounts.map(account => `${account.role === 'ADMIN' ? 'Admin' : 'Customer'} account: email ${account.email}, password $${account.role === 'ADMIN' ? 'ADMIN' : 'USER'}_PASSWORD`).join('\n');
}

export async function runJourney(input: {
  runtime: BrowserRuntime;
  journey: AcceptanceJourney;
  accounts: PreviewAccount[];
  model: AgentModel;
  modelId: string;
  maxSteps?: number;
  signal?: AbortSignal;
}): Promise<JourneyResult> {
  const started = Date.now();
  const { journey } = input;
  const maxSteps = input.maxSteps ?? journeyStepBudget(journey);
  const placeholders = credentialPlaceholders(input.accounts);
  const context = await input.runtime.context('desktop');
  const steps: JourneyStep[] = [];
  let modelCalls = 0;
  const mutations: Array<{ method: string; status: number }> = [];
  let lastDocumentStatus: number | null = null;
  const result = (status: JourneyResult['status'], reason: string | null, claim: string | null, postconditions: Postcondition[], page: Page | null, screenshot: Buffer | null, pageErrors: string[]): JourneyResult => ({
    journeyId: journey.id, title: journey.title, role: journey.role, status, reason, claim, steps, postconditions, finalUrl: page?.url() ?? '', screenshot, pageErrors, modelCalls, durationMs: Date.now() - started,
  });
  try {
    const page = await context.newPage();
    const recorder = recordPage(page, input.runtime.origin);
    page.on('response', response => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) lastDocumentStatus = response.status();
      if (!response.url().startsWith(input.runtime.origin)) return;
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) mutations.push({ method: request.method(), status: response.status() });
    });
    await page.goto(`${input.runtime.origin}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
    await settle(page);
    const history: string[] = [];
    const signatures: string[] = [];
    for (let turn = 0; turn < maxSteps; turn += 1) {
      if (input.signal?.aborted) return result('blocked', 'cancelled', null, [], page, null, recorder.pageErrors);
      const repeats = trailingRepeats(signatures);
      if (repeats >= REPEAT_LIMIT) {
        const screenshot = await page.screenshot({ type: 'png' }).catch(() => null);
        return result('failed', `The journey agent repeated the same action ${repeats} times without progress (${signatures.at(-1)}).`, null, [], page, screenshot, recorder.pageErrors);
      }
      const view = await observe(page, 'desktop');
      const pathOnly = view.url.startsWith(input.runtime.origin) ? view.url.slice(input.runtime.origin.length) || '/' : view.url;
      const user = [
        `JOURNEY ${journey.id}: ${journey.title}`,
        `Role: ${journey.role}. Goal: ${journey.goal}`,
        `Expected steps: ${journey.steps.join(' -> ')}`,
        `Expected outcome: ${journey.outcome}`,
        accountBlock(input.accounts),
        `Turn ${turn + 1} of ${maxSteps}. Previous actions: ${history.slice(-8).join(' | ') || 'none'}`,
        ...(repeats >= REPEAT_NUDGE ? [`REPEATED: your last ${repeats} actions were the same (${signatures.at(-1)}). Repeating it will not help. If this page already shows the expected outcome, say done with what it shows; otherwise use a different control, or fail.`] : []),
        '',
        wrapUntrusted('browser-snapshot', [
          `URL: ${pathOnly}`,
          `Title: ${view.title}`,
          `Headings: ${view.headings.slice(0, 10).join(' | ')}`,
          'Interactive elements:',
          ...view.interactive.map(item => `${item.ref} ${item.role} "${item.name}"${item.href ? ` href=${item.href}` : ''}${item.disabled ? ' (disabled)' : ''}`),
          `Visible text: ${view.text.slice(0, 4_000)}`,
        ].join('\n')),
      ].join('\n');
      let action: Action;
      try {
        modelCalls += 1;
        const turnOutput = await input.model.complete({ model: input.modelId, messages: [{ role: 'system', content: JOURNEY_AGENT_PROMPT.text }, { role: 'user', content: user }], signal: input.signal ?? new AbortController().signal, timeoutMs: 90_000, maxTokens: 600, maxAttempts: 2 });
        action = parseAction(turnOutput.text);
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 200) : 'model error';
        if (/No JSON action|Invalid action/.test(message) && turn < maxSteps - 1) {
          history.push(`invalid action (${message})`);
          continue;
        }
        return result('blocked', `Journey agent unavailable: ${message}`, null, [], page, null, recorder.pageErrors);
      }
      if (action.action === 'fail') {
        steps.push({ action: 'fail', detail: action.reason, ok: false, url: pathOnly });
        const screenshot = await page.screenshot({ type: 'png' }).catch(() => null);
        return result('failed', action.reason || 'The journey agent could not complete the journey.', null, [], page, screenshot, recorder.pageErrors);
      }
      if (action.action === 'done') {
        const final = await observe(page, 'desktop');
        const visible = claimVisible(action.claim, `${final.title}\n${final.headings.join('\n')}\n${final.text}`);
        const postconditions: Postcondition[] = [
          { name: 'claim-visible', ok: visible.ok, detail: visible.detail },
          { name: 'acted', ok: steps.some(step => step.ok), detail: `${steps.filter(step => step.ok).length} successful action(s)` },
          { name: 'no-uncaught-errors', ok: recorder.pageErrors.length === 0, detail: recorder.pageErrors.slice(0, 2).join(' | ') || 'none' },
          { name: 'page-ok', ok: lastDocumentStatus === null || lastDocumentStatus < 400, detail: `last document status ${lastDocumentStatus ?? 'n/a'}` },
        ];
        if (MUTATING.test(`${journey.title} ${journey.goal} ${journey.outcome}`)) {
          const succeeded = mutations.filter(item => item.status < 400);
          postconditions.push({ name: 'state-changed', ok: succeeded.length > 0, detail: succeeded.length ? `${succeeded.length} successful write request(s)` : `no successful write request (${mutations.map(item => `${item.method} ${item.status}`).join(', ') || 'none sent'})` });
        }
        const failed = postconditions.filter(item => !item.ok);
        steps.push({ action: 'done', detail: action.claim, ok: failed.length === 0, url: pathOnly });
        const screenshot = await page.screenshot({ type: 'png', fullPage: false }).catch(() => null);
        return result(failed.length ? 'failed' : 'passed', failed.length ? `Postconditions failed: ${failed.map(item => `${item.name} (${item.detail})`).join('; ')}` : null, action.claim, postconditions, page, screenshot, recorder.pageErrors);
      }
      const step = await execute(page, action, placeholders, input.runtime.origin);
      signatures.push(`${action.action} ${'ref' in action ? action.ref : 'path' in action ? action.path : 'key' in action ? action.key : ''}${'value' in action ? `=${action.value.slice(0, 40)}` : ''} @ ${pathOnly}`);
      steps.push({ ...step, url: pathOnly });
      history.push(`${step.action} ${step.detail}${step.ok ? '' : ' [failed]'}`);
      await settle(page);
    }
    const screenshot = await page.screenshot({ type: 'png' }).catch(() => null);
    return result('failed', `The journey did not reach its outcome within ${maxSteps} actions.`, null, [], page, screenshot, recorder.pageErrors);
  } catch (error) {
    return result('blocked', error instanceof Error ? error.message.slice(0, 300) : 'Journey failed to run', null, [], null, null, []);
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function execute(page: Page, action: Exclude<Action, { action: 'done' } | { action: 'fail' }>, placeholders: Record<string, string>, origin: string): Promise<Omit<JourneyStep, 'url'>> {
  const target = (ref: string) => page.locator(`[${SNAPSHOT_REF_ATTRIBUTE}="${ref}"]`).first();
  try {
    switch (action.action) {
      case 'click':
        await target(action.ref).click({ timeout: 8_000 });
        return { action: 'click', detail: action.ref, ok: true };
      case 'fill': {
        const value = substitute(action.value, placeholders);
        await target(action.ref).fill(value, { timeout: 8_000 });
        return { action: 'fill', detail: `${action.ref}=${value === action.value ? JSON.stringify(action.value.slice(0, 60)) : action.value.trim()}`, ok: true };
      }
      case 'select':
        await target(action.ref).selectOption({ label: action.value }, { timeout: 8_000 }).catch(() => target(action.ref).selectOption(action.value, { timeout: 8_000 }));
        return { action: 'select', detail: `${action.ref}=${JSON.stringify(action.value.slice(0, 60))}`, ok: true };
      case 'press':
        await page.keyboard.press(action.key === 'Space' ? ' ' : action.key);
        return { action: 'press', detail: action.key, ok: true };
      case 'goto':
        await page.goto(`${origin}${action.path}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        return { action: 'goto', detail: action.path, ok: true };
      case 'back':
        await page.goBack({ timeout: 15_000 });
        return { action: 'back', detail: '', ok: true };
      case 'scroll':
        await page.mouse.wheel(0, 700);
        return { action: 'scroll', detail: '', ok: true };
    }
  } catch (error) {
    return { action: action.action, detail: `${'ref' in action ? action.ref : ''} ${error instanceof Error ? error.message.split('\n')[0].slice(0, 160) : 'failed'}`.trim(), ok: false };
  }
}
