'use client';

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleDot, FileText, X } from 'lucide-react';
import { aw, awFocus, awSerif } from './tokens';
import type { BuildContextModel } from './build-context';

function NoteIcon({ state }: { state: 'done' | 'current' }) {
  if (state === 'done') return <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: aw.accent }} aria-hidden />;
  return <CircleDot className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: aw.soft }} aria-hidden />;
}

export function BuildContextCard({
  model,
  onOpen,
}: {
  model: BuildContextModel;
  onOpen: () => void;
}) {
  const visible = model.notes.slice(0, 4);
  return (
    <aside className="rounded-2xl border p-5" style={{ background: aw.mint, borderColor: aw.mintBorder, boxShadow: aw.shadowSoft }} aria-label="Build context">
      <div className="mb-4 flex items-center justify-between gap-3">
        <span className="text-[12px] font-bold" style={{ color: aw.accent }}>Build context</span>
        <FileText className="h-4 w-4" style={{ color: aw.soft }} aria-hidden />
      </div>
      <p className="text-[10px] font-bold uppercase tracking-[0.14em]" style={{ color: aw.eyebrow }}>{model.stage}</p>
      {visible.length ? (
        <ul className="mt-4 flex flex-col gap-3">
          {visible.map((note) => (
            <li key={note.id} className="flex items-start gap-2.5 text-[12.5px] leading-snug" style={{ color: note.state === 'done' ? aw.accent : aw.soft }}>
              <NoteIcon state={note.state} />
              <span className="min-w-0">
                <span className="block font-medium break-words">{note.label}</span>
                {note.detail ? <span className="mt-0.5 block break-words text-[11px]" style={{ color: aw.muted }}>{note.detail}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-[12.5px] leading-snug" style={{ color: aw.soft }}>{model.summary || 'This build has no structured notes yet.'}</p>
      )}
      {model.sections.length ? (
        <button
          type="button"
          onClick={onOpen}
          className={`mt-5 text-[11px] font-bold ${awFocus}`}
          style={{ color: aw.accent }}
        >
          Open build context
        </button>
      ) : null}
    </aside>
  );
}

export function BuildContextDialog({
  model,
  onClose,
}: {
  model: BuildContextModel;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const root = dialogRef.current;
    if (!root) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => Array.from(root.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter((node) => !node.hasAttribute('disabled'));
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (!items.length) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      previous?.focus();
    };
  }, []);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6" style={{ background: 'rgba(24,38,31,0.4)' }}>
      <div className="absolute inset-0" onClick={onClose} aria-hidden />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="build-context-title"
        className="relative flex max-h-[85vh] w-full max-w-[700px] flex-col overflow-hidden rounded-2xl border"
        style={{ background: aw.surface, borderColor: aw.mintBorder, boxShadow: aw.shadow }}
      >
        <div className="flex items-center justify-between border-b px-6 py-4" style={{ borderColor: aw.border, background: aw.sidebar }}>
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4" style={{ color: aw.soft }} aria-hidden />
            <h2 id="build-context-title" className="text-[14px] font-bold" style={{ color: aw.accent }}>Build context</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className={`rounded-md p-1 ${awFocus}`}
            style={{ color: aw.muted }}
            aria-label="Close build context"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="space-y-8 overflow-y-auto p-6 sm:p-8">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-[0.16em]" style={{ color: aw.eyebrow }}>{model.stage}</p>
            <h3 className="mt-2 text-[22px] font-medium leading-tight" style={{ fontFamily: awSerif, color: aw.ink }}>{model.title}</h3>
            {model.summary ? <p className="mt-2 text-[14px] leading-relaxed" style={{ color: aw.soft }}>{model.summary}</p> : null}
          </div>
          {model.sections.map((section) => (
            <section key={section.id}>
              <h4 className="mb-4 text-[11px] font-bold uppercase tracking-[0.16em]" style={{ color: aw.eyebrow }}>{section.heading}</h4>
              <ul className="space-y-3">
                {section.items.map((item) => (
                  <li key={item.id} className="rounded-xl border p-4" style={{ borderColor: aw.border, background: aw.bg }}>
                    <p className="text-[14px] font-medium" style={{ color: aw.ink }}>{item.title}</p>
                    <p className="mt-1 whitespace-pre-wrap text-[13.5px] leading-snug break-words" style={{ color: aw.soft }}>{item.body}</p>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
