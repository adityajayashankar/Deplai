import test from 'node:test';
import assert from 'node:assert/strict';
import { clarify } from './assumption-policy';
import { classifyRequest, draftProduct } from './product-analyst';
import { acceptInterview, type InterviewAnswer, type InterviewQuestion } from './product-interview';
import { listPreviewIds, previewDocument, previewIsCurrent } from './preview-app';
import { recordedPixelCapture, type VersionedCaptureRequest } from './preview-browser';
import { compileBuildSpec, specHistory } from './build-spec';
import { executionAnomaly } from './semantic-gate';
import { reviewMarkup } from './visual-critic';
import { BuildBlocked, BuildPaused, runBuildPipeline, runBuildPipelineWithModel, stageTokenBudget } from './build-pipeline';
import { deliverCodebase } from './build-run';

const conflictingGuidelines = {
  project_name: 'Team CRM',
  app_type: 'crm',
  design_archetype: 'Quiet ledger',
  theme: 'Paper',
  color_palette: {},
  typography: {},
  layout_and_navigation: {},
  scenes: [{ id: 'records', title: 'Records' }],
  instructions_to_main_agent: ['Build the record list.'],
};

const shots = { capture: (input: VersionedCaptureRequest) => recordedPixelCapture(input) };

function interviewFor(userId: string, request: string) {
  return acceptInterview(userId, request, JSON.stringify(clarify(request)));
}

function answersFor(interview: { questions: InterviewQuestion[] }, custom?: { field: string; value: string }): InterviewAnswer[] {
  return interview.questions.map(question => ({
    questionId: question.id,
    choice: custom && question.field === custom.field
      ? `custom:${custom.value}`
      : question.field === 'brand' || question.field === 'content' ? 'placeholder' : question.recommendationId,
  }));
}

function crmInterview(userId: string) {
  return acceptInterview(userId, 'A CRM for a small team, with organizations, roles, records, and a dashboard.', JSON.stringify({
    understanding: 'A shared CRM for a small team that keeps client records inside one organization.',
    questions: [1, 2, 3, 4].map(index => ({
      id: `q${index}`,
      prompt: index === 2 ? 'What should people keep track of?' : `Question ${index} about the product?`,
      recommendationId: index === 2 ? 'clients' : 'a',
      options: index === 2
        ? [{ id: 'clients', label: 'Clients', detail: 'A client and the work attached to them.' }, { id: 'deals', label: 'Deals', detail: 'A deal moving through stages.' }]
        : [{ id: 'a', label: 'Recommended path', detail: 'The usual first version.' }, { id: 'b', label: 'The other path', detail: 'A narrower first version.' }],
    })),
  }));
}

function pageFor(url: string, userId: string) {
  return previewDocument(url.split('/').pop()!, userId) || '';
}

test('a hosting request stays hosting through preview and rejects a CRM guideline', async () => {
  assert.equal(classifyRequest('Build a website for hosting services.'), 'hosting');
  assert.match(draftProduct('Build a website for hosting services.').purpose, /hosting/i);
  assert.doesNotMatch(draftProduct('Build a website for hosting services.').purpose, /daily records|Team CRM/i);
  const interview = interviewFor('user-host', 'Build a website for hosting services.');
  const delivered = await deliverCodebase('user-host', interview.id, answersFor(interview), conflictingGuidelines, shots);
  const page = pageFor(delivered.preview.url, 'user-host');
  assert.equal(delivered.status, 'ready');
  assert.equal(delivered.quality.intent, true);
  assert.equal(delivered.quality.coverage, true);
  assert.equal(delivered.quality.visual, true);
  assert.equal(delivered.quality.identity, true);
  assert.equal(delivered.quality.assumptions, true);
  assert.equal(delivered.quality.product, true);
  assert.equal(delivered.quality.code, true);
  assert.match(page, /hosting/i);
  assert.match(page, /Northstar Hosting/);
  assert.match(page, /data-source="placeholder"/);
  assert.match(page, /id="primary-cta"/);
  assert.match(page, /data-design="[^"]*dominant-hero-cta/);
  assert.match(page, /name="deplai-build-spec" content="[^"]+@1"/);
  assert.doesNotMatch(page.replace(/<head[\s\S]*?<\/head>/i, ''), /Deplai|Team CRM|Add Client|1 vCPU|uptime/i);
  assert.doesNotMatch(page, /Transform your workflow|Powerful solutions for modern teams|Everything you need to succeed/i);
  assert.equal(delivered.files.some(file => file.path === 'apps/web/components/plans.js'), false);
  assert.ok((delivered.files.find(file => file.path === 'apps/web/styles.css')?.contents.split('\n').length ?? 0) > 15);
  assert.ok(delivered.files.some(file => file.path === '.deplai/design-direction.json' && file.contents.includes('technical-density')));
  assert.ok(delivered.files.some(file => file.path === '.deplai/assumptions.json' && file.contents.includes('placeholder')));
  assert.ok(delivered.files.some(file => file.path === '.deplai/design_guidelines.json' && file.contents.includes('Quiet ledger')));
  assert.ok(delivered.diagnostics.events.includes('BuildSpecCreated'));
  assert.ok(delivered.diagnostics.events.includes('ReadyForReview'));
  assert.ok(delivered.diagnostics.critiqueCount >= 1);
  assert.equal(delivered.diagnostics.builderReceivedSpec, true);
  assert.equal(delivered.preview.buildSpecVersion, 1);
  assert.equal(previewIsCurrent(delivered.preview.id, 'user-host', { buildSpecId: delivered.preview.buildSpecId, buildSpecVersion: 1, executionId: delivered.preview.executionId, interviewId: interview.id, conversationId: interview.id }), true);
});

