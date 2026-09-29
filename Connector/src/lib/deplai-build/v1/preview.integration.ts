import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BrowserRuntime } from '../browser/runtime';
import { snapshotFindings } from '../critics/deterministic';
import { readSourceTree, sourceDigest } from '../project-revision';
import { materializeStarter } from '../stack/starter';
import { runtimeImagePresent, startV1Preview, stopV1PreviewsForExecution } from './preview';

const executionId = `it-${Date.now().toString(36)}`;
let workspace = '';

const ACTION_PROBE = `import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

export default async function ActionProbe() {
  const value = (await cookies()).get('probe')?.value ?? 'none';
  async function submit() {
    'use server';
    (await cookies()).set('probe', 'set', { httpOnly: true, sameSite: 'lax', path: '/' });
    redirect('/action-probe');
  }
  return (
    <main>
      <p data-probe="">{value}</p>
      <form action={submit}><button type="submit">Run action</button></form>
    </main>
  );
}
`;

after(async () => {
  await stopV1PreviewsForExecution(executionId);
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

test('the starter boots as a nextjs-v1 preview, renders on both viewports and serves Server Actions through the router', { timeout: 900_000 }, async (t) => {
  if (!await runtimeImagePresent()) return t.skip('deplai-nextjs-runtime:1.0.0 is not built (npx tsx scripts/build-coding-worker.ts)');
  workspace = await mkdtemp(path.join(tmpdir(), 'deplai-v1-preview-'));
  await materializeStarter(workspace);
  await mkdir(path.join(workspace, 'app', 'action-probe'), { recursive: true });
  await writeFile(path.join(workspace, 'app', 'action-probe', 'page.tsx'), ACTION_PROBE, 'utf8');
  const tree = await readSourceTree(workspace, { includeBinary: true });
  const revisionId = sourceDigest(tree.files, tree.blobs);
  const phases: string[] = [];
  const preview = await startV1Preview({
    userId: 'integration-user',
    executionId,
    conversationId: 'integration-conversation',
    revisionId,
    source: workspace,
    onPhase: (phase, state) => { phases.push(`${phase}:${state}`); },
  });
  assert.equal(preview.status, 'healthy', JSON.stringify(preview.failure));
  assert.ok(preview.origin?.startsWith('http://127.0.0.1:'));
  assert.equal(preview.accounts.length, 2);
  assert.ok(phases.includes('health:passed'), phases.join(','));

  const health = await fetch(`${preview.origin}/api/health`).then(response => response.json()) as { status: string; db: string };
  assert.deepEqual(health, { status: 'ok', db: 'ok' });

  const runtime = await BrowserRuntime.open(preview.origin!);
  try {
    for (const viewport of ['desktop', 'mobile'] as const) {
      const snapshot = await runtime.snapshot('/', viewport);
      assert.equal(snapshot.status, 200);
      assert.ok(snapshot.screenshot.length > 5_000, 'screenshot captured');
      const blocking = snapshotFindings(snapshot).filter(item => item.severity === 'BLOCKING');
      assert.deepEqual(blocking, []);
    }
  } finally {
    await runtime.close();
  }

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const actionStatuses: number[] = [];
    page.on('response', response => { if (response.request().method() === 'POST') actionStatuses.push(response.status()); });
    await page.goto(`${preview.origin}/action-probe`);
    assert.equal(await page.textContent('[data-probe]'), 'none');
    await page.click('button[type=submit]');
    await page.waitForFunction(() => document.querySelector('[data-probe]')?.textContent === 'set', undefined, { timeout: 15_000 })
      .catch(() => assert.fail(`the Server Action did not complete through the preview router (POST statuses: ${actionStatuses.join(',') || 'none'})`));
    assert.ok(actionStatuses.length > 0 && actionStatuses.every(status => status < 400), `POST statuses: ${actionStatuses.join(',')}`);
  } finally {
    await browser.close();
  }
});
