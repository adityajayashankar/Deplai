'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Search, type LucideIcon } from 'lucide-react';
import { aw, awFocus, awSans } from './tokens';

export type PaletteCommand = {
  id: string;
  label: string;
  group: string;
  hint?: string;
  Icon: LucideIcon;
  run: () => void;
};

export function CommandPalette({ commands, onClose }: { commands: PaletteCommand[]; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? commands.filter((item) => `${item.label} ${item.group} ${item.hint ?? ''}`.toLowerCase().includes(needle)) : commands;
  }, [commands, query]);
  const active = Math.min(index, Math.max(0, visible.length - 1));

  useEffect(() => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    return () => returnFocus.current?.focus();
  }, []);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (command: PaletteCommand | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setIndex((active + 1) % Math.max(1, visible.length));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((active - 1 + visible.length) % Math.max(1, visible.length));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      run(visible[active]);
    } else if (event.key === 'Tab') {
      event.preventDefault();
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-start justify-center px-3 pt-[12vh]" style={{ fontFamily: awSans }} onKeyDown={onKeyDown}>
      <div className="absolute inset-0" style={{ background: 'rgba(24,38,31,0.35)' }} onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal="true" aria-label="Command launcher" className="relative w-full max-w-[560px] overflow-hidden rounded-2xl border" style={{ borderColor: aw.borderStrong, background: aw.raised, boxShadow: aw.shadow }}>
        <div className="flex items-center gap-2 border-b px-3.5" style={{ borderColor: aw.hairline }}>
          <Search className="h-4 w-4 shrink-0" style={{ color: aw.muted }} aria-hidden />
          <input
            ref={input}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
            placeholder="Search conversations and actions"
            className="h-12 min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-[#A3A8A5]"
            style={{ color: aw.text }}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={visible[active] ? `command-${visible[active].id}` : undefined}
            aria-autocomplete="list"
          />
          <kbd className="rounded border px-1.5 text-[10.5px]" style={{ borderColor: aw.border, color: aw.muted }}>Esc</kbd>
        </div>
        <ul ref={list} id="command-palette-list" role="listbox" aria-label="Commands" className="max-h-[min(420px,60vh)] overflow-y-auto py-1.5">
          {visible.map((command, position) => {
            const header = position === 0 || visible[position - 1].group !== command.group ? command.group : null;
            const selected = position === active;
            return (
              <li key={command.id} role="presentation">
                {header ? <p className="px-3.5 pb-1 pt-2 text-[10px] font-bold uppercase tracking-[0.14em]" style={{ color: aw.faint }}>{header}</p> : null}
                <div
                  id={`command-${command.id}`}
                  role="option"
                  aria-selected={selected}
                  data-index={position}
                  onMouseMove={() => setIndex(position)}
                  onClick={() => run(command)}
                  className={`mx-1.5 flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 ${awFocus}`}
                  style={{ background: selected ? aw.active : 'transparent' }}
                >
                  <command.Icon className="h-4 w-4 shrink-0" style={{ color: aw.soft }} aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: aw.ink }}>{command.label}</span>
                  {command.hint ? <span className="shrink-0 text-[11px]" style={{ color: aw.muted }}>{command.hint}</span> : null}
                </div>
              </li>
            );
          })}
          {!visible.length ? <li className="px-4 py-6 text-center text-[12.5px]" style={{ color: aw.muted }}>No conversations or actions match “{query}”.</li> : null}
        </ul>
      </div>
    </div>,
    document.body,
  );
}
