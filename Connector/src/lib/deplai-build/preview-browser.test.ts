import { createHash } from 'node:crypto';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { clarify } from './assumption-policy';
import { compileBuildSpec } from './build-spec';
import { BuildBlocked, runBuildPipeline } from './build-pipeline';
import { directionFromSpec } from './design-direction';
import { critiqueRenderedPixels, encodePng, inspectPng, planVisualRepair, shotsBelongToExecution, visualCriticPrompt, type PixelShot } from './pixel-critic';
import { captureVersionedPreview, clearExecutionShots, closePreviewRuntime, executionShots, replaceExecutionShots, type VersionedCaptureRequest } from './preview-browser';
import { attachPreviewDocument, replacePreviewExecution, servePreview, type PreviewBinding } from './preview-app';
import { acceptInterview } from './product-interview';

const guidelines = { project_name: 'Deplai VPS Hosting', app_type: 'hosting', design_archetype: 'Clean corporate', theme: 'Paper', color_palette: {}, typography: {}, layout_and_navigation: {}, scenes: [{ id: 'plans', title: 'Plans' }], instructions_to_main_agent: ['Use the Deplai brand.'] };

after(() => closePreviewRuntime());

function bindingFor(executionId: string, conversationId: string): PreviewBinding {
  return { buildSpecId: 'spec-visual', buildSpecVersion: 2, executionId, interviewId: 'interview-visual', conversationId };
}

function readyDocument(binding: PreviewBinding, body = '<h1>Hosting</h1><section id="plans">Plans</section><section id="next">Next</section>') {
  return `<!doctype html><html><head><meta name="deplai-conversation" content="${binding.conversationId}"><meta name="deplai-build-spec" content="${binding.buildSpecId}@${binding.buildSpecVersion}"><meta name="deplai-execution" content="${binding.executionId}"></head><body>${body}<script>document.documentElement.dataset.buildReady='true'</script></body></html>`;
}

function publish(userId: string, executionId: string, conversationId: string, body?: string, ready = true) {
  const binding = bindingFor(executionId, conversationId);
  const html = ready
    ? readyDocument(binding, body)
    : `<!doctype html><html><head><meta name="deplai-conversation" content="${binding.conversationId}"><meta name="deplai-build-spec" content="${binding.buildSpecId}@${binding.buildSpecVersion}"><meta name="deplai-execution" content="${binding.executionId}"></head><body>${body ?? '<h1>Hosting</h1>'}</body></html>`;
  const opened = servePreview(userId, html, [], binding);
  assert.equal(attachPreviewDocument(opened.id, userId, html), true);
  const request: VersionedCaptureRequest = { userId, previewId: opened.id, ...binding, routes: ['#plans', '#next'] };
  return { request, id: opened.id };
}

function shot(executionId: string, viewport: 'desktop' | 'mobile', png: Buffer): PixelShot {
  const viewportSize = viewport === 'desktop' ? { width: 1440, height: 900 } : { width: 390, height: 844 };
  return {
    executionId,
    conversationId: 'conv-unit',
    buildSpecId: 'spec-unit',
    buildSpecVersion: 1,
    previewId: 'preview-unit',
    viewport,
    route: '/',
    width: viewportSize.width,
    height: viewportSize.height,
    sha256: createHash('sha256').update(png).digest('hex'),
    byteLength: png.length,
    overflow: false,
    png,
  };
}

