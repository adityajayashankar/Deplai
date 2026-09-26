import test from 'node:test';
import assert from 'node:assert/strict';
import { clarify, resolveFacts } from './assumption-policy';
import { acceptInterview } from './product-interview';
import { alignGuidelines, compileBuildSpec } from './build-spec';
import { reviewCode } from './quality-review';
import { recordedPixelCapture, type VersionedCaptureRequest } from './preview-browser';
import { reviewStructure, reviewVisualQuality } from './quality-review';
import { BuildBlocked, runBuildPipeline } from './build-pipeline';
import { scrubVisualFindings } from './pixel-critic';
const guidelines = { project_name: 'Deplai VPS Hosting', app_type: 'hosting', design_archetype: 'Clean corporate', theme: 'Paper', color_palette: {}, typography: {}, layout_and_navigation: {}, scenes: [{ id: 'plans', title: 'Plans' }], instructions_to_main_agent: ['Use the Deplai brand.'] };
const shots = { capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input) };

function interview(userId: string, request: string) {
  return acceptInterview(userId, request, JSON.stringify(clarify(request)));
}

function answers(questions: Array<{ id: string; field: string; recommendationId: string }>, brand: 'placeholder' | 'provide' = 'placeholder') {
  return questions.map(question => ({ questionId: question.id, choice: question.field === 'brand' ? brand : question.field === 'content' ? 'placeholder' : question.recommendationId }));
}

test('an ambiguous hosting request asks for product facts and does not build', async () => {
  const request = 'Build me a website for hosting services, UI only.';
  const draft = clarify(request);
  assert.ok(draft.questions.some(question => question.field === 'brand'));
  assert.ok(draft.questions.some(question => question.field === 'offering'));
  assert.ok(draft.questions.some(question => question.field === 'audience'));
  assert.ok(draft.questions.some(question => question.field === 'content'));
  assert.ok(draft.questions.some(question => question.field === 'scope'));
  assert.ok(draft.questions.some(question => question.field === 'visual'));
  const asked = interview('user-ambiguous', request);
  await assert.rejects(() => runBuildPipeline({ userId: 'user-ambiguous', interviewId: asked.id, answers: [], guidelines, ...shots }), /Answer each question/);
  await assert.rejects(() => runBuildPipeline({ userId: 'user-ambiguous', interviewId: asked.id, answers: answers(asked.questions, 'provide'), guidelines, ...shots }), (error: unknown) => error instanceof BuildBlocked && /Clarification required/.test(error.message) && !/ready to review/i.test(error.message));
});

test('Deplai is not the generated hosting brand unless the request asks for it', async () => {
  const request = 'Build a website for hosting services.';
  const asked = interview('user-brand', request);
  const delivered = await runBuildPipeline({ userId: 'user-brand', interviewId: asked.id, answers: answers(asked.questions), guidelines, ...shots });
  const visible = delivered.files.find(file => file.path === 'apps/web/index.html')?.contents.replace(/<head[\s\S]*?<\/head>/i, '') ?? '';
  assert.match(visible, /Northstar Hosting/);
  assert.doesNotMatch(visible, /Deplai/i);
  assert.equal(delivered.files.some(file => file.path === '.deplai/build-spec.json' && file.contents.includes('"name": "Northstar Hosting"')), true);
  const named = clarify('Build a landing page for Deplai Hosting. UI only. Use placeholder prices. Clean corporate. For developers. The goal is signup.');
  assert.equal(named.questions.some(question => question.field === 'brand'), false);
  assert.equal(resolveFacts(named.understanding ? 'Build a landing page for Deplai Hosting. UI only. Use placeholder prices. Clean corporate. For developers. The goal is signup.' : '', []).brand.name, 'Deplai Hosting');
});

