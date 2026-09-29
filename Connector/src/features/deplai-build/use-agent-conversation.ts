'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { readSessionList } from './agent-workspace/agent-sessions';
import { clarificationReadyForBuild, nextConversationPath, openClarification, shouldApplyHydration } from '@/lib/deplai-build/conversation-view';
import { mergeAuthoritativeWorkspace } from '@/lib/deplai-build/execution-progress';
import type { ConversationRecord, ConversationWorkspace } from '@/lib/deplai-build/conversation-types';

const SESSIONS_KEY = 'deplai.agent.sessions';
const LEGACY_KEY = 'deplai.agent.recent';
const ACTIVE_KEY = 'deplai.agent.active';

type Load = 'boot' | 'loading' | 'ready' | 'error' | 'denied';

type Inflight = { controller: AbortController };
const inflight = new Map<string, Inflight>();
const published = new Map<string, ConversationWorkspace>();
const removed = new Set<string>();
const deleting = new Set<string>();
const listeners = new Set<(conversationId: string) => void>();
let legacyImport: Promise<void> | null = null;

function notify(conversationId: string) {
  for (const listener of listeners) listener(conversationId);
}

function publish(conversationId: string, workspace: ConversationWorkspace) {
  if (removed.has(conversationId)) return;
  const merged = mergeAuthoritativeWorkspace(workspace, published.get(conversationId) ?? null);
  published.set(conversationId, merged);
  notify(conversationId);
}

async function readJson(response: Response) {
  const data = await response.json().catch(() => ({})) as { error?: string; workspace?: ConversationWorkspace; conversation?: ConversationRecord; conversations?: ConversationRecord[] };
  if (!response.ok) {
    const error = new Error(data.error || 'Request failed') as Error & { status?: number; workspace?: ConversationWorkspace };
    error.status = response.status;
    error.workspace = data.workspace;
    throw error;
  }
  return data;
}

async function importLegacyOnce() {
  if (legacyImport) return legacyImport;
  legacyImport = (async () => {
    try {
      const current = window.localStorage.getItem(SESSIONS_KEY);
      const legacy = window.localStorage.getItem(LEGACY_KEY);
      const sessions = readSessionList(current, legacy);
      if (!sessions.length) return;
      const response = await fetch('/api/build/conversations/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessions }),
      });
      if (!response.ok) throw new Error('import failed');
      window.localStorage.removeItem(SESSIONS_KEY);
      window.localStorage.removeItem(LEGACY_KEY);
      window.sessionStorage.removeItem(ACTIVE_KEY);
    } catch (error) {
      legacyImport = null;
      throw error;
    }
  })();
  return legacyImport;
}

