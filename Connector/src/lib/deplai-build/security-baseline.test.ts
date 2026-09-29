import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { securityFindings } from './application-preview-gate';
import { ensureBearerRules, runSecurityBaseline } from './security-baseline';

test('Bearer runs offline with the pinned rules and still reports a critical finding in generated code', { timeout: 360_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-security-bearer-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'import subprocess\nfrom fastapi import FastAPI\napp = FastAPI()\n@app.get("/run")\ndef run(cmd: str):\n    subprocess.call(cmd, shell=True)\n    return {}\n');
    const result = await runSecurityBaseline(root);
    const bearer = result.checks.find(check => check.tool === 'bearer');
    if (bearer?.status === 'unavailable' && /could not be fetched/.test(bearer.detail)) return;
    assert.equal(bearer?.status, 'failed', bearer?.detail);
    assert.match(bearer?.detail ?? '', /critical dangerous-code finding/);
    assert.equal(result.ok, false);
    assert.deepEqual(securityFindings(result).filter(item => item.startsWith('bearer:')).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a Bearer rule pack that does not match its pinned digest is rejected and not cached', async () => {
  const cache = await mkdtemp(path.join(tmpdir(), 'deplai-bearer-cache-'));
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(Buffer.from('tampered'))) as typeof fetch;
  try {
    await assert.rejects(() => ensureBearerRules(undefined, cache), /do not match the pinned digest/);
    assert.deepEqual(await readdir(cache), []);
  } finally {
    globalThis.fetch = original;
    await rm(cache, { recursive: true, force: true });
  }
});

test('an unavailable scanner blocks Ready but is not sent to the repair model', () => {
  const findings = securityFindings({ ok: false, checks: [
    { tool: 'gitleaks', version: '8.21.2', status: 'passed', findings: 0, detail: 'No secrets found.' },
    { tool: 'bearer', version: 'pinned image', status: 'unavailable', findings: 0, detail: 'Bearer rules could not be fetched: timeout' },
    { tool: 'grype', version: '0.117.0', status: 'failed', findings: 1, detail: '1 critical dependency finding(s).' },
  ] });
  assert.deepEqual(findings, ['grype: 1 critical dependency finding(s).']);
});

test('security baseline scans a generated source tree and reports tool outcomes without source excerpts', { timeout: 360_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-security-fixture-'));
  try {
    await writeFile(path.join(root, 'main.py'), 'def health():\n    return {"ok": True}\n');
    const result = await runSecurityBaseline(root);
    assert.deepEqual(result.checks.map(check => check.tool), ['gitleaks', 'bearer', 'syft', 'grype']);
    for (const check of result.checks) assert.ok(check.detail.length < 200);
    assert.equal(result.ok, true, JSON.stringify(result.checks));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
