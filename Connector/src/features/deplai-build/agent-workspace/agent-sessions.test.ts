import test from 'node:test';
import assert from 'node:assert/strict';
import { legacySessions, readSessionList, upsertSession, type AgentSessionRecord } from './agent-sessions';

const session = (id: string, title: string): AgentSessionRecord => ({
  id,
  title,
  updatedAt: 1,
  request: title,
  phase: 'done',
  interview: { id: 'iv', understanding: 'A hosting site.', questions: [] },
  choices: { q1: 'developers' },
  custom: {},
  codebase: { note: 'ready', files: [{ path: 'apps/web/index.html', contents: '<h1>Hosting</h1>' }] },
  error: '',
  openFile: 'apps/web/index.html',
  sentAttachments: [],
});

test('opening a saved conversation keeps its own snapshot', () => {
  const stored = upsertSession([session('old', 'Build a website for hosting services')], session('new', 'A booking page'));
  assert.deepEqual(stored.map((item) => item.id), ['new', 'old']);
  const again = upsertSession(stored, { ...session('old', 'Build a website for hosting services'), choices: { q1: 'teams' } });
  assert.equal(again[0]?.id, 'old');
  assert.equal(again[0]?.choices.q1, 'teams');
  assert.equal(again.find((item) => item.id === 'new')?.title, 'A booking page');
});

test('older title-only conversations stay openable', () => {
  const sessions = readSessionList(null, JSON.stringify([
    { id: '1', title: 'Build an website for hosting services' },
    { id: '2', title: 'build me a website for hosting servic…' },
  ]));
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0]?.request, 'Build an website for hosting services');
  assert.equal(legacySessions([{ id: '3', title: '' }]).length, 0);
});