test('a small change does not become a full product and a complex request does not collapse', async () => {
  const small = interviewFor('user-small', 'Rename the submit button.');
  assert.equal(small.questions.length, 0);
  const surgical = await deliverCodebase('user-small', small.id, [], conflictingGuidelines, shots);
  const productFiles = surgical.files.filter(file => !file.path.startsWith('.deplai/'));
  assert.ok(productFiles.length <= 3);
  assert.doesNotMatch(pageFor(surgical.preview.url, 'user-small'), /Team CRM|\$24/);
  assert.match(pageFor(surgical.preview.url, 'user-small'), /Rename the submit button/);

  const complex = interviewFor('user-complex', 'Build a support platform with tickets, agents, a knowledge base, billing, and an admin console.');
  const built = await deliverCodebase('user-complex', complex.id, [], conflictingGuidelines, shots);
  const sources = built.files.filter(file => !file.path.startsWith('.deplai/'));
  assert.ok(sources.length >= 8);
  assert.match(pageFor(built.preview.url, 'user-complex'), /Tickets/);
  assert.match(pageFor(built.preview.url, 'user-complex'), /Knowledge/);
  assert.match(pageFor(built.preview.url, 'user-complex'), /Billing/);
  assert.doesNotMatch(pageFor(built.preview.url, 'user-complex'), /Team CRM/);
});

test('a changed answer creates a new build spec version and a later preview cannot show an earlier product', async () => {
  const interview = interviewFor('user-version', 'Build a website for hosting services.');
  const first = await deliverCodebase('user-version', interview.id, answersFor(interview), conflictingGuidelines, shots);
  const second = await deliverCodebase('user-version', interview.id, answersFor(interview, { field: 'offering', value: 'Emphasize VPS plans' }), conflictingGuidelines, shots);
  assert.equal(specHistory('user-version', interview.id).map(spec => spec.version).join(','), '1,2');
  assert.equal(first.preview.buildSpecVersion, 1);
  assert.equal(second.preview.buildSpecVersion, 2);
  assert.doesNotMatch(pageFor(first.preview.url, 'user-version'), /VPS/);
  assert.match(pageFor(second.preview.url, 'user-version'), /VPS/);
  assert.equal(previewIsCurrent(first.preview.id, 'user-version', { buildSpecId: second.preview.buildSpecId, buildSpecVersion: 2, executionId: second.preview.executionId, interviewId: interview.id, conversationId: interview.id }), false);
  assert.match(pageFor(first.preview.url, 'user-version'), /hosting/i);
  assert.match(pageFor(second.preview.url, 'user-version'), /hosting/i);
});

test('preview B does not reuse preview A', async () => {
  const crm = crmInterview('user-pair');
  const hosting = interviewFor('user-pair', 'Build a website for hosting services.');
  const first = await deliverCodebase('user-pair', crm.id, crm.questions.map(question => ({ questionId: question.id, choice: question.recommendationId })), conflictingGuidelines, shots);
  const second = await deliverCodebase('user-pair', hosting.id, answersFor(hosting), conflictingGuidelines, shots);
  assert.notEqual(first.preview.id, second.preview.id);
  assert.match(pageFor(first.preview.url, 'user-pair'), /No clients yet/);
  assert.match(pageFor(second.preview.url, 'user-pair'), /placeholder/i);
  assert.doesNotMatch(pageFor(second.preview.url, 'user-pair'), /Team CRM|Add Client/);
  assert.match(pageFor(first.preview.url, 'user-pair'), /No clients yet/);
});

