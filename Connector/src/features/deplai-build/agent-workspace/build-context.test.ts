import test from 'node:test';
import assert from 'node:assert/strict';
import { qualityReady, toBuildContext, type BuildContextInput } from './build-context';

const base: BuildContextInput = {
  request: '',
  phase: 'idle',
  busy: false,
  error: '',
  interview: null,
  choices: {},
  custom: {},
  codebase: null,
};

test('build context stays empty before a real request', () => {
  assert.equal(toBuildContext(base), null);
});

test('selected answers come from the interview, not a fixed option list', () => {
  const model = toBuildContext({
    ...base,
    request: 'Build a website for hosting services.',
    phase: 'asking',
    interview: {
      understanding: 'A public site for hosting plans.',
      questions: [
        {
          id: 'q1',
          prompt: 'Who is this for?',
          recommendationId: 'teams',
          options: [
            { id: 'solo', label: 'Independent operators' },
            { id: 'teams', label: 'Small teams' },
          ],
        },
        {
          id: 'q2',
          prompt: 'What is the first screen?',
          recommendationId: 'plans',
          options: [
            { id: 'plans', label: 'Plan comparison' },
            { id: 'status', label: 'Status page' },
            { id: 'docs', label: 'Docs' },
            { id: 'billing', label: 'Billing' },
            { id: 'support', label: 'Support' },
          ],
        },
      ],
    },
    choices: { q1: 'solo', q2: 'plans' },
    custom: { q2: 'A signup page with plan cards' },
  });
  assert.ok(model);
  assert.equal(model?.stage, 'Clarifying');
  assert.deepEqual(model?.notes.map((note) => note.label), ['Independent operators', 'A signup page with plan cards']);
  assert.equal(model?.notes.some((note) => /workshop|retainer|confidence/i.test(note.label)), false);
});

test('ready requires every quality gate', () => {
  const quality = { runtime: true, intent: true, coverage: true, visual: true, identity: false, assumptions: true, product: true, code: true, responsive: true };
  assert.equal(qualityReady(quality), false);
  const model = toBuildContext({
    ...base,
    request: 'Build a website for hosting services.',
    phase: 'done',
    codebase: {
      note: 'Hosting site is ready to review.',
      decisions: [{ question: 'Audience', answer: 'Small teams' }],
      diagnostics: { version: 3, buildSpecId: 'spec-1', plannerSummary: 'Public hosting site with plans.' },
      quality,
    },
  });
  assert.equal(model?.stage, 'Blocked');
  assert.equal(model?.notes.some((note) => note.label === 'Quality checks passed'), false);
  assert.equal(qualityReady({ ...quality, identity: true }), true);
});

test('a blocked build is not labeled as clarifying', () => {
  const model = toBuildContext({
    ...base,
    request: 'Build a project management application for small software teams.',
    phase: 'asking',
    error: 'Agent task task-database failed: ITERATION_LIMIT: Agent iteration limit reached',
    interview: { understanding: 'The request already decides the product-defining facts.', questions: [] },
  });
  assert.equal(model?.stage, 'Blocked');
});

test('paused compute is not treated as a finished build', () => {
  const model = toBuildContext({
    ...base,
    request: 'Build a website for hosting services.',
    phase: 'asking',
    error: 'Build paused: the compute budget was reached before review could pass.',
  });
  assert.equal(model?.stage, 'Build paused');
  assert.equal(model?.notes.some((note) => note.label === 'Ready to review'), false);
});