test('screenshot identity belongs to one execution', () => {
  clearExecutionShots('exec-unit-a');
  const desktopA = encodePng(1440, 900, (x, y) => [(x + 20) % 256, y % 256, 40]);
  const mobileA = encodePng(390, 844, (x, y) => [(x + 20) % 256, y % 256, 40]);
  const desktopB = encodePng(1440, 900, (x, y) => [(x + 90) % 256, y % 256, 200]);
  const mobileB = encodePng(390, 844, (x, y) => [(x + 90) % 256, y % 256, 200]);
  const first = [shot('exec-unit-a', 'desktop', desktopA), shot('exec-unit-a', 'mobile', mobileA)];
  const second = [shot('exec-unit-a', 'desktop', desktopB), shot('exec-unit-a', 'mobile', mobileB)];
  replaceExecutionShots('exec-unit-a', first);
  assert.equal(shotsBelongToExecution('exec-unit-b', first), false);
  assert.throws(() => replaceExecutionShots('exec-unit-b', first), /another execution|does not match/);
  replaceExecutionShots('exec-unit-a', second);
  const stored = executionShots('exec-unit-a');
  assert.equal(stored.length, 2);
  assert.equal(stored.every(item => item.executionId === 'exec-unit-a'), true);
  assert.equal(stored.some(item => item.sha256 === first[0].sha256), false);
  assert.equal(stored.find(item => item.viewport === 'desktop')?.sha256, second[0].sha256);
  clearExecutionShots('exec-unit-a');
});

test('desktop capture is 1440 by 900', async () => {
  const published = publish('user-desktop', 'exec-desktop', 'conv-desktop');
  const captured = await captureVersionedPreview(published.request);
  assert.equal(captured.status, 'captured');
  if (captured.status !== 'captured') return;
  const desktop = captured.shots.find(item => item.viewport === 'desktop' && item.route === '/');
  assert.ok(desktop);
  const pixels = inspectPng(desktop.png);
  assert.equal(pixels.width, 1440);
  assert.equal(pixels.height, 900);
  assert.ok(pixels.variance > 5);
  assert.equal(desktop.executionId, 'exec-desktop');
  assert.equal(desktop.conversationId, 'conv-desktop');
  assert.equal(desktop.buildSpecId, 'spec-visual');
  assert.equal(desktop.buildSpecVersion, 2);
  assert.equal(executionShots('exec-desktop').find(item => item.viewport === 'desktop' && item.route === '/')?.sha256, desktop.sha256);
});

test('mobile capture is 390 by 844', async () => {
  const published = publish('user-mobile', 'exec-mobile', 'conv-mobile');
  const captured = await captureVersionedPreview(published.request);
  assert.equal(captured.status, 'captured');
  if (captured.status !== 'captured') return;
  const mobile = captured.shots.find(item => item.viewport === 'mobile' && item.route === '/');
  assert.ok(mobile);
  const pixels = inspectPng(mobile.png);
  assert.equal(pixels.width, 390);
  assert.equal(pixels.height, 844);
  assert.equal(mobile.executionId, 'exec-mobile');
  const plans = captured.shots.find(item => item.route === '#plans' && item.viewport === 'desktop');
  assert.ok(plans);
  assert.equal(inspectPng(plans.png).width, 1440);
});

test('renderer failure does not become a visual pass', async () => {
  const published = publish('user-fail-render', 'exec-fail-render', 'conv-fail-render');
  const failed = await captureVersionedPreview(published.request, { launch: async () => { throw new Error('Chromium failed to launch'); } });
  assert.equal(failed.status, 'unavailable');
  if (failed.status === 'unavailable') assert.match(failed.reason, /Chromium failed/);
  assert.equal(executionShots('exec-fail-render').length, 0);
  const unready = publish('user-unready', 'exec-unready', 'conv-unready', '<h1>Hosting</h1>', false);
  const stalled = await captureVersionedPreview({ ...unready.request, routes: [] }, { readinessTimeoutMs: 400 });
  assert.equal(stalled.status, 'unavailable');
  if (stalled.status === 'unavailable') assert.match(stalled.reason, /did not become ready/);
  const asked = acceptInterview('user-fail-render', 'Build a website for hosting services.', JSON.stringify(clarify('Build a website for hosting services.')));
  await assert.rejects(() => runBuildPipeline({
    userId: 'user-fail-render',
    interviewId: asked.id,
    answers: asked.questions.map(question => ({ questionId: question.id, choice: question.field === 'brand' || question.field === 'content' ? 'placeholder' : question.recommendationId })),
    guidelines,
    capture: async () => ({ status: 'unavailable', reason: 'Chromium failed: Chromium failed to launch.' }),
  }), (error: unknown) => error instanceof BuildBlocked && /Visual review did not run/.test(error.message) && !/rendered visual review passed|visual checks passed/i.test(error.message));
});

