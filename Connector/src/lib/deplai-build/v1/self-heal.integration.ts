import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BrowserRuntime } from '../browser/runtime';
import { snapshotFindings } from '../critics/deterministic';
import { createMemoryRevisionStore } from '../revision-store';
import { materializeStarter } from '../stack/starter';
import { runtimeImagePresent, startV1Preview, stopV1Preview, stopV1PreviewsForExecution, type V1Preview } from './preview';
import { runSelfHealingLoop } from './self-heal';

/**
 * Live self-healing proof: a deliberate mobile-only horizontal overflow is observed in a real
 * preview by real Chromium, repaired, captured as a child revision and verified clean after the
 * preview is rebuilt from that revision. The repair step is deterministic here (it removes the
 * fixture) so the proof exercises boot, observation, capture and reboot rather than a model.
 */

const USER = 'heal-user';
const CONVERSATION = 'heal-conversation';
const executionId = randomUUID();
const FIXTURE = '      <div data-fixture="overflow" style={{ width: 600 }} className="mt-6 h-4 bg-slate-300" />\n';
const roots: string[] = [];

after(async () => {
  await stopV1PreviewsForExecution(executionId);
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test('a mobile overflow is found in the live preview, repaired into a child revision and verified clean', { timeout: 1_800_000 }, async (t) => {
  if (!await runtimeImagePresent()) return t.skip('deplai-nextjs-runtime:1.0.0 is not built');
  const store = createMemoryRevisionStore();
  const workspace = await mkdtemp(path.join(tmpdir(), 'deplai-heal-ws-'));
  roots.push(workspace);
  await materializeStarter(workspace);
  const page = path.join(workspace, 'app', 'page.tsx');
  const original = await readFile(page, 'utf8');
  const injected = original.replace(/(\r?\n)(\s*<\/main>)/, `$1${FIXTURE}$2`);
  assert.ok(injected.includes('data-fixture="overflow"'), 'the overflow fixture was injected into the starter home page');
  await writeFile(page, injected);
  const context = { userId: USER, conversationId: CONVERSATION, executionId };
  const initial = await store.capture(workspace, { ...context, kind: 'task', taskId: 'task-fixture' });

  const booted: Array<{ revisionId: string; preview: V1Preview }> = [];
  const observed: Array<Record<string, number>> = [];
  const result = await runSelfHealingLoop(initial.revisionId, {
    boot: async (revisionId) => {
      const source = await mkdtemp(path.join(tmpdir(), 'deplai-heal-src-'));
      roots.push(source);
      await store.materialize(USER, initial.projectId, revisionId, source);
      const preview = await startV1Preview({ ...context, revisionId, source });
      booted.push({ revisionId, preview });
      return preview;
    },
    evaluate: async (preview) => {
      const runtime = await BrowserRuntime.open(preview.origin!);
      try {
        const findings = [];
        const overflow: Record<string, number> = {};
        for (const viewport of ['desktop', 'mobile'] as const) {
          const snapshot = await runtime.snapshot('/', viewport);
          overflow[viewport] = snapshot.layout.horizontalOverflowPx;
          findings.push(...snapshotFindings(snapshot));
        }
        observed.push(overflow);
        return { findings, incomplete: null, evidence: { overflow } };
      } finally {
        await runtime.close();
      }
    },
    repair: async () => {
      const current = await readFile(page, 'utf8');
      await writeFile(page, current.replace(FIXTURE, ''));
      const captured = await store.capture(workspace, { ...context, kind: 'repair', taskId: 'task-repair-1' });
      return { changed: captured.revisionId !== initial.revisionId, revisionId: captured.revisionId, code: 'TASK_COMPLETED', summary: 'removed the fixed-width element' };
    },
    release: async (preview) => { await stopV1Preview(preview.previewId); },
  });

  assert.equal(result.stop, 'clean', JSON.stringify(result.epochs.map(epoch => ({ epoch: epoch.epoch, status: epoch.previewStatus, failure: epoch.previewFailure, findings: epoch.findings.map(item => `${item.severity} ${item.category} ${item.viewport}`) }))));
  assert.equal(result.epochs.length, 2, `overflow observed per epoch: ${JSON.stringify(observed)}`);
  const [first, second] = result.epochs;
  const overflow = first.findings.find(item => item.category === 'horizontal-overflow');
  assert.ok(overflow, 'the first epoch observed the overflow');
  assert.equal(overflow.severity, 'MAJOR');
  assert.equal(overflow.viewport, 'mobile');
  assert.ok(!first.findings.some(item => item.category === 'horizontal-overflow' && item.viewport === 'desktop'), 'the fixture only overflows the mobile viewport');
  assert.equal(first.repair?.changed, true);
  assert.notEqual(result.revisionId, initial.revisionId, 'the repair produced a child revision');
  assert.equal(second.revisionId, result.revisionId);
  assert.equal(second.actionable, 0);
  assert.deepEqual(booted.map(item => item.revisionId), [initial.revisionId, result.revisionId], 'the preview was rebuilt from the repaired revision');
  assert.equal(result.preview?.revisionId, result.revisionId);
  const chain = await store.chain(executionId);
  assert.equal(chain.at(-1)?.parentRevisionId, initial.revisionId);
});