export function useAgentConversation(conversationId?: string) {
  const router = useRouter();
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [workspace, setWorkspace] = useState<ConversationWorkspace | null>(null);
  const [load, setLoad] = useState<Load>('boot');
  const [hydrationError, setHydrationError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState('');
  const [bootNonce, setBootNonce] = useState(0);
  const generation = useRef(0);
  const activeId = useRef(conversationId || '');
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const resumeRef = useRef<(id: string, source: ConversationWorkspace) => void>(() => {});
  const resumedClarification = useRef(new Set<string>());
  const workspaceRef = useRef(workspace);
  const dirty = useRef(false);
  const choiceTimer = useRef(0);
  const choiceDraft = useRef<{ conversationId: string; clarificationId: string; choices: Record<string, string>; custom: Record<string, string> } | null>(null);
  activeId.current = conversationId || '';
  workspaceRef.current = workspace;

  const refreshList = useCallback(async () => {
    const response = await fetch('/api/build/conversations', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json() as { conversations?: ConversationRecord[] };
    if (Array.isArray(data.conversations)) setConversations(data.conversations.filter((item) => !removed.has(item.id)));
  }, []);

  const applyWorkspace = useCallback((next: ConversationWorkspace) => {
    if (removed.has(next.conversation.id)) return;
    setWorkspace((current) => {
      if (!dirty.current || !current || current.conversation.id !== next.conversation.id) return next;
      return {
        ...next,
        clarifications: next.clarifications.map((item) => {
          const local = current.clarifications.find((candidate) => candidate.id === item.id);
          return item.status === 'open' && local ? { ...item, choices: local.choices, custom: local.custom } : item;
        }),
      };
    });
    setConversations((current) => {
      const without = current.filter((item) => item.id !== next.conversation.id);
      return [next.conversation, ...without].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
    setPending('');
    setLoad('ready');
    setHydrationError('');
  }, []);

  const hydrate = useCallback(async (id: string, gen: number, quiet = false) => {
    if (removed.has(id)) return;
    if (!quiet) {
      setLoad('loading');
      setWorkspace(null);
      setHydrationError('');
    }
    try {
      const response = await fetch(`/api/build/conversations/${id}/workspace`, { cache: 'no-store' });
      const data = await readJson(response);
      if (!data.workspace) throw new Error('Unable to load conversation');
      if (removed.has(data.workspace.conversation.id)) return;
      if (!shouldApplyHydration(activeId.current, data.workspace.conversation.id, gen, generation.current)) return;
      const chosen = mergeAuthoritativeWorkspace(data.workspace, published.get(data.workspace.conversation.id) ?? null);
      published.set(chosen.conversation.id, chosen);
      if (inflight.has(id) && chosen.conversation.status === 'idle' && chosen.messages.length === 0) {
        setLoad('loading');
        return;
      }
      applyWorkspace(chosen);
      resumeRef.current(id, chosen);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 404) {
        if (deleting.has(id)) return;
        published.delete(id);
        removed.add(id);
        if (generation.current !== gen || activeId.current !== id) return;
        setWorkspace(null);
        try {
          const listed = await fetch('/api/build/conversations', { cache: 'no-store' });
          const body = await listed.json().catch(() => ({})) as { conversations?: ConversationRecord[] };
          const list = Array.isArray(body.conversations) ? body.conversations.filter((item) => item.id !== id && !removed.has(item.id)) : [];
          setConversations(list);
          const href = nextConversationPath(list, id, id);
          if (href) router.replace(href);
          else setLoad('ready');
        } catch {
          setLoad('error');
          setHydrationError('This conversation is no longer available.');
        }
        return;
      }
      if (quiet || generation.current !== gen || activeId.current !== id) return;
      setLoad(status === 403 ? 'denied' : 'error');
      setHydrationError(error instanceof Error ? error.message : 'Unable to load conversation');
    }
  }, [applyWorkspace, router]);

  const hydrateRef = useRef(hydrate);
  const refreshRef = useRef(refreshList);
  const routerRef = useRef(router);
  const applyRef = useRef(applyWorkspace);
  hydrateRef.current = hydrate;
  refreshRef.current = refreshList;
  routerRef.current = router;
  applyRef.current = applyWorkspace;

  useEffect(() => {
    const listener = (id: string) => {
      if (removed.has(id) || deleting.has(id)) return;
      void refreshRef.current();
      const next = published.get(id);
      if (id !== activeId.current) return;
      if (!next) {
        void hydrateRef.current(id, ++generation.current, true);
        return;
      }
      const gen = ++generation.current;
      if (!shouldApplyHydration(activeId.current, next.conversation.id, gen, generation.current)) return;
      const chosen = mergeAuthoritativeWorkspace(next, workspaceRef.current?.conversation.id === next.conversation.id ? workspaceRef.current : null);
      applyRef.current(chosen);
      resumeRef.current(id, next);
      setBusy(inflight.has(id));
    };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);

  useEffect(() => {
    const gen = ++generation.current;
    setPending('');
    setActionError('');
    void refreshRef.current();
    if (!conversationId) {
      setLoad('loading');
      setWorkspace(null);
      void (async () => {
        await importLegacyOnce().catch(() => undefined);
        if (generation.current !== gen) return;
        try {
          const response = await fetch('/api/build/conversations', { cache: 'no-store' });
          const data = await readJson(response);
          if (generation.current !== gen) return;
          const list = Array.isArray(data.conversations) ? data.conversations : [];
          setConversations(list);
          if (list[0]) routerRef.current.replace(`/dashboard/agents/${list[0].id}`);
          else setLoad('ready');
        } catch (error) {
          if (generation.current !== gen) return;
          setLoad('error');
          setHydrationError(error instanceof Error ? error.message : 'Unable to load conversations');
        }
      })();
      return;
    }
    void hydrateRef.current(conversationId, gen);
  }, [bootNonce, conversationId]);

  const watchedStatus = workspace && conversationId && workspace.conversation.id === conversationId ? workspace.conversation.status : '';
  const watchedExecution = workspace && conversationId && workspace.conversation.id === conversationId
    ? workspace.executions.some((item) => item.status === 'running')
    : false;
  useEffect(() => {
    if (!conversationId || (!busy && watchedStatus !== 'preparing' && watchedStatus !== 'writing' && !watchedExecution)) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void hydrateRef.current(conversationId, generation.current, true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [busy, conversationId, watchedExecution, watchedStatus]);

  useEffect(() => {
    if (!conversationId) return;
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      void hydrateRef.current(conversationId, generation.current, true);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [conversationId]);

  const flushChoices = useCallback(async () => {
    const draft = choiceDraft.current;
    if (!draft || !dirty.current) return;
    dirty.current = false;
    try {
      const response = await fetch(`/api/build/conversations/${draft.conversationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'choices', clarificationId: draft.clarificationId, choices: draft.choices, custom: draft.custom }),
      });
      if (!response.ok) dirty.current = true;
    } catch {
      dirty.current = true;
    }
  }, []);

  useEffect(() => () => {
    window.clearTimeout(choiceTimer.current);
    void flushChoices();
  }, [conversationId, flushChoices]);

  const track = useCallback(async (id: string, url: string, body: unknown) => {
    const current = inflight.get(id);
    const controller = current?.controller ?? new AbortController();
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    inflight.set(id, { controller });
    if (activeId.current === id) setBusy(true);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await readJson(response);
      if (data.workspace) publish(id, data.workspace);
      return data;
    } catch (error) {
      const failed = error as { workspace?: ConversationWorkspace; name?: string };
      if (failed.workspace) publish(id, failed.workspace);
      else if (failed.name !== 'AbortError') notify(id);
      throw error;
    } finally {
      if (inflight.get(id)?.controller === controller) inflight.delete(id);
      if (activeId.current === id) setBusy(false);
      notify(id);
    }
  }, []);

  const createRecord = useCallback(async () => {
    const response = await fetch('/api/build/conversations', { method: 'POST' });
    const data = await readJson(response);
    if (!data.conversation) throw new Error('Unable to create a conversation.');
    setConversations((current) => [data.conversation!, ...current.filter((item) => item.id !== data.conversation!.id)]);
    return data.conversation;
  }, []);

  const createNew = useCallback(async () => {
    setActionError('');
    const conversation = await createRecord();
    router.push(`/dashboard/agents/${conversation.id}`);
    return conversation;
  }, [createRecord, router]);

  const startResolvedBuild = useCallback(async (id: string, source: ConversationWorkspace) => {
    const clarification = clarificationReadyForBuild(source);
    if (!clarification) return;
    publish(id, { ...source, conversation: { ...source.conversation, status: 'writing' } });
    try {
      await track(id, '/api/build/run', { conversationId: id, interviewId: clarification.id, answers: [] });
    } catch (error) {
      const failed = error as { name?: string; workspace?: ConversationWorkspace; status?: number };
      if (failed.name === 'AbortError' || failed.status === 409) return;
      if (!failed.workspace) publish(id, source);
      setActionError(error instanceof Error ? error.message : 'The codebase could not be written.');
    }
  }, [track]);

  resumeRef.current = (id, source) => {
    const ready = clarificationReadyForBuild(source);
    if (!ready || inflight.has(id) || resumedClarification.current.has(ready.id)) return;
    resumedClarification.current.add(ready.id);
    void startResolvedBuild(id, source);
  };

  const sendRequest = useCallback(async (text: string) => {
    setActionError('');
    let id = conversationId;
    if (!id) {
      const created = await createRecord();
      id = created.id;
      inflight.set(id, { controller: new AbortController() });
      router.replace(`/dashboard/agents/${id}`);
    }
    setPending(text);
    const current = published.get(id) ?? (workspaceRef.current?.conversation.id === id ? workspaceRef.current : null);
    if (current && current.conversation.status !== 'preparing' && current.conversation.status !== 'writing') {
      publish(id, { ...current, conversation: { ...current.conversation, status: 'preparing' } });
    }
    try {
      const data = await track(id, '/api/build/interview', { conversationId: id, request: text });
      if (data.workspace && clarificationReadyForBuild(data.workspace)) await startResolvedBuild(id, data.workspace);
    } catch (error) {
      const failed = error as { name?: string; workspace?: ConversationWorkspace };
      if (failed.name === 'AbortError') return;
      if (!failed.workspace && current) publish(id, current);
      if (!failed.workspace) setPending('');
      const wrapped = error instanceof Error ? error : new Error('The questions could not be prepared.');
      if (failed.workspace) (wrapped as Error & { persisted?: boolean }).persisted = true;
      setActionError(wrapped.message);
      throw wrapped;
    }
  }, [conversationId, createRecord, router, startResolvedBuild, track]);

  const sendAnswers = useCallback(async () => {
    const current = workspaceRef.current;
    const open = current ? openClarification(current) : null;
    if (!current || !open || !conversationId) return;
    setActionError('');
    await flushChoices();
    const answers = open.questions.map((question) => ({
      questionId: question.id,
      choice: open.custom[question.id]?.trim() ? `custom:${open.custom[question.id].trim()}` : open.choices[question.id] || question.recommendationId,
    }));
    publish(conversationId, { ...current, conversation: { ...current.conversation, status: 'writing' } });
    try {
      await track(conversationId, '/api/build/run', { conversationId, interviewId: open.id, answers });
    } catch (error) {
      const failed = error as { name?: string; workspace?: ConversationWorkspace };
      if (failed.name === 'AbortError') return;
      if (!failed.workspace) publish(conversationId, current);
      setActionError(error instanceof Error ? error.message : 'The codebase could not be written.');
    }
  }, [conversationId, flushChoices, track]);

  const retryBuild = useCallback(async (clarificationId: string) => {
    if (!conversationId) return;
    const id = conversationId;
    setActionError('');
    try {
      await track(id, '/api/build/run', { conversationId: id, interviewId: clarificationId, retry: true });
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') return;
      setActionError(error instanceof Error ? error.message : 'The build could not be retried.');
    }
  }, [conversationId, track]);

  /** Starts a fix build seeded from the failed build's durable revision; the server composes the failure context. */
  const fixBuild = useCallback(async (clarificationId: string, executionId: string) => {
    if (!conversationId) return;
    const id = conversationId;
    setActionError('');
    try {
      await track(id, '/api/build/run', { conversationId: id, interviewId: clarificationId, fixOf: { executionId } });
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') return;
      setActionError(error instanceof Error ? error.message : 'The fix build could not be started.');
    }
  }, [conversationId, track]);

  /** Applies a change in place to a finished build; the server seeds it from that build's final revision. */
  const modifyBuild = useCallback(async (executionId: string, text: string) => {
    if (!conversationId) return;
    const id = conversationId;
    const current = workspaceRef.current;
    setActionError('');
    setPending(text);
    if (current) publish(id, { ...current, conversation: { ...current.conversation, status: 'writing' } });
    try {
      await track(id, '/api/build/run', { conversationId: id, modifyOf: { executionId, request: text } });
    } catch (error) {
      const failed = error as { name?: string; workspace?: ConversationWorkspace };
      if (failed.name === 'AbortError') return;
      if (!failed.workspace && current) publish(id, current);
      if (!failed.workspace) setPending('');
      const wrapped = error instanceof Error ? error : new Error('The change could not be started.');
      if (failed.workspace) (wrapped as Error & { persisted?: boolean }).persisted = true;
      setActionError(wrapped.message);
      throw wrapped;
    }
  }, [conversationId, track]);

  const updateAnswers = useCallback((choices: Record<string, string>, custom: Record<string, string>) => {
    const current = workspaceRef.current;
    const open = current ? openClarification(current) : null;
    if (!current || !open) return;
    dirty.current = true;
    choiceDraft.current = { conversationId: current.conversation.id, clarificationId: open.id, choices, custom };
    setWorkspace({
      ...current,
      clarifications: current.clarifications.map((item) => item.id === open.id ? { ...item, choices, custom } : item),
    });
    window.clearTimeout(choiceTimer.current);
    choiceTimer.current = window.setTimeout(() => { void flushChoices(); }, 400);
  }, [flushChoices]);

  const deleteConversation = useCallback(async (id: string) => {
    if (deleting.has(id)) throw new Error('Could not delete conversation.');
    deleting.add(id);
    try {
      const response = await fetch(`/api/build/conversations/${id}`, { method: 'DELETE', cache: 'no-store' });
      const data = await response.json().catch(() => ({})) as { deleted?: boolean };
      if (!response.ok || data.deleted !== true) throw new Error('Could not delete conversation.');
      removed.add(id);
      inflight.get(id)?.controller.abort();
      if (activeId.current === id) generation.current += 1;
      published.delete(id);
      inflight.delete(id);
      let list = conversationsRef.current.filter((item) => item.id !== id && !removed.has(item.id));
      try {
        const listed = await fetch('/api/build/conversations', { cache: 'no-store' });
        if (listed.ok) {
          const body = await listed.json() as { conversations?: ConversationRecord[] };
          if (Array.isArray(body.conversations)) list = body.conversations.filter((item) => item.id !== id && !removed.has(item.id));
        }
      } catch {
        // The local list is enough until the next refresh.
      }
      setConversations(list);
      if (activeId.current === id) {
        setWorkspace((current) => current?.conversation.id === id ? null : current);
        const href = nextConversationPath(list, id, id);
        if (href) router.replace(href);
      }
    } finally {
      deleting.delete(id);
    }
  }, [router]);

  const stop = useCallback(async () => {
    if (!conversationId) return;
    inflight.get(conversationId)?.controller.abort();
    try {
      const response = await fetch(`/api/build/conversations/${conversationId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      });
      const data = await readJson(response);
      if (data.workspace) publish(conversationId, data.workspace);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Unable to stop this conversation.');
    }
  }, [conversationId]);

  const reload = useCallback(() => {
    if (!conversationId) {
      setBootNonce((value) => value + 1);
      return;
    }
    void hydrate(conversationId, ++generation.current);
  }, [conversationId, hydrate]);

  return {
    conversations,
    workspace,
    load,
    hydrationError,
    actionError,
    setActionError,
    busy: busy || Boolean(conversationId && inflight.has(conversationId)),
    pending,
    createNew,
    sendRequest,
    sendAnswers,
    updateAnswers,
    retryBuild,
    fixBuild,
    modifyBuild,
    stop,
    deleteConversation,
    reload,
  };
}