test('a stale or unversioned preview is not captured', async () => {
  const published = publish('user-stale', 'exec-stale', 'conv-stale');
  const first = await captureVersionedPreview(published.request);
  assert.equal(first.status, 'captured');
  const before = executionShots('exec-stale').map(item => item.sha256);
  assert.equal(replacePreviewExecution(published.id, 'user-stale'), true);
  const stale = await captureVersionedPreview(published.request);
  assert.equal(stale.status, 'rejected');
  if (stale.status === 'rejected') assert.match(stale.reason, /stale|identity/);
  assert.deepEqual(executionShots('exec-stale').map(item => item.sha256), before);
  const missing = await captureVersionedPreview({ ...published.request, previewId: '00000000-0000-4000-8000-000000000099', executionId: 'exec-missing' });
  assert.equal(missing.status, 'rejected');
  if (missing.status === 'rejected') assert.match(missing.reason, /unversioned/);
  assert.equal(executionShots('exec-missing').length, 0);
});

test('visual rejection repairs, recaptures, and replaces the previous screenshot', async () => {
  const request = 'Build a website for hosting services.';
  const asked = acceptInterview('user-visual-repair', request, JSON.stringify(clarify(request)));
  const primitive = '<html><head></head><body><h1>Hosting</h1><section></section><section></section><section><a id="primary-cta" class="cta">Go</a></section><button>Go</button></body></html>';
  const seen: string[] = [];
  let visualCalls = 0;
  const delivered = await runBuildPipeline({
    userId: 'user-visual-repair',
    interviewId: asked.id,
    answers: asked.questions.map(question => ({ questionId: question.id, choice: question.field === 'brand' || question.field === 'content' ? 'placeholder' : question.recommendationId })),
    guidelines,
    seed: { files: { 'apps/web/index.html': primitive, 'apps/web/styles.css': 'body{margin:0}' }, preview: primitive },
    complete: async call => {
      if (call.stage === 'visual-critic') {
        visualCalls += 1;
        assert.ok(call.images && call.images.length >= 2);
        assert.equal(call.images[0].mediaType, 'image/png');
        assert.equal(Buffer.from(call.images[0].base64, 'base64').subarray(0, 4).toString('hex'), '89504e47');
        const packet = JSON.parse(call.user) as { buildSpec: unknown; assumptionLedger: unknown; designDirection: unknown; previousFindings: string[]; screenshots: Array<{ executionId: string }>; html?: unknown; css?: unknown };
        assert.ok(packet.buildSpec);
        assert.ok(packet.assumptionLedger);
        assert.ok(packet.designDirection);
        assert.equal(packet.html, undefined);
        assert.equal(packet.css, undefined);
        const executionId = packet.screenshots[0].executionId;
        const current = executionShots(executionId).find(item => item.viewport === 'desktop' && item.route === '/');
        assert.ok(current);
        seen.push(current.sha256);
        if (visualCalls === 1) {
          assert.deepEqual(packet.previousFindings, []);
          return { output: '{"verdict":"REJECT","findings":["The first render has no designed surfaces."]}' };
        }
        assert.ok(packet.previousFindings.some(finding => /designed surfaces|Nominated route/.test(finding)));
        return { output: '{"verdict":"ACCEPT","findings":[]}' };
      }
      if (call.stage === 'builder' || call.stage === 'repair') return { output: '{"files":[]}' };
      return { output: '{"summary":"Hosting services","components":["page"],"verdict":"ACCEPT","findings":[]}' };
    },
  });
  assert.ok(visualCalls >= 2);
  assert.ok(delivered.diagnostics.repairCount >= 1);
  assert.ok(delivered.diagnostics.events.includes('RepairPlanCreated'));
  assert.ok(delivered.diagnostics.events.includes('RepairStarted'));
  assert.equal(delivered.diagnostics.visualEvidence, `playwright:${delivered.diagnostics.executionId}`);
  const stored = executionShots(delivered.diagnostics.executionId);
  const desktop = stored.find(item => item.viewport === 'desktop' && item.route === '/');
  const mobile = stored.find(item => item.viewport === 'mobile' && item.route === '/');
  assert.ok(desktop && mobile);
  assert.equal(inspectPng(desktop.png).width, 1440);
  assert.equal(inspectPng(mobile.png).height, 844);
  assert.equal(desktop.sha256, seen.at(-1));
  assert.notEqual(seen[0], seen.at(-1));
  assert.equal(stored.some(item => item.sha256 === seen[0]), false);
  assert.equal(stored.every(item => item.executionId === delivered.diagnostics.executionId), true);
  assert.equal(shotsBelongToExecution('exec-someone-else', stored), false);
  const metadata = delivered.files.find(file => file.path === '.deplai/screenshots.json')?.contents ?? '';
  assert.match(metadata, new RegExp(delivered.diagnostics.executionId));
  assert.doesNotMatch(metadata, /"png"/);
});