test('prices are not invented unless placeholder use is accepted', async () => {
  const request = 'Build a website for hosting services.';
  const unresolved = resolveFacts(request, []);
  assert.equal(unresolved.blockReason?.includes('content') || unresolved.assumptions.some(item => item.key === 'content' && item.requiresApproval), true);
  assert.equal(unresolved.claims.length, 0);
  const asked = interview('user-price', request);
  const delivered = await runBuildPipeline({ userId: 'user-price', interviewId: asked.id, answers: answers(asked.questions), guidelines, ...shots });
  const page = delivered.files.find(file => file.path === 'apps/web/index.html')?.contents ?? '';
  assert.match(page, /data-source="placeholder"/);
  assert.match(page, /Placeholder/);
  assert.doesNotMatch(page, /1 vCPU|4 GB RAM|8 TB|APAC|uptime guarantee/i);
});

test('ui only does not claim provisioning', async () => {
  const request = 'Build me a website for hosting services, UI only.';
  const asked = interview('user-ui', request);
  const delivered = await runBuildPipeline({ userId: 'user-ui', interviewId: asked.id, answers: answers(asked.questions), guidelines, ...shots });
  const page = `${delivered.files.find(file => file.path === 'apps/web/index.html')?.contents ?? ''}\n${delivered.files.find(file => file.path === 'apps/web/main.js')?.contents ?? ''}`;
  assert.match(page, /No server was contacted/);
  assert.doesNotMatch(page, /start provisioning|provisioning request|was provisioned/i);
  assert.equal(delivered.files.some(file => file.path === 'apps/api/server.mjs'), false);
});

test('primitive markup fails visual quality while complete structure can still pass', () => {
  const spec = compileBuildSpec({ userId: 'user-visual', interviewId: 'interview', request: 'Build a website for hosting services.', decisions: [], guidelines });
  const primitive = '<html><head></head><body><h1>Hosting</h1><section id="hero"><p>hosting</p></section><section id="plans"><p>plans</p></section><section id="next"><a id="primary-cta" class="cta" href="#next">Go</a><button>Go</button><select><option>A</option></select><input></section><table><tr><td>Plan</td></tr></table></body></html>';
  const bareCss = 'body{margin:0;font-family:sans-serif}h1{font-size:16px}';
  const structure = reviewStructure(spec, primitive);
  const visual = reviewVisualQuality(spec, primitive, bareCss);
  assert.equal(structure.pass, true);
  assert.equal(visual.pass, false);
  assert.match(visual.issues.join(' '), /browser-default|Typography|content width/);
});

test('stub components fail code review', () => {
  const files = {
    'apps/web/index.html': '<html><body><h1>Hosting</h1></body></html>',
    'apps/web/components/hero.js': 'export const hero = "";\n',
    'apps/web/components/plans.js': 'export const plans = "";\n',
    'apps/web/components/support.js': 'export const support = "";\n',
  };
  const review = reviewCode(files);
  assert.equal(review.pass, false);
  assert.match(review.issues.join(' '), /Stub components|Unused component/);
});

test('a flawed render is repaired, rendered again, and reviewed again', async () => {
  const request = 'Build me a website for hosting services, UI only.';
  const asked = interview('user-loop', request);
  const primitive = '<html><head></head><body><h1>Hosting</h1><section></section><section></section><section><a id="primary-cta" class="cta">Go</a></section><button>Go</button></body></html>';
  let renders = 0;
  const delivered = await runBuildPipeline({
    userId: 'user-loop',
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    seed: { files: { 'apps/web/index.html': primitive, 'apps/web/styles.css': 'body{margin:0}' }, preview: primitive },
    capture: async input => {
      renders += 1;
      return recordedPixelCapture(input, renders);
    },
  });
  assert.ok(renders >= 2);
  assert.ok(delivered.diagnostics.repairCount >= 1);
  assert.ok(delivered.diagnostics.critiqueCount >= 2);
  assert.match(delivered.files.find(file => file.path === 'apps/web/styles.css')?.contents ?? '', /border-radius/);
  assert.doesNotMatch(delivered.files.find(file => file.path === 'apps/web/index.html')?.contents ?? '', /<button>Go<\/button>/);
});

