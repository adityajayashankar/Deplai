import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isWritable, compileFixedStackPlan } from '../v1/task-plan';
import { deterministicProductSpec } from '../v1/product-compiler';
import { sha256 } from './changeset';
import { isAllowed, parseCommand, redactOutput, runCommand } from './command';
import { projectTree, readFiles, writeFiles } from './files';
import { WorkspaceTools } from './index';
import { applyPatch } from './patch';
import { WorkspaceToolError, normalizeRelative, type WorkspacePolicy } from './paths';
import { searchFiles } from './search';

async function workspace(): Promise<{ root: string; policy: WorkspacePolicy; cleanup: () => Promise<void> }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'deplai-ws-')));
  await mkdir(path.join(root, 'app', 'products'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
  await mkdir(path.join(root, 'prisma'), { recursive: true });
  await writeFile(path.join(root, 'app', 'page.tsx'), 'export default function Page() {\n  return <h1>Welcome to your app</h1>;\n}\n');
  await writeFile(path.join(root, 'app', 'products', 'page.tsx'), 'export default function Products() {\n  return <ul className="grid">{/* ProductCard */}</ul>;\n}\n');
  await writeFile(path.join(root, 'app', 'dup.ts'), 'const a = 1;\nconst a = 1;\n');
  await writeFile(path.join(root, 'package.json'), '{"name":"app"}\n');
  await writeFile(path.join(root, '.env'), 'DATABASE_URL=postgresql://u:secret@db/app\n');
  await writeFile(path.join(root, 'node_modules', 'x', 'index.js'), 'ProductCard');
  await writeFile(path.join(root, 'public-logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  const spec = deterministicProductSpec('A shopping website with a cart and admin.');
  const task = compileFixedStackPlan(spec).find(item => item.kind === 'application')!;
  return { root, policy: { root, canWrite: relative => isWritable(task, relative) }, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('paths reject traversal, absolute, secret and dependency paths', () => {
  for (const bad of ['../x', '/etc/passwd', 'C:/x', 'app\\page.tsx', 'a/../../b', '.env', '.env.local', 'node_modules/x/index.js', 'certs/server.pem', '']) {
    assert.throws(() => normalizeRelative(bad), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'PATH_FORBIDDEN', bad);
  }
  assert.equal(normalizeRelative('./app/page.tsx'), 'app/page.tsx');
  assert.equal(normalizeRelative('.env.example'), '.env.example');
});

test('project tree and search skip secrets and dependencies', async () => {
  const ws = await workspace();
  try {
    const tree = await projectTree(ws.policy);
    assert.match(tree.text, /page\.tsx/);
    assert.equal(tree.text.includes('node_modules'), false);
    assert.equal(tree.text.includes('.env'), false);
    const results = await searchFiles(ws.policy, { queries: ['ProductCard', 'welcome', 'nothing-here'] });
    assert.deepEqual(results[0].hits.map(hit => hit.path), ['app/products/page.tsx']);
    assert.equal(results[1].hits[0].line, 2);
    assert.equal(results[2].hits.length, 0);
    const secret = await searchFiles(ws.policy, { queries: ['DATABASE_URL'] });
    assert.equal(secret[0].hits.length, 0);
    await assert.rejects(() => searchFiles(ws.policy, { queries: ['('], regex: true }), /invalid regular expression/);
  } finally { await ws.cleanup(); }
});

test('read_files batches, ranges, hashes and reports binary and missing files', async () => {
  const ws = await workspace();
  try {
    const result = await readFiles(ws.policy, [{ path: 'app/page.tsx', startLine: 2, endLine: 2 }, { path: 'public-logo.png' }, { path: 'missing.ts' }, { path: '.env' }]);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].content, '  return <h1>Welcome to your app</h1>;');
    assert.equal(result.files[0].sha256, sha256(await readFile(path.join(ws.root, 'app', 'page.tsx'), 'utf8')));
    assert.deepEqual(result.errors.map(item => item.code), ['INVALID_ENCODING', 'PATH_NOT_FOUND', 'PATH_FORBIDDEN']);
  } finally { await ws.cleanup(); }
});

test('write_files is atomic, respects the write boundary and detects stale files', async () => {
  const ws = await workspace();
  try {
    const set = await writeFiles(ws.policy, [
      { path: 'components/product-card.tsx', content: 'export function ProductCard() { return null; }\n' },
      { path: 'app/page.tsx', content: 'export default function Page() { return <main>Shop</main>; }\n' },
    ]);
    assert.deepEqual(set.files.map(file => [file.path, file.action]), [['app/page.tsx', 'modified'], ['components/product-card.tsx', 'created']]);
    await assert.rejects(
      () => writeFiles(ws.policy, [{ path: 'components/ok.tsx', content: 'x' }, { path: 'package.json', content: '{}' }]),
      (error: unknown) => error instanceof WorkspaceToolError && error.code === 'PATH_FORBIDDEN',
    );
    await assert.rejects(() => readFile(path.join(ws.root, 'components', 'ok.tsx')), /ENOENT/);
    assert.equal(await readFile(path.join(ws.root, 'package.json'), 'utf8'), '{"name":"app"}\n');
    await assert.rejects(
      () => writeFiles(ws.policy, [{ path: 'app/page.tsx', content: 'y', expectedSha256: 'a'.repeat(64) }]),
      (error: unknown) => error instanceof WorkspaceToolError && error.code === 'STALE_FILE',
    );
    await assert.rejects(() => writeFiles(ws.policy, [{ path: 'app/huge.tsx', content: 'x'.repeat(600 * 1024) }]), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'FILE_TOO_LARGE');
  } finally { await ws.cleanup(); }
});

test('apply_patch applies multi-file hunks atomically with precise error codes', async () => {
  const ws = await workspace();
  try {
    const before = await readFile(path.join(ws.root, 'app', 'page.tsx'), 'utf8');
    const set = await applyPatch(ws.policy, { files: [
      { path: 'app/page.tsx', expectedSha256: sha256(before), hunks: [{ oldText: '<h1>Welcome to your app</h1>', newText: '<h1>Northwind Goods</h1>' }] },
      { path: 'app/products/page.tsx', hunks: [{ oldText: 'className="grid"', newText: 'className="grid gap-6 sm:grid-cols-2"' }] },
      { path: 'components/badge.tsx', hunks: [{ oldText: '', newText: 'export const Badge = () => null;\n' }] },
    ] });
    assert.equal(set.files.length, 3);
    assert.match(await readFile(path.join(ws.root, 'app', 'page.tsx'), 'utf8'), /Northwind Goods/);

    const code = async (request: Parameters<typeof applyPatch>[1]) => {
      try { await applyPatch(ws.policy, request); return 'OK'; } catch (error) { assert.ok(error instanceof WorkspaceToolError); return error.code; }
    };
    const snapshot = await readFile(path.join(ws.root, 'app', 'page.tsx'), 'utf8');
    assert.equal(await code({ files: [
      { path: 'app/page.tsx', hunks: [{ oldText: 'Northwind Goods', newText: 'Changed' }] },
      { path: 'app/products/page.tsx', hunks: [{ oldText: 'this text is not there', newText: 'x' }] },
    ] }), 'NO_MATCH');
    assert.equal(await readFile(path.join(ws.root, 'app', 'page.tsx'), 'utf8'), snapshot, 'failed patch writes nothing');
    assert.equal(await code({ files: [{ path: 'app/dup.ts', hunks: [{ oldText: 'const a = 1;', newText: 'const b = 2;' }] }] }), 'AMBIGUOUS_MATCH');
    assert.equal(await code({ files: [{ path: 'app/page.tsx', expectedSha256: sha256(before), hunks: [{ oldText: 'Northwind', newText: 'X' }] }] }), 'STALE_FILE');
    assert.equal(await code({ files: [{ path: 'package.json', hunks: [{ oldText: 'app', newText: 'x' }] }] }), 'PATH_FORBIDDEN');
    assert.equal(await code({ files: [{ path: '../escape.ts', hunks: [{ oldText: '', newText: 'x' }] }] }), 'PATH_FORBIDDEN');
    assert.equal(await code({ files: [] }), 'INVALID_PATCH');
    assert.equal(await code({ files: [{ path: 'app/page.tsx', hunks: [{ oldText: '', newText: 'x' }] }] }), 'INVALID_PATCH');
    assert.equal(await code({ files: [{ path: 'app/page.tsx', hunks: [{ oldText: 'Northwind', newText: 'a\u0000b' }] }] }), 'INVALID_ENCODING');

    await writeFile(path.join(ws.root, 'app', 'ws.tsx'), 'const x = 1;   \nconst y = 2;\n');
    assert.equal(await code({ files: [{ path: 'app/ws.tsx', hunks: [{ oldText: 'const x = 1;\nconst y = 2;', newText: 'const x = 3;\nconst y = 4;' }] }] }), 'OK');
    assert.equal(await readFile(path.join(ws.root, 'app', 'ws.tsx'), 'utf8'), 'const x = 3;\nconst y = 4;\n');
  } finally { await ws.cleanup(); }
});

test('apply_patch accepts unified diffs', async () => {
  const ws = await workspace();
  try {
    const diff = [
      '--- a/app/page.tsx',
      '+++ b/app/page.tsx',
      '@@ -1,3 +1,3 @@',
      ' export default function Page() {',
      '-  return <h1>Welcome to your app</h1>;',
      '+  return <h1>Storefront</h1>;',
      ' }',
      '--- /dev/null',
      '+++ b/components/new.tsx',
      '@@ -0,0 +1 @@',
      '+export const New = 1;',
      '',
    ].join('\n');
    const set = await applyPatch(ws.policy, { unifiedDiff: diff });
    assert.deepEqual(set.files.map(file => file.action), ['modified', 'created']);
    assert.match(await readFile(path.join(ws.root, 'app', 'page.tsx'), 'utf8'), /Storefront/);
    await assert.rejects(() => applyPatch(ws.policy, { unifiedDiff: diff.replace('Welcome to your app', 'Something else') }), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'NO_MATCH');
  } finally { await ws.cleanup(); }
});

test('symlinked directories cannot be used to escape the workspace', async (t) => {
  const ws = await workspace();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'deplai-outside-'));
  try {
    try {
      await symlink(outside, path.join(ws.root, 'app', 'link'), 'junction');
    } catch {
      t.skip('symlinks are not permitted on this host');
      return;
    }
    await assert.rejects(() => writeFiles(ws.policy, [{ path: 'app/link/evil.ts', content: 'x' }]), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'PATH_FORBIDDEN');
    await assert.rejects(() => readFile(path.join(outside, 'evil.ts')), /ENOENT/);
  } finally {
    await ws.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('run_command only runs exact allowlisted argv without a shell', async () => {
  assert.throws(() => parseCommand('npx tsc --noEmit && rm -rf /'), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'COMMAND_DENIED');
  assert.throws(() => parseCommand('npm run build | tee x'), /shell syntax/);
  assert.equal(isAllowed(['npx', 'tsc', '--noEmit'], [['npx', 'tsc', '--noEmit']]), true);
  assert.equal(isAllowed(['npx', 'tsc', '--noEmit', '--watch'], [['npx', 'tsc', '--noEmit']]), false);
  assert.equal(redactOutput('url postgresql://user:pw@db:5432/app token=abc'), 'url postgresql://[redacted]@db:5432/app token=[redacted]');
  const ws = await workspace();
  try {
    await assert.rejects(() => runCommand('curl http://example.com', { cwd: ws.root }), (error: unknown) => error instanceof WorkspaceToolError && error.code === 'COMMAND_DENIED');
    const ok = await runCommand('node --version', { cwd: ws.root, allowlist: [['node', '--version']], env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' } });
    assert.equal(ok.ok, true);
    assert.match(ok.output, /^v\d+/);
  } finally { await ws.cleanup(); }
});

test('tool registry enforces the budget and records changed paths', async () => {
  const ws = await workspace();
  try {
    const events: string[] = [];
    const tools = new WorkspaceTools({ policy: ws.policy, command: {}, toolBudget: 3, onEvent: event => events.push(`${event.tool}:${event.ok}`) });
    const tree = await tools.execute('project_tree', {});
    assert.equal(tree.ok, true);
    const write = await tools.execute('write_files', { files: [{ path: 'components/a.tsx', content: 'export {};\n' }] });
    assert.match(write.text, /^CHANGESET 1 file/);
    const denied = await tools.execute('apply_patch', { files: [{ path: 'package.json', hunks: [{ oldText: 'app', newText: 'x' }] }] });
    assert.equal(denied.code, 'PATH_FORBIDDEN');
    const exhausted = await tools.execute('read_files', { files: [{ path: 'app/page.tsx' }] });
    assert.equal(exhausted.code, 'BUDGET_EXCEEDED');
    assert.deepEqual(tools.changedPaths, ['components/a.tsx']);
    assert.deepEqual(events, ['project_tree:true', 'write_files:true', 'apply_patch:false', 'read_files:false']);
  } finally { await ws.cleanup(); }
});
