import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sourceDigest } from './project-revision';
import { createMemoryRevisionStore, prepareRevision, RevisionCaptureError } from './revision-store';

async function tree(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(path.join(tmpdir(), 'revision-store-'));
  for (const [relative, contents] of Object.entries(files)) {
    const full = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  }
  return root;
}

const context = (executionId: string, kind: 'contracts' | 'task' | 'failed' | 'repair' | 'ready' = 'task') => ({
  userId: 'user-a', conversationId: 'conversation-a', executionId, kind, taskId: kind === 'task' ? 'task-backend' : null,
});

test('capture stores source, excludes caches, secrets and evidence, and dedupes an unchanged head', async () => {
  const store = createMemoryRevisionStore();
  const executionId = randomUUID();
  const root = await tree({
    'apps/api/main.py': 'print("hi")\n',
    '.deplai/contracts/api.openapi.json': '{}',
    '.deplai/runtime-health.json': '{"ok":true}',
    'node_modules/x/index.js': 'nope',
    '.next/cache.txt': 'nope',
    'apps/api/__pycache__/main.pyc': 'nope',
    '.env': 'SECRET=1',
    'logo.png': Buffer.from([0, 1, 2]),
  });
  try {
    const first = await store.capture(root, context(executionId));
    assert.equal(first.appended, true);
    assert.equal(first.sequence, 1);
    assert.deepEqual((await store.manifest(first.projectId, first.revisionId)).map(entry => entry.path), ['.deplai/contracts/api.openapi.json', 'apps/api/main.py', 'logo.png']);
    assert.deepEqual(first.skipped.binary, []);
    assert.equal(await store.readArtifact('user-a', executionId, 'runtime-health.json'), '{"ok":true}');
    assert.equal(first.revisionId, sourceDigest({ 'apps/api/main.py': 'print("hi")\n', '.deplai/contracts/api.openapi.json': '{}', '.deplai/runtime-health.json': 'ignored' }, { 'logo.png': Buffer.from([0, 1, 2]) }));
    assert.equal(await store.readFile('user-a', first.projectId, first.revisionId, 'logo.png'), null);
    assert.deepEqual((await store.readBlob('user-a', first.projectId, first.revisionId, 'logo.png'))?.bytes, Buffer.from([0, 1, 2]));
    const again = await store.capture(root, context(executionId, 'failed'));
    assert.equal(again.appended, false);
    assert.equal((await store.chain(executionId)).length, 1);
    await writeFile(path.join(root, 'apps/api/main.py'), 'print("repaired")\n');
    const repaired = await store.capture(root, context(executionId, 'repair'));
    assert.equal(repaired.sequence, 2);
    assert.equal(repaired.parentRevisionId, first.revisionId);
    assert.notEqual(repaired.revisionId, first.revisionId);
    assert.equal(await store.readFile('user-a', first.projectId, first.revisionId, 'apps/api/main.py'), 'print("hi")\n');
    assert.equal(await store.readFile('user-a', repaired.projectId, repaired.revisionId, 'apps/api/main.py'), 'print("repaired")\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('capture enforces limits and path rules explicitly', async () => {
  assert.throws(() => prepareRevision({ '../escape.txt': 'x' }), RevisionCaptureError);
  assert.throws(() => prepareRevision({ 'C:/abs.txt': 'x' }), RevisionCaptureError);
  const store = createMemoryRevisionStore();
  const root = await tree({ 'big.txt': 'x'.repeat(1_000_001) });
  try {
    await assert.rejects(store.capture(root, context(randomUUID())), /revision file limit \(1 MB text, 4 MB binary\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('binary assets survive capture and materialize byte-exact', async () => {
  const store = createMemoryRevisionStore();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0xff, 0xfe]);
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
  const root = await tree({ 'public/logo.png': png, 'public/legacy.txt': latin1, 'app/page.tsx': 'export default 1\n' });
  const target = await mkdtemp(path.join(tmpdir(), 'revision-binary-'));
  try {
    const captured = await store.capture(root, context(randomUUID()));
    assert.deepEqual((await store.manifest(captured.projectId, captured.revisionId)).map(entry => entry.path), ['app/page.tsx', 'public/legacy.txt', 'public/logo.png']);
    const blob = await store.readBlob('user-a', captured.projectId, captured.revisionId, 'public/logo.png');
    assert.equal(blob?.binary, true);
    assert.equal(blob?.text, null);
    assert.equal((await store.readBlob('user-a', captured.projectId, captured.revisionId, 'app/page.tsx'))?.text, 'export default 1\n');
    await store.materialize('user-a', captured.projectId, captured.revisionId, target);
    assert.deepEqual(await readFile(path.join(target, 'public', 'logo.png')), png);
    assert.deepEqual(await readFile(path.join(target, 'public', 'legacy.txt')), latin1);
    const recaptured = await store.capture(target, context(randomUUID()));
    assert.equal(recaptured.revisionId, captured.revisionId);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test('materialize restores the exact tree into an empty target and never across owners', async () => {
  const store = createMemoryRevisionStore();
  const executionId = randomUUID();
  const captured = await store.captureFiles({ 'apps/web/app/page.tsx': 'export default 1\n', 'apps/api/main.py': 'x = 1\n' }, context(executionId));
  const target = await mkdtemp(path.join(tmpdir(), 'revision-target-'));
  try {
    const written = await store.materialize('user-a', captured.projectId, captured.revisionId, target);
    assert.deepEqual(written.sort(), ['apps/api/main.py', 'apps/web/app/page.tsx']);
    assert.equal(await readFile(path.join(target, 'apps', 'api', 'main.py'), 'utf8'), 'x = 1\n');
    await assert.rejects(store.materialize('user-a', captured.projectId, captured.revisionId, target), /must be empty/);
    const other = await mkdtemp(path.join(tmpdir(), 'revision-other-'));
    await assert.rejects(store.materialize('user-b', captured.projectId, captured.revisionId, other), /not owned/);
    assert.equal(await store.readFile('user-b', captured.projectId, captured.revisionId, 'apps/api/main.py'), null);
    await rm(other, { recursive: true, force: true });
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('a second execution keeps its own chain and the first remains intact', async () => {
  const store = createMemoryRevisionStore();
  const build1 = randomUUID();
  const build2 = randomUUID();
  const one = await store.captureFiles({ 'a.txt': 'one' }, context(build1, 'failed'));
  const two = await store.captureFiles({ 'a.txt': 'two' }, context(build2));
  const heads = await store.heads([build1, build2]);
  assert.equal(heads[build1].revisionId, one.revisionId);
  assert.equal(heads[build2].revisionId, two.revisionId);
  assert.equal(await store.readFile('user-a', one.projectId, one.revisionId, 'a.txt'), 'one');
});

test('lineage parents the first capture of a seeded execution on the seed revision', async () => {
  const store = createMemoryRevisionStore();
  const parent = randomUUID();
  const child = randomUUID();
  const seed = await store.captureFiles({ 'a.txt': 'one' }, context(parent, 'failed'));
  await store.recordLineage(child, { parentExecutionId: parent, seedRevisionId: seed.revisionId });
  const next = await store.captureFiles({ 'a.txt': 'fixed' }, context(child, 'contracts'));
  assert.equal(next.parentRevisionId, seed.revisionId);
  assert.deepEqual(await store.lineage(child), { parentExecutionId: parent, seedRevisionId: seed.revisionId });
});

test('conversation delete removes revisions and unreferenced objects only for that owner', async () => {
  const store = createMemoryRevisionStore();
  const executionId = randomUUID();
  await store.captureFiles({ 'a.txt': 'one', '.deplai/acceptance-report.json': '{}' }, context(executionId));
  await store.captureFiles({ 'b.txt': 'two' }, { userId: 'user-b', conversationId: 'conversation-b', executionId: randomUUID(), kind: 'task' });
  assert.equal(store.objectCount('user-a'), 2);
  await store.deleteConversation('user-a', 'conversation-a', [executionId]);
  assert.equal(store.objectCount('user-a'), 0);
  assert.equal(store.objectCount('user-b'), 1);
  assert.deepEqual(await store.chain(executionId), []);
});
