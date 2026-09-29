import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { STACK_MANIFEST, checkPackageJson, stackManifestHash, stackManifestRef, starterTemplateRoot } from './manifest';
import { materializeStarter, readStarterFiles } from './starter';

test('stack manifest pins every package and never uses latest', () => {
  for (const [name, version] of Object.entries({ ...STACK_MANIFEST.packages, ...STACK_MANIFEST.devPackages })) {
    assert.match(version, /^\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/, `${name} must be an exact version`);
  }
  assert.match(STACK_MANIFEST.node.imageDigest, /^sha256:[0-9a-f]{64}$/);
});

test('stack manifest hash is stable and changes with the manifest', () => {
  assert.equal(stackManifestHash(), stackManifestHash());
  const changed = { ...STACK_MANIFEST, packages: { ...STACK_MANIFEST.packages, next: '0.0.0' } };
  assert.notEqual(stackManifestHash(changed), stackManifestHash());
  assert.deepEqual(stackManifestRef(), { id: 'nextjs-v1', version: STACK_MANIFEST.version, sha256: stackManifestHash() });
});

test('starter package.json matches the manifest exactly', async () => {
  const raw = await readFile(path.join(starterTemplateRoot(), 'package.json'), 'utf8');
  assert.deepEqual(checkPackageJson(raw), []);
});

test('starter lockfile resolves the pinned stack versions', async () => {
  const lock = JSON.parse(await readFile(path.join(starterTemplateRoot(), 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> };
  for (const [name, version] of Object.entries({ ...STACK_MANIFEST.packages, ...STACK_MANIFEST.devPackages })) {
    assert.equal(lock.packages[`node_modules/${name}`]?.version, version, `${name} lock version`);
  }
});

test('package check reports forbidden frameworks, drift, missing and unpinned packages', () => {
  const pkg = JSON.stringify({ dependencies: { ...STACK_MANIFEST.packages, next: '15.0.0', express: '5.0.0', lodash: 'latest' }, devDependencies: { typescript: '5.9.3' } });
  const violations = checkPackageJson(pkg);
  assert.ok(violations.some(item => item.package === 'express' && item.reason === 'forbidden'));
  assert.ok(violations.some(item => item.package === 'next' && item.reason === 'version-drift'));
  assert.ok(violations.some(item => item.package === 'lodash' && item.reason === 'unpinned'));
  assert.ok(violations.some(item => item.package === 'prisma' && item.reason === 'missing'));
});

test('starter contains infrastructure only and materializes byte-exact', async () => {
  const files = await readStarterFiles();
  for (const required of ['app/layout.tsx', 'app/page.tsx', 'app/api/health/route.ts', 'lib/db.ts', 'lib/env.ts', 'auth.ts', 'prisma/schema.prisma', 'prisma/seed.ts', 'Dockerfile', '.env.example', 'public/favicon.svg']) {
    assert.ok(files.has(required), required);
  }
  const corpus = [...files.entries()].filter(([name]) => name !== 'package-lock.json').map(([, bytes]) => bytes.toString('utf8')).join('\n').toLowerCase();
  for (const product of ['product', 'cart', 'order', 'customer record', 'invoice']) assert.ok(!corpus.includes(`model ${product}`), `starter must not define ${product}`);
  const target = await mkdtemp(path.join(os.tmpdir(), 'deplai-starter-'));
  try {
    const written = await materializeStarter(target);
    assert.deepEqual(written, [...files.keys()].sort());
    assert.ok((await readFile(path.join(target, 'public', 'favicon.svg'))).equals(files.get('public/favicon.svg')!));
    await assert.rejects(materializeStarter(target), /empty/);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});
