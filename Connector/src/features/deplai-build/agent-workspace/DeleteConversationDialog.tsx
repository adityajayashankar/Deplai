'use client';

import { useEffect, useRef } from 'react';
import { aw, awFocus, awSerif } from './tokens';

export function DeleteConversationDialog({
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = panelRef.current;
    const focusable = () => Array.from(panel?.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])') || [])
      .filter((node) => !node.hasAttribute('disabled'));
    const timer = window.setTimeout(() => focusable()[0]?.focus(), 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (busy) return;
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== 'Tab') return;
      const nodes = focusable();
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKey);
    };
  }, [busy, onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center p-4 sm:items-center" style={{ background: 'rgba(24,38,31,0.4)' }}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-conversation-title"
        aria-describedby="delete-conversation-description"
        className="w-full max-w-md rounded-2xl border p-5"
        style={{ background: aw.surface, borderColor: aw.border, boxShadow: aw.shadow }}
      >
        <h2 id="delete-conversation-title" className="text-[18px] font-medium" style={{ fontFamily: awSerif, color: aw.ink }}>Delete this conversation?</h2>
        <p id="delete-conversation-description" className="mt-3 text-[14px] leading-6" style={{ color: aw.soft }}>
          This will permanently remove the conversation, its messages, build history, specifications, execution records, and saved previews.
        </p>
        <p className="mt-3 text-[14px]" style={{ color: aw.soft }}>This cannot be undone.</p>
        {error ? <p className="mt-3 text-[13px]" role="alert" style={{ color: aw.danger }}>{error}</p> : null}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className={`rounded-lg px-3 py-2 text-[13px] ${awFocus}`} style={{ color: aw.text }} onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className={`rounded-lg px-3 py-2 text-[13px] font-medium text-white disabled:opacity-60 ${awFocus}`} style={{ background: aw.danger }} onClick={onConfirm} disabled={busy} aria-busy={busy}>{busy ? 'Deleting…' : 'Delete'}</button>
        </div>
      </div>
    </div>
  );
}
