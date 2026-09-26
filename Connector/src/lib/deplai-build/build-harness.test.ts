import test from 'node:test';
import assert from 'node:assert/strict';
import { clarify } from './assumption-policy';
import { assertHarnessModel, harnessGuidelines, harnessQuestions, parseGuidelines } from './build-harness';

const questions = { understanding: 'A shared tool for a small team and their client records.', questions: [1, 2, 3].map(index => ({ id: `q${index}`, field: 'note', prompt: `What matters for part ${index}?`, recommendationId: 'a', options: [{ id: 'a', label: 'Keep it shared', detail: 'The team sees the same records.' }, { id: 'b', label: 'Keep it private', detail: 'Each person sees their own.' }] })) };

test('clarification follows the request instead of a fixed question count', async () => {
  const crm = await harnessQuestions('A CRM for a small team.', async () => JSON.stringify(questions));
  assert.equal(crm.questions.length, 0);
  const hosting = await harnessQuestions('Build a website for hosting services.', async () => JSON.stringify(questions));
  assert.ok(hosting.questions.some(question => question.field === 'brand'));
  assert.ok(hosting.questions.some(question => question.field === 'content'));
  assert.ok(hosting.questions.length <= 6);
  const specified = await harnessQuestions('Build a landing page for Northstar Hosting, a VPS host for developers. Clean corporate. UI only. Use placeholder prices. The goal is signup.', async () => { throw new Error('model unavailable'); });
  assert.equal(specified.questions.length, 0);
  assert.equal(clarify('Build me a website for hosting services, UI only.').questions.length >= 4, true);
  const guidelines = await harnessGuidelines({ request: 'A CRM', decisions: [{ question: 'Who is it for?', answer: 'A small team' }] }, async () => JSON.stringify({ project_name: 'Team CRM', app_type: 'crm', design_archetype: 'Quiet ledger', theme: 'Paper', color_palette: { ink: '#111' }, typography: { body_font: 'Inter' }, layout_and_navigation: { header: 'top' }, scenes: [{ id: 'records', title: 'Records' }], instructions_to_main_agent: ['Build the list.'] }));
  assert.equal(guidelines.design_archetype, 'Quiet ledger');
  assert.throws(() => parseGuidelines('{"project_name":"X"}'), /required section/);
  assert.throws(() => assertHarnessModel('glm/glm-5.3', 0), /GLM 5.3 Flash/);
  assertHarnessModel('z-ai/glm-5.3-flash', 0);
});
