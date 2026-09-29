'use client';

import { useEffect, useState } from 'react';
import type { ExecutionRevisionView, RevisionFileContent } from '@/lib/deplai-build/revision-view';

export type RevisionLoad = 'idle' | 'loading' | 'ready' | 'error';

type ViewState = { key: string; view: ExecutionRevisionView | null; load: RevisionLoad; error: string };
type FileState = { key: string; file: RevisionFileContent | null; load: RevisionLoad; error: string };

/** Revision content is immutable per digest, so a file fetched once is reused across panels and builds. */
const fileCache = new Map<string, RevisionFileContent | null>();
const FILE_CACHE_LIMIT = 200;

function base(conversationId: string, executionId: string) {
  return `/api/build/conversations/${encodeURIComponent(conversationId)}/executions/${encodeURIComponent(executionId)}`;
}

/**
 * The selected build's durable source. Refetches when the build's head revision changes
 * (each capture during a running build), so the view never mixes two builds or two heads.
 */
export function useExecutionRevision(conversationId: string | undefined, executionId: string | undefined, headRevisionId: string | null, revisionId: string | null) {
  const key = conversationId && executionId ? `${conversationId}:${executionId}:${headRevisionId ?? 'none'}:${revisionId ?? 'head'}` : '';
  const [state, setState] = useState<ViewState>({ key: '', view: null, load: 'idle', error: '' });

  useEffect(() => {
    if (!key || !conversationId || !executionId) return;
    const controller = new AbortController();
    const query = revisionId ? `?revision=${encodeURIComponent(revisionId)}` : '';
    void (async () => {
      try {
        const response = await fetch(`${base(conversationId, executionId)}/revision${query}`, { cache: 'no-store', signal: controller.signal });
        const data = await response.json().catch(() => ({})) as { revision?: ExecutionRevisionView; error?: string };
        if (!response.ok || !data.revision || data.revision.executionId !== executionId) throw new Error(data.error || 'This build\'s source could not be loaded.');
        setState({ key, view: data.revision, load: 'ready', error: '' });
      } catch (error) {
        if ((error as { name?: string }).name === 'AbortError') return;
        setState({ key, view: null, load: 'error', error: error instanceof Error ? error.message : 'This build\'s source could not be loaded.' });
      }
    })();
    return () => controller.abort();
  }, [conversationId, executionId, key, revisionId]);

  return state.key === key ? state : { key, view: null, load: key ? 'loading' as const : 'idle' as const, error: '' };
}

/** `baseline` loads the same path from the revision the selected one is compared against. */
export function useRevisionFile(conversationId: string | undefined, executionId: string | undefined, revisionId: string | null, path: string | null, baseline = false) {
  const key = conversationId && executionId && revisionId && path ? `${executionId}:${revisionId}:${path}${baseline ? ':base' : ''}` : '';
  const cached = key ? fileCache.get(key) : undefined;
  const [state, setState] = useState<FileState>({ key: '', file: null, load: 'idle', error: '' });

  useEffect(() => {
    if (!key || cached !== undefined || !conversationId || !executionId || !revisionId || !path) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${base(conversationId, executionId)}/files?revision=${encodeURIComponent(revisionId)}&path=${encodeURIComponent(path)}${baseline ? '&base=1' : ''}`, { cache: 'no-store', signal: controller.signal });
        const data = await response.json().catch(() => ({})) as { file?: RevisionFileContent; error?: string };
        if (response.status === 404 && !data.file) {
          remember(key, null);
          setState({ key, file: null, load: 'ready', error: '' });
          return;
        }
        if (!response.ok || !data.file) throw new Error(data.error || 'This file could not be loaded.');
        remember(key, data.file);
        setState({ key, file: data.file, load: 'ready', error: '' });
      } catch (error) {
        if ((error as { name?: string }).name === 'AbortError') return;
        setState({ key, file: null, load: 'error', error: error instanceof Error ? error.message : 'This file could not be loaded.' });
      }
    })();
    return () => controller.abort();
  }, [baseline, cached, conversationId, executionId, key, path, revisionId]);

  if (!key) return { file: null, load: 'idle' as const, error: '' };
  if (cached !== undefined) return { file: cached, load: 'ready' as const, error: '' };
  return state.key === key ? state : { file: null, load: 'loading' as const, error: '' };
}

function remember(key: string, file: RevisionFileContent | null) {
  if (fileCache.size >= FILE_CACHE_LIMIT) fileCache.delete(fileCache.keys().next().value as string);
  fileCache.set(key, file);
}
