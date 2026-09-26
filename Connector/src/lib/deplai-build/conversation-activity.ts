import path from 'node:path';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { retainedConversationRun } from './conversation-runs';
import { ConversationAccessError } from './conversation-types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CANCEL_WAIT_MS = 8_000;

type Slot = {
  abort: AbortController;
  worktrees: Set<string>;
  previews: Set<string>;
  holders: number;
};

const closed = new Set<string>();
const slots = new Map<string, Slot>();

function keyOf(conversationId: string) {
  return conversationId.toLowerCase();
}

export function conversationClosed(conversationId: string) {
  return closed.has(keyOf(conversationId));
}

export function sealConversation(conversationId: string) {
  const key = keyOf(conversationId);
  closed.add(key);
  slots.get(key)?.abort.abort();
}

export function trustedBuildWorktree(root: string) {
  if (!root || root.includes('\0')) return false;
  const resolved = path.resolve(root);
  const base = path.resolve(tmpdir());
  const relative = path.relative(base, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  return path.basename(resolved).startsWith('deplai-build-');
}

export function beginConversationWork(conversationId: string) {
  const key = keyOf(conversationId);
  if (closed.has(key)) {
    const abort = new AbortController();
    abort.abort();
    return {
      signal: abort.signal,
      trackWorktree(_root: string) {},
      trackPreview(_id: string) {},
      release() {},
    };
  }
  let slot = slots.get(key);
  if (!slot) {
    slot = { abort: new AbortController(), worktrees: new Set(), previews: new Set(), holders: 0 };
    slots.set(key, slot);
  }
  const current = slot;
  current.holders += 1;
  return {
    signal: current.abort.signal,
    trackWorktree(root: string) {
      if (trustedBuildWorktree(root)) current.worktrees.add(path.resolve(root));
    },
    trackPreview(id: string) {
      if (UUID.test(id)) current.previews.add(id.toLowerCase());
    },
    release() {
      current.holders = Math.max(0, current.holders - 1);
      if (current.holders === 0 && !closed.has(key) && slots.get(key) === current) slots.delete(key);
    },
  };
}

export function trackedPreviews(conversationId: string) {
  return [...(slots.get(keyOf(conversationId))?.previews ?? [])];
}

export async function discardTrackedWorktrees(conversationId: string) {
  const slot = slots.get(keyOf(conversationId));
  if (!slot) return;
  for (const root of slot.worktrees) {
    if (!trustedBuildWorktree(root)) continue;
    await rm(root, { recursive: true, force: true });
  }
  slot.worktrees.clear();
}

export function forgetConversationRuntime(conversationId: string) {
  slots.delete(keyOf(conversationId));
}

export async function cancelConversationWork(conversationId: string) {
  sealConversation(conversationId);
  const started = Date.now();
  while (Date.now() - started < CANCEL_WAIT_MS) {
    const pending = retainedConversationRun(conversationId);
    if (!pending) return;
    await Promise.race([
      pending.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
    ]);
  }
}

export function rejectIfClosed<T>(conversationId: string, signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted || conversationClosed(conversationId)) return Promise.reject(new ConversationAccessError(404));
  return new Promise((resolve, reject) => {
    const fail = () => reject(new ConversationAccessError(404));
    const onAbort = () => fail();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then((value) => {
      if (signal.aborted || conversationClosed(conversationId)) fail();
      else resolve(value);
    }, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function resetConversationActivity() {
  closed.clear();
  for (const slot of slots.values()) slot.abort.abort();
  slots.clear();
}