test('missing screenshots do not pass visual review', async () => {
  const request = 'Build a website for hosting services.';
  const asked = interview('user-pixels', request);
  await assert.rejects(() => runBuildPipeline({
    userId: 'user-pixels',
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    capture: async () => ({ status: 'unavailable', reason: 'Playwright is not installed, so pixel review did not run.' }),
  }), (error: unknown) => error instanceof BuildBlocked && /Visual review did not run/.test(error.message) && !/visual checks passed|rendered visual review passed/i.test(error.message));
});

test('bare CSS is repaired even when Playwright cannot capture screenshots', async () => {
  const request = 'Build a website for hosting services, UI only.';
  const asked = interview('user-css-pixels', request);
  const primitive = '<html><head></head><body><h1>Hosting</h1><section></section><section></section><section><a id="primary-cta" class="cta">Go</a></section><button>Go</button></body></html>';
  await assert.rejects(() => runBuildPipeline({
    userId: 'user-css-pixels',
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    seed: { files: { 'apps/web/index.html': primitive, 'apps/web/styles.css': 'body{margin:0}' }, preview: primitive },
    capture: async () => ({ status: 'unavailable', reason: 'Playwright is not installed, so pixel review did not run.' }),
  }), (error: unknown) => error instanceof BuildBlocked
    && /Visual review did not run/.test(error.message)
    && !/Buttons rely on browser-default|Typography has no scale/i.test(error.message));
});

test('guidelines are aligned to the accepted brand', () => {
  const spec = compileBuildSpec({
    userId: 'user-align',
    interviewId: 'interview-align',
    request: 'Build a website for hosting services.',
    decisions: [],
    guidelines,
  });
  const named = { ...spec, product: { ...spec.product, name: 'Northstar Hosting' }, allowsPlatformBrand: false };
  const aligned = alignGuidelines(named, guidelines);
  assert.equal(aligned.project_name, 'Northstar Hosting');
  assert.doesNotMatch(JSON.stringify(aligned.instructions_to_main_agent), /deplai/i);
});

test('visual critic echoes of settled CSS and brand checks are scrubbed', () => {
  const findings = [
    'Buttons rely on browser-default presentation.',
    'desktop render still shows browser-default controls.',
    'Brand name is still wrong everywhere: header, hero heading',
    'The mobile hero overflows the viewport.',
  ];
  const scrubbed = scrubVisualFindings(findings, { designPass: true, productPass: true });
  assert.deepEqual(scrubbed, ['The mobile hero overflows the viewport.']);
});

test('stage telemetry records real operations', async () => {
  const request = 'Build a website for hosting services.';
  const asked = interview('user-telemetry', request);
  const delivered = await runBuildPipeline({
    userId: 'user-telemetry',
    interviewId: asked.id,
    answers: answers(asked.questions),
    guidelines,
    ...shots,
    complete: async call => ({ output: call.stage === 'builder' || call.stage === 'repair' ? '{"files":[{"path":"apps/web/index.html","contents":"<html><body><h1>Team CRM</h1></body></html>"}]}' : '{"summary":"Hosting","components":["page"],"verdict":"ACCEPT","findings":[]}', usage: { inputTokens: 40, outputTokens: 15, cachedTokens: 3 } }),
  });
  const stages = delivered.diagnostics.stageUsage.map(stage => stage.stage);
  assert.ok(stages.includes('planning'));
  assert.ok(stages.includes('design'));
  assert.ok(stages.includes('implementation'));
  assert.ok(stages.includes('builder'));
  assert.ok(stages.includes('review'));
  const builder = delivered.diagnostics.stageUsage.find(stage => stage.stage === 'builder');
  assert.equal(builder?.inputTokens, 40);
  assert.equal(builder?.outputTokens, 15);
  assert.equal(builder?.cachedTokens, 3);
  assert.ok((builder?.durationMs ?? -1) >= 0);
  assert.ok(delivered.diagnostics.renderCount >= 1);
  assert.ok(delivered.diagnostics.critiqueCount >= 1);
  assert.equal(delivered.diagnostics.visualEvidence, `playwright:${delivered.diagnostics.executionId}`);
});
