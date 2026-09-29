'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ExecutionRecord } from '@/lib/deplai-build/conversation-types';
import type { AgentRuntimeView } from '@/lib/deplai-build/runtime-view';

export type RuntimeLoad = 'idle' | 'loading' | 'ready' | 'error';

type RuntimeState = { key: string; runtime: AgentRuntimeView | null; load: RuntimeLoad; error: string; checkedAt: string | null };

const RUNNING_INTERVAL = 3000;
const WATCH_INTERVAL = 10000;

export function useExecutionRuntime(conversationId: string | undefined, execution: ExecutionRecord | null, watching: boolean) {
  const executionId = execution?.id ?? '';
  const key = conversationId && executionId ? `${conversationId}:${executionId}` : '';
  const running = execution?.status === 'running';
  const enabled = Boolean(key) && watching;
  const interval = running ? RUNNING_INTERVAL : WATCH_INTERVAL;
  const [state, setState] = useState<RuntimeState>({ key: '', runtime: null, load: 'idle', error: '', checkedAt: null });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled || !conversationId || !executionId) return;
    let cancelled = false;
    let timer = 0;
    let controller: AbortController | null = null;
    const load = async () => {
      if (document.visibilityState === 'hidden') {
        timer = window.setTimeout(load, interval || WATCH_INTERVAL);
        return;
      }
      controller?.abort();
      controller = new AbortController();
      try {
        const response = await fetch(
          `/api/build/conversations/${encodeURIComponent(conversationId)}/preview-runtime?execution=${encodeURIComponent(executionId)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        const data = await response.json().catch(() => ({})) as { runtime?: AgentRuntimeView | null; error?: string };
        if (cancelled) return;
        if (!response.ok) throw new Error(data.error || 'Runtime status is unavailable.');
        const runtime = data.runtime && data.runtime.executionId === executionId ? data.runtime : null;
        setState({ key, runtime, load: 'ready', error: '', checkedAt: new Date().toISOString() });
      } catch (error) {
        if (cancelled || (error as { name?: string }).name === 'AbortError') return;
        setState((previous) => ({
          key,
          runtime: previous.key === key ? previous.runtime : null,
          load: 'error',
          error: error instanceof Error ? error.message : 'Runtime status is unavailable.',
          checkedAt: previous.key === key ? previous.checkedAt : null,
        }));
      } finally {
        if (!cancelled && interval) timer = window.setTimeout(load, interval);
      }
    };
    void load();
    return () => {
      cancelled = true;
      controller?.abort();
      window.clearTimeout(timer);
    };
  }, [conversationId, enabled, executionId, interval, key, nonce]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);
  const current: RuntimeState = state.key === key ? state : { key, runtime: null, load: enabled ? 'loading' : 'idle', error: '', checkedAt: null };
  return { ...current, refresh };
}
