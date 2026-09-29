'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ArrowUp, Bug, Check, ChevronDown, FileCode2, Hammer, ListChecks, PencilLine, Square, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { REQUEST_LIMIT, type AgentMode, type ContextChip } from './workspace-model';
import { aw, awFocus } from './tokens';

export type ModeAvailability = Record<AgentMode, string | null>;

const MODES: Array<{ id: AgentMode; label: string; hint: string; Icon: LucideIcon }> = [
  { id: 'build', label: 'Build', hint: 'Describe a product. DeplAI asks what it needs, then builds and checks it.', Icon: Hammer },
  { id: 'modify', label: 'Modify', hint: 'Rebuilds from your latest request with this change applied.', Icon: PencilLine },
  { id: 'debug', label: 'Debug', hint: 'Rebuilds with the failure evidence you attach, asking DeplAI to fix it.', Icon: Bug },
];

const CHIP_ICON: Record<ContextChip['kind'], LucideIcon> = { failure: TriangleAlert, task: ListChecks, file: FileCode2, revision: Check };

export function AgentComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  working,
  inputDisabled,
  canSend,
  sendLabel,
  mode,
  onModeChange,
  availability,
  chips,
  onRemoveChip,
  placeholder,
  textareaRef,
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  working: boolean;
  inputDisabled: boolean;
  canSend: boolean;
  sendLabel: string;
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  availability: ModeAvailability;
  chips: ContextChip[];
  onRemoveChip: (id: string) => void;
  placeholder: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const current = MODES.find((item) => item.id === mode) ?? MODES[0];

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(64, Math.min(el.scrollHeight, 180))}px`;
  }, [textareaRef, value]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !buttonRef.current?.contains(event.target)) setMenuOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setMenuOpen(false);
      buttonRef.current?.focus();
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey, true);
    menuRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (canSend) onSubmit();
  };

  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not([disabled])') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  return (
    <div className="mx-auto w-full max-w-[760px]">
      <div className="relative rounded-2xl border focus-within:border-[#CFCAC0]" style={{ borderColor: aw.border, background: aw.raised, boxShadow: aw.shadowSoft }}>
        {chips.length ? (
          <ul className="flex flex-wrap gap-1.5 px-3 pt-3" aria-label="Context for this message">
            {chips.map((chip) => {
              const Icon = CHIP_ICON[chip.kind];
              return (
                <li key={chip.id} className="inline-flex max-w-full items-center gap-1.5 rounded-lg border py-1 pl-2 pr-1 text-[11.5px]" style={{ borderColor: aw.border, background: aw.surface, color: aw.soft }} title={chip.text}>
                  <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: chip.kind === 'failure' ? aw.danger : aw.muted }} aria-hidden />
                  <span className="min-w-0 truncate">{chip.label}</span>
                  <button type="button" onClick={() => onRemoveChip(chip.id)} className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-black/[0.05] ${awFocus}`} aria-label={`Remove ${chip.label} from context`}>
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          rows={1}
          maxLength={REQUEST_LIMIT}
          disabled={inputDisabled}
          placeholder={placeholder}
          className="block max-h-[180px] min-h-16 w-full resize-none overflow-y-auto bg-transparent px-4 pb-2 pt-3.5 text-[14px] leading-relaxed outline-none placeholder:text-[#A3A8A5] disabled:opacity-50"
          style={{ color: aw.text }}
          aria-label="Message DeplAI"
          aria-describedby="agent-composer-hint"
        />
        <div className="flex items-center gap-2 px-2.5 pb-2.5">
          <div className="relative">
            <button
              ref={buttonRef}
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2 text-[12px] font-medium ${awFocus}`}
              style={{ borderColor: aw.border, color: aw.ink, background: aw.surface }}
              aria-haspopup="listbox"
              aria-expanded={menuOpen}
              aria-label={`Mode: ${current.label}`}
            >
              <current.Icon className="h-3.5 w-3.5" style={{ color: aw.soft }} aria-hidden />
              {current.label}
              <ChevronDown className="h-3.5 w-3.5" style={{ color: aw.muted }} aria-hidden />
            </button>
            {menuOpen ? (
              <div ref={menuRef} role="listbox" aria-label="Agent mode" onKeyDown={onMenuKey} className="absolute bottom-full left-0 z-30 mb-2 w-[min(300px,calc(100vw-2.5rem))] overflow-hidden rounded-xl border py-1" style={{ borderColor: aw.borderStrong, background: aw.raised, boxShadow: aw.shadow }}>
                {MODES.map((item) => {
                  const reason = availability[item.id];
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={item.id === mode}
                      disabled={Boolean(reason)}
                      onClick={() => { onModeChange(item.id); setMenuOpen(false); textareaRef.current?.focus(); }}
                      className={`flex w-full items-start gap-2.5 px-3 py-2 text-left hover:bg-black/[0.03] disabled:cursor-not-allowed disabled:hover:bg-transparent ${awFocus}`}
                    >
                      <item.Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: reason ? aw.faint : aw.soft }} aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 text-[13px] font-medium" style={{ color: reason ? aw.faint : aw.ink }}>
                          {item.label}
                          {item.id === mode ? <Check className="h-3.5 w-3.5" style={{ color: aw.ok }} aria-hidden /> : null}
                        </span>
                        <span className="block text-[11.5px] leading-snug" style={{ color: aw.muted }}>{reason ?? item.hint}</span>
                      </span>
                    </button>
                  );
                })}
                <p className="mt-1 border-t px-3 pb-1.5 pt-2 text-[10.5px] leading-snug" style={{ borderColor: aw.hairline, color: aw.faint }}>
                  Security scans and deployment run as separate DeplAI workflows. Test-only, review-only, and question-only turns are not available in this workspace yet.
                </p>
              </div>
            ) : null}
          </div>
          <p id="agent-composer-hint" className="hidden min-w-0 flex-1 truncate text-[11px] sm:block" style={{ color: aw.faint }}>
            {value.length > REQUEST_LIMIT - 300 ? `${value.length}/${REQUEST_LIMIT} characters` : current.hint}
          </p>
          <div className="ml-auto flex items-center gap-2">
            {working && onStop ? (
              <button type="button" onClick={onStop} className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium ${awFocus}`} style={{ borderColor: aw.borderStrong, background: aw.bg, color: aw.text }} aria-label="Stop the build">
                <Square className="h-3 w-3 fill-current" aria-hidden /> Stop
              </button>
            ) : (
              <button type="button" disabled={!canSend} onClick={onSubmit} className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-semibold text-white transition-colors hover:bg-[#1F3128] disabled:cursor-not-allowed disabled:opacity-40 ${awFocus}`} style={{ background: aw.accent }} aria-label={sendLabel}>
                <span className="hidden sm:inline">{sendLabel}</span>
                <ArrowUp className="h-4 w-4" strokeWidth={2.25} aria-hidden />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