test('failed generation does not leave a demo preview', async () => {
  const interview = interviewFor('user-fail', 'Build a website for hosting services.');
  const answers = answersFor(interview);
  const before = listPreviewIds('user-fail');
  const input = { userId: 'user-fail', interviewId: interview.id, answers, guidelines: conflictingGuidelines, ...shots };
  await assert.rejects(() => runBuildPipeline({ ...input, inject: 'builder-error' }), /builder failed/);
  await assert.rejects(() => runBuildPipeline({ ...input, inject: 'render-error' }), /renderer failed/);
  await assert.rejects(() => runBuildPipeline({ ...input, inject: 'missing-design' }), /Design direction/);
  await assert.rejects(() => runBuildPipeline({ ...input, inject: 'budget' }), (error: unknown) => error instanceof BuildPaused);
  await assert.rejects(() => runBuildPipeline({ ...input, inject: 'semantic-mismatch' }), (error: unknown) => error instanceof BuildBlocked && /Rejected/.test(error.message));
  await assert.rejects(() => runBuildPipeline({ ...input, inject: 'stale-preview' }), /stale/);
  assert.deepEqual(listPreviewIds('user-fail'), before);
});

test('a CRM render is criticized and repaired into the hosting product', async () => {
  const interview = interviewFor('user-repair', 'Build a website for hosting services.');
  const spec = compileBuildSpec({ userId: 'user-repair', interviewId: interview.id, request: 'Build a website for hosting services.', decisions: [], guidelines: conflictingGuidelines });
  const poor = '<html><head></head><body><h1>Team CRM</h1><button>Add Client</button><p>Transform your workflow</p></body></html>';
  const critique = reviewMarkup(spec, poor);
  assert.equal(critique.pass, false);
  assert.equal(critique.productMismatch, true);
  const repaired = await runBuildPipeline({
    userId: 'user-repair',
    interviewId: interview.id,
    answers: answersFor(interview),
    guidelines: conflictingGuidelines,
    seed: { files: { 'apps/web/index.html': poor }, preview: poor },
    ...shots,
  });
  assert.ok(repaired.diagnostics.events.includes('RepairStarted'));
  assert.ok(repaired.diagnostics.critiqueCount >= 2);
  assert.match(pageFor(repaired.preview.url, 'user-repair'), /Northstar Hosting/);
  assert.doesNotMatch(pageFor(repaired.preview.url, 'user-repair'), /Team CRM/);
});

test('model output that drifts to a CRM is rejected and a shallow application cannot pass', async () => {
  const interview = interviewFor('user-model', 'Build a website for hosting services.');
  const calls: string[] = [];
  const delivered = await runBuildPipelineWithModel({
    userId: 'user-model',
    interviewId: interview.id,
    answers: answersFor(interview),
    guidelines: conflictingGuidelines,
    ...shots,
    complete: async call => {
      calls.push(call.stage);
      assert.ok(call.maxTokens >= stageTokenBudget('application', call.stage));
      assert.match(call.user, /hosting/i);
      if (call.stage === 'builder' || call.stage === 'repair') return { output: JSON.stringify({ files: [{ path: 'apps/web/index.html', contents: '<html><body><h1>Team CRM</h1><button>Add Client</button></body></html>' }] }), usage: { inputTokens: 120, outputTokens: 40, cachedTokens: 0 } };
      return { output: '{"summary":"Hosting services marketing site","components":["plans"],"verdict":"ACCEPT","findings":[]}', usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 2 } };
    },
  });
  assert.ok(calls.includes('planner'));
  assert.ok(calls.includes('design'));
  assert.ok(calls.includes('builder'));
  assert.ok(calls.includes('product-critic'));
  assert.ok(calls.includes('repair'));
  assert.equal(delivered.diagnostics.stageUsage.find(stage => stage.stage === 'builder')?.maxTokens, 32768);
  assert.equal(delivered.diagnostics.stageUsage.find(stage => stage.stage === 'builder')?.inputTokens, 120);
  assert.ok((delivered.diagnostics.stageUsage.find(stage => stage.stage === 'builder')?.durationMs ?? -1) >= 0);
  assert.match(pageFor(delivered.preview.url, 'user-model'), /Northstar Hosting/);
  assert.doesNotMatch(pageFor(delivered.preview.url, 'user-model'), /Team CRM/);
  assert.ok(executionAnomaly({ complexity: 'application' }, { files: 4, lines: 96, visualReviews: 0, modelCalls: 2 }));
  assert.equal(executionAnomaly({ complexity: 'surgical' }, { files: 2, lines: 20, visualReviews: 0, modelCalls: 0 }), null);
  assert.match(executionAnomaly({ complexity: 'application' }, { files: 12, lines: 30, visualReviews: 1, modelCalls: 4, stubFiles: 5, meaningfulLines: 10 }) ?? '', /architecture theater|shallow/i);
});
