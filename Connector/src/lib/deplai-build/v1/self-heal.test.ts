import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimVisible, credentialPlaceholders, journeyStepBudget, parseAction, REPEAT_LIMIT, REPEAT_NUDGE, substitute, trailingRepeats } from '../browser/journey';
import type { BrowserSnapshot } from '../browser/runtime';
import { snapshotFindings } from '../critics/deterministic';
import { visualEvaluatorModel, DEFAULT_VISUAL_EVALUATOR_MODEL } from '../critics/evaluators';
import { actionable, dedupeFindings, makeFinding, parseFindings, renderFindings, type Finding } from '../critics/findings';
import type { V1Preview } from './preview';
import { evaluateReadyGate, type GateInput } from './ready-gate';
import { MAX_HEAL_EPOCHS, runSelfHealingLoop, type EpochEvaluation, type HealDeps } from './self-heal';

function snapshot(overrides: Partial<BrowserSnapshot> = {}): BrowserSnapshot {
  return {
    route: '/', url: 'http://127.0.0.1:1/', finalUrl: 'http://127.0.0.1:1/', viewport: 'desktop', status: 200, title: 'Shop',
    screenshot: Buffer.alloc(10), consoleErrors: [], pageErrors: [], failedRequests: [],
    layout: { documentWidth: 1440, viewportWidth: 1440, horizontalOverflowPx: 0, issues: [] },
    headings: ['Shop'], text: 'Welcome to the shop', interactive: [], capturedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function preview(revisionId: string, overrides: Partial<V1Preview> = {}): V1Preview {
  return {
    previewId: `p-${revisionId}`, executionId: 'exec', userId: 'u', revisionId, status: 'healthy', origin: 'http://127.0.0.1:1',
    phases: [], failure: null, accounts: [], image: { runtime: 'deplai-nextjs-runtime:1.0.0', runtimeId: 'sha256:x', database: 'postgres' },
    startedAt: new Date(0).toISOString(), readyAt: new Date(0).toISOString(),
    ...overrides,
  } as V1Preview;
}

const overflow = (page = '/') => makeFinding('layout', { severity: 'MAJOR', category: 'horizontal-overflow', page, viewport: 'mobile', evidence: 'Document 520px wide at 390px', description: `${page} scrolls horizontally at mobile width.` });
const minor = makeFinding('visual', { severity: 'MINOR', category: 'spacing', page: '/', viewport: 'desktop', evidence: 'Cards touch', description: 'Card spacing is tight.' });

test('findings: schema rejects invalid evaluator entries and dedupes by fingerprint keeping the worst severity', () => {
  const { findings, rejected } = parseFindings('visual', '```json\n{"findings":[{"severity":"MAJOR","category":"contrast","page":"http://x/cart?a=1","evidence":"grey on grey","description":"Cart total text has low contrast."},{"severity":"CRITICAL","category":"x","evidence":"e","description":"d"}]}\n```');
  assert.equal(findings.length, 1);
  assert.equal(rejected, 1);
  assert.equal(findings[0].page, '/cart');
  assert.throws(() => parseFindings('visual', 'no json here'));
  const again = makeFinding('visual', { ...findings[0], severity: 'BLOCKING' });
  const deduped = dedupeFindings([findings[0], again, minor]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].severity, 'BLOCKING');
  assert.deepEqual(actionable(deduped).map(item => item.severity), ['BLOCKING']);
  assert.match(renderFindings(deduped), /1\. \[BLOCKING\] contrast on \/cart/);
});

test('deterministic critic: server errors, 404s, overflow and empty pages become findings; a clean page yields none', () => {
  assert.deepEqual(snapshotFindings(snapshot()), []);
  assert.equal(snapshotFindings(snapshot({ status: 500 }))[0].severity, 'BLOCKING');
  assert.equal(snapshotFindings(snapshot({ status: 404 }))[0].category, 'missing-page');
  const wide = snapshotFindings(snapshot({ viewport: 'mobile', layout: { documentWidth: 520, viewportWidth: 390, horizontalOverflowPx: 130, issues: [{ kind: 'offscreen-element', selector: 'table.orders', detail: 'right 520' }] } }));
  assert.equal(wide[0].category, 'horizontal-overflow');
  assert.equal(wide[0].severity, 'MAJOR');
  assert.match(wide[0].evidence, /table\.orders/);
  assert.equal(snapshotFindings(snapshot({ layout: { documentWidth: 1440, viewportWidth: 1440, horizontalOverflowPx: 0, issues: [{ kind: 'empty-page', selector: 'body', detail: '' }] } }))[0].severity, 'BLOCKING');
  assert.equal(snapshotFindings(snapshot({ pageErrors: ['TypeError: x is undefined'] }))[0].category, 'client-error');
});

test('journey agent: actions are allowlisted, credentials stay placeholders until fill, claims are checked against page text', () => {
  assert.deepEqual(parseAction('{"action":"click","ref":"e12"}'), { action: 'click', ref: 'e12' });
  assert.throws(() => parseAction('{"action":"click","ref":"#submit"}'));
  assert.throws(() => parseAction('{"action":"goto","path":"https://evil.example"}'));
  assert.throws(() => parseAction('{"action":"goto","path":"//evil.example"}'));
  assert.throws(() => parseAction('{"action":"press","key":"Control+W"}'));
  assert.deepEqual(parseAction('Thinking...\n{"action":"goto","path":"/cart"}'), { action: 'goto', path: '/cart' });
  const map = credentialPlaceholders([{ role: 'ADMIN', email: 'a@preview.deplai.local', password: 'secret-1' }, { role: 'USER', email: 'c@preview.deplai.local', password: 'secret-2' }]);
  assert.equal(substitute('$ADMIN_PASSWORD', map), 'secret-1');
  assert.equal(substitute('$USER_PASSWORD', map), 'secret-2');
  assert.equal(substitute('plain text', map), 'plain text');
  assert.equal(claimVisible('The cart shows "Blue Mug"', 'Your cart: Blue Mug x1').ok, true);
  assert.equal(claimVisible('The cart shows "Red Lamp"', 'Your cart: Blue Mug x1').ok, false);
  assert.equal(claimVisible('Order confirmation displayed', 'Thank you! Your order confirmation number is 42').ok, true);
});

test('journey agent: the action budget scales with the journey and repeated actions are detected', () => {
  assert.equal(journeyStepBudget({ steps: ['open catalog', 'open product'] }), 20);
  assert.equal(journeyStepBudget({ steps: ['sign in', 'open admin', 'create', 'edit', 'delete'] }), 25);
  assert.equal(journeyStepBudget({ steps: Array.from({ length: 12 }, (_, index) => `step ${index}`) }), 30);
  assert.equal(trailingRepeats([]), 0);
  assert.equal(trailingRepeats(['click e3 @ /', 'click e9 @ /p', 'click e9 @ /p', 'click e9 @ /p']), REPEAT_NUDGE);
  assert.equal(trailingRepeats(['click e9 @ /p', 'click e9 @ /q']), 1);
  assert.equal(trailingRepeats(['fill e2=a @ /f', 'fill e2=b @ /f']), 1, 'a fill with a new value is progress');
  assert.ok(REPEAT_LIMIT > REPEAT_NUDGE);
});

test('visual evaluator defaults to gemini flash lite and is configurable', () => {
  assert.equal(DEFAULT_VISUAL_EVALUATOR_MODEL, 'gemini:gemini-3.5-flash-lite');
  assert.equal(visualEvaluatorModel({}), DEFAULT_VISUAL_EVALUATOR_MODEL);
  assert.equal(visualEvaluatorModel({ DEPLAI_VISUAL_EVALUATOR_MODEL: 'openai:gpt-vision' }), 'openai:gpt-vision');
});

type Script = { evaluations: Finding[][]; changes?: boolean[] };

function scripted(script: Script) {
  const calls = { boot: [] as string[], repair: [] as Array<{ epoch: number; findings: Finding[] }>, released: [] as string[] };
  let revision = 0;
  const deps: HealDeps = {
    boot: async revisionId => { calls.boot.push(revisionId); return preview(revisionId); },
    evaluate: async (_preview, epoch): Promise<EpochEvaluation> => ({ findings: script.evaluations[epoch] ?? [], incomplete: null, evidence: {} }),
    repair: async (epoch, findings) => {
      calls.repair.push({ epoch, findings });
      const changed = script.changes?.[epoch - 1] ?? true;
      if (changed) revision += 1;
      return { changed, revisionId: changed ? `rev-${revision}` : `rev-${revision}`, code: 'TASK_COMPLETED', summary: 'fixed' };
    },
    release: async item => { calls.released.push(item.previewId); },
  };
  return { deps, calls };
}

test('self-heal: an overflow is repaired in one epoch on a child revision and the loop stops clean', async () => {
  const { deps, calls } = scripted({ evaluations: [[overflow('/admin/orders'), minor], [minor]] });
  const result = await runSelfHealingLoop('rev-0', deps);
  assert.equal(result.stop, 'clean');
  assert.deepEqual(calls.boot, ['rev-0', 'rev-1']);
  assert.equal(calls.repair.length, 1);
  assert.deepEqual(calls.repair[0].findings.map(item => item.category), ['horizontal-overflow'], 'MINOR findings are never sent to repair');
  assert.deepEqual(calls.released, ['p-rev-0']);
  assert.equal(result.revisionId, 'rev-1');
  assert.equal(result.preview?.revisionId, 'rev-1');
  assert.equal(result.findings.length, 1);
});

test('self-heal: bounded to three epochs; stops when a repair changes nothing', async () => {
  const persistent = { evaluations: [[overflow()], [overflow()], [overflow()], [overflow()], [overflow()]] };
  const budget = scripted(persistent);
  const spent = await runSelfHealingLoop('rev-0', { ...budget.deps, maxEpochs: 10 });
  assert.equal(spent.stop, 'budget');
  assert.equal(spent.epochs.length, MAX_HEAL_EPOCHS);
  assert.equal(budget.calls.repair.length, MAX_HEAL_EPOCHS - 1);

  const stuck = scripted({ ...persistent, changes: [false] });
  const stopped = await runSelfHealingLoop('rev-0', stuck.deps);
  assert.equal(stopped.stop, 'no-change');
  assert.equal(stopped.epochs.length, 1);
});

test('self-heal: generated build failures are repaired, infrastructure failures stop, cancellation is honoured', async () => {
  const failing = preview('rev-0', { status: 'failed', origin: null, failure: { code: 'PREVIEW_BUILD_FAILED', phase: 'build', message: 'next build failed', logTail: "Type error: Property 'price' does not exist", generatedCode: true } } as Partial<V1Preview>);
  const built = scripted({ evaluations: [[], []] });
  let first = true;
  const repaired = await runSelfHealingLoop('rev-0', { ...built.deps, boot: async id => { if (first) { first = false; return failing; } return preview(id); } });
  assert.equal(repaired.stop, 'clean');
  assert.equal(built.calls.repair[0].findings[0].category, 'build-failure');
  assert.match(built.calls.repair[0].findings[0].evidence, /price/);

  const infra = scripted({ evaluations: [] });
  const down = await runSelfHealingLoop('rev-0', { ...infra.deps, boot: async () => preview('rev-0', { status: 'failed', origin: null, failure: { code: 'PREVIEW_INFRASTRUCTURE', phase: 'database', message: 'postgres did not start', logTail: '', generatedCode: false } } as Partial<V1Preview>) });
  assert.equal(down.stop, 'infrastructure');
  assert.equal(infra.calls.repair.length, 0);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await runSelfHealingLoop('rev-0', { ...scripted({ evaluations: [] }).deps, signal: controller.signal });
  assert.equal(cancelled.stop, 'cancelled');
});

function gateInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    revisionId: 'rev-1', durable: true, preview: preview('rev-1'), homeRendered: { desktop: true, mobile: true },
    coreJourneyIds: ['browse'], journeys: [{ journeyId: 'browse', title: 'Browse', role: 'CUSTOMER', status: 'passed', reason: null, claim: 'x', steps: [], postconditions: [], finalUrl: '/', screenshot: null, pageErrors: [], modelCalls: 2, durationMs: 1 }],
    findings: [minor], evaluations: [], evaluationIncomplete: null,
    ...overrides,
  } as GateInput;
}