test('the pixel critic rejects another execution and a blank screenshot', async () => {
  const request = 'Build a website for hosting services.';
  const asked = acceptInterview('user-pixel-critic', request, JSON.stringify(clarify(request)));
  const spec = compileBuildSpec({ userId: 'user-pixel-critic', interviewId: asked.id, request, decisions: [], guidelines });
  const direction = directionFromSpec(spec, guidelines);
  const owned = [shot(spec.id, 'desktop', encodePng(1440, 900, (x, y) => [x % 255, 20, y % 255])), shot(spec.id, 'mobile', encodePng(390, 844, (x, y) => [x % 255, 20, y % 255]))];
  owned.forEach(item => { item.buildSpecId = spec.id; item.buildSpecVersion = spec.version; item.conversationId = asked.id; });
  const foreign = await critiqueRenderedPixels({ spec, assumptions: spec.assumptions, direction, shots: owned, previousFindings: [], executionId: 'exec-other', conversationId: asked.id });
  assert.equal(foreign.pass, false);
  assert.match(foreign.findings.join(' '), /another execution/);
  const blankPng = encodePng(1440, 900, () => [255, 255, 255]);
  const blankMobile = encodePng(390, 844, () => [255, 255, 255]);
  const blank = [shot('exec-blank', 'desktop', blankPng), shot('exec-blank', 'mobile', blankMobile)];
  blank.forEach(item => { item.buildSpecId = spec.id; item.buildSpecVersion = spec.version; item.conversationId = asked.id; item.executionId = 'exec-blank'; });
  const reviewed = await critiqueRenderedPixels({ spec, assumptions: spec.assumptions, direction, shots: blank, previousFindings: ['Keep the heading.'], executionId: 'exec-blank', conversationId: asked.id });
  assert.equal(reviewed.pass, false);
  assert.match(reviewed.findings.join(' '), /no rendered content/);
  const prompt = JSON.parse(visualCriticPrompt({ spec, assumptions: spec.assumptions, direction, previousFindings: ['Keep the heading.'], shots: owned })) as { assumptionLedger: unknown; designDirection: unknown; previousFindings: string[]; html?: unknown };
  assert.ok(prompt.assumptionLedger);
  assert.ok(prompt.designDirection);
  assert.deepEqual(prompt.previousFindings, ['Keep the heading.']);
  assert.equal(prompt.html, undefined);
  const plan = planVisualRepair('exec-blank', reviewed.findings);
  assert.equal(plan.executionId, 'exec-blank');
  assert.ok(plan.actions.length >= 1);
});