test('ready gate: ready only for a healthy preview of the durable revision with passing journeys and no BLOCKING finding', () => {
  const ready = evaluateReadyGate(gateInput());
  assert.equal(ready.ready, true, ready.blocking.join('\n'));
  assert.ok(ready.checks.some(item => item.id === 'legacy-checks' && !item.required));

  assert.equal(evaluateReadyGate(gateInput({ preview: preview('rev-0') })).ready, false, 'preview must be built from the gated revision');
  assert.equal(evaluateReadyGate(gateInput({ durable: false })).ready, false);
  assert.equal(evaluateReadyGate(gateInput({ homeRendered: { desktop: true, mobile: false } })).ready, false);
  assert.equal(evaluateReadyGate(gateInput({ journeys: [] })).ready, false, 'a core journey that did not run blocks');
  assert.equal(evaluateReadyGate(gateInput({ evaluationIncomplete: 'browser unavailable' })).ready, false, 'incomplete evaluation is never clean');
  const blocked = evaluateReadyGate(gateInput({ findings: [makeFinding('runtime', { severity: 'BLOCKING', category: 'server-error', page: '/cart', evidence: 'GET /cart -> 500', description: '/cart does not load.' })] }));
  assert.equal(blocked.ready, false);
  const major = evaluateReadyGate(gateInput({ findings: [overflow()], evaluations: [{ evaluator: 'visual', model: 'gemini:gemini-3.5-flash-lite', status: 'unavailable', findings: [], rejected: 0, reason: 'no credential', usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 0 }] }));
  assert.equal(major.ready, true, 'MAJOR findings and evaluator unavailability are advisory');
  assert.equal(major.advisories.length, 2);
});
