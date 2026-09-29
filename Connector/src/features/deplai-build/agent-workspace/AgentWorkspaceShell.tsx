'use client';

import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { LayoutGrid, Menu, MoreHorizontal, Pencil, Search } from 'lucide-react';
import { DeplaiLogo } from '@/components/deplai-logo';
import { AgentAccountMenu } from './AgentAccountMenu';
import './agent-fonts.css';
import { DeleteConversationDialog } from './DeleteConversationDialog';
import { StatusDot, StatusIcon } from './status';
import type { StatusView } from './workspace-model';
import { aw, awFocus, awSans } from './tokens';

export type SidebarConversation = {
  id: string;
  title: string;
  status: StatusView;
  when: string;
  group: 'Today' | 'Yesterday' | 'Earlier';
  active: boolean;
};

export type SidebarBuild = { id: string; number: number; status: StatusView; when: string; selected: boolean };

const MIN_PANEL = 360;
const MIN_CHAT = 440;

function clampPanel(width: number, containerWidth: number) {
  const maxPanel = Math.max(MIN_PANEL, containerWidth - MIN_CHAT);
  return Math.min(maxPanel, Math.max(MIN_PANEL, Math.round(width)));
}

export function AgentWorkspaceShell({
  planName,
  conversations,
  loadingConversations,
  builds,
  onSelectBuild,
  onNewChat,
  onOpenConversation,
  onDeleteConversation,
  userName,
  userEmail,
  header,
  inspector,
  inspectorOpen,
  onCloseInspector,
  children,
  composer,
}: {
  planName: string | null;
  conversations: SidebarConversation[];
  loadingConversations: boolean;
  builds: SidebarBuild[];
  onSelectBuild: (executionId: string) => void;
  onNewChat: () => void;
  onOpenConversation: (id: string) => void;
  onDeleteConversation: (id: string) => Promise<void>;
  userName: string;
  userEmail: string;
  header: ReactNode;
  inspector: ReactNode;
  inspectorOpen: boolean;
  onCloseInspector: () => void;
  children: ReactNode;
  composer: ReactNode;
}) {
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [wide, setWide] = useState(true);
  const [panelPx, setPanelPx] = useState<number | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<SidebarConversation | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const overlay = inspectorOpen && !wide;

  const closeDelete = useCallback(() => {
    if (deleteBusy) return;
    const id = pendingDelete?.id;
    setPendingDelete(null);
    setDeleteError('');
    if (!id) return;
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(`[data-conversation-actions="${CSS.escape(id)}"]`)?.focus();
    });
  }, [deleteBusy, pendingDelete]);

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await onDeleteConversation(pendingDelete.id);
      setPendingDelete(null);
      setActionsFor(null);
    } catch {
      setDeleteError('Could not delete conversation. Try again.');
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteBusy, onDeleteConversation, pendingDelete]);

  const initials = (userName || 'You').split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() || '').join('') || 'YO';
  const needle = query.trim().toLowerCase();
  const filtered = useMemo(() => (needle ? conversations.filter((item) => item.title.toLowerCase().includes(needle)) : conversations), [conversations, needle]);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1280px)');
    const apply = () => setWide(media.matches);
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, []);

  useEffect(() => {
    if (!overlay) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      (panel?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? panel?.querySelector<HTMLElement>('button'))?.focus();
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onCloseInspector();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      returnFocus.current?.focus();
    };
  }, [onCloseInspector, overlay]);

  useEffect(() => {
    if (!railOpen) return;
    const frame = window.requestAnimationFrame(() => drawerRef.current?.querySelector<HTMLElement>('input')?.focus());
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || actionsFor) return;
      setRailOpen(false);
      menuButtonRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKey);
    };
  }, [actionsFor, railOpen]);

  useEffect(() => {
    const container = splitRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      setPanelPx((current) => (current == null ? current : clampPanel(current, container.clientWidth)));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const resizePanel = (next: number) => {
    const container = splitRef.current;
    if (container) setPanelPx(clampPanel(next, container.clientWidth));
  };
  const onSeparatorPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !panelRef.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startWidth: panelRef.current.getBoundingClientRect().width };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };
  const onSeparatorPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag) resizePanel(drag.startWidth + (drag.startX - event.clientX));
  };
  const endSeparatorDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };

  const renderRail = () => {
    let group = '';
    return (
      <>
        <div className="flex items-center gap-3 px-5 pb-1 pt-5">
          <Link href="/dashboard" prefetch className={`inline-flex items-center rounded-lg transition-opacity hover:opacity-80 ${awFocus}`} aria-label="Go to home">
            <DeplaiLogo size={26} showWordmark wordmarkClassName="font-serif text-[17px] font-medium tracking-tight text-[#26372F]" />
          </Link>
        </div>
        <div className="px-4 pb-3 pt-4">
          <button type="button" onClick={() => { onNewChat(); setRailOpen(false); }} className={`flex w-full items-center justify-center gap-2 rounded-lg bg-[#2A4235] px-4 py-2 text-[13px] font-medium text-white transition-colors hover:bg-[#1F3128] motion-reduce:transition-none ${awFocus}`} style={{ boxShadow: aw.shadowSoft }}>
            <Pencil className="h-4 w-4" aria-hidden /> New conversation
          </button>
        </div>
        <div className="px-4 pb-3">
          <label className="relative block">
            <span className="sr-only">Find a conversation</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: aw.muted }} aria-hidden />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a conversation" className={`w-full rounded-lg border py-1.5 pl-9 pr-3 text-[12px] outline-none placeholder:text-[#8B948E] ${awFocus}`} style={{ background: aw.surface, borderColor: aw.border, color: aw.text }} />
          </label>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto px-2.5" aria-label="Conversations">
          {loadingConversations && !conversations.length ? (
            <div className="space-y-2 px-2 pt-1" aria-hidden>
              {[0, 1, 2].map((item) => <div key={item} className="h-9 animate-pulse rounded-lg motion-reduce:animate-none" style={{ background: aw.hover }} />)}
            </div>
          ) : filtered.length ? (
            <ul className="flex flex-col gap-0.5 pb-2">
              {filtered.map((item) => {
                const header = item.group !== group ? item.group : null;
                group = item.group;
                return (
                  <Fragment key={item.id}>
                    {header ? <li className="px-2.5 pb-1 pt-3 text-[10px] font-bold uppercase tracking-[0.15em] first:pt-1" style={{ color: aw.faint }} aria-hidden>{header}</li> : null}
                    <li className="deplai-conv-row">
                      <div className={`flex items-center rounded-lg border ${item.active ? '' : 'hover:bg-[#E4E2D8]'}`} style={{ background: item.active ? aw.surface : 'transparent', borderColor: item.active ? aw.hairline : 'transparent', boxShadow: item.active ? aw.shadowSoft : undefined }}>
                        <button type="button" onClick={() => { onOpenConversation(item.id); setRailOpen(false); }} className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left ${awFocus}`} aria-current={item.active ? 'page' : undefined}>
                          <StatusDot kind={item.status.kind} label={item.status.label} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[12.5px] font-medium leading-tight" style={{ color: item.active ? aw.text : aw.soft }}>
                              <Highlight text={item.title} needle={needle} />
                            </span>
                            <span className="block truncate pt-0.5 text-[10.5px]" style={{ color: aw.muted }}>{item.status.label} · {item.when}</span>
                          </span>
                        </button>
                        <ConversationActions
                          id={item.id}
                          title={item.title}
                          open={actionsFor === item.id}
                          disabled={deleteBusy && pendingDelete?.id === item.id}
                          onToggle={(next) => setActionsFor(next ? item.id : null)}
                          onDelete={() => { setActionsFor(null); setDeleteError(''); setPendingDelete(item); }}
                        />
                      </div>
                    </li>
                  </Fragment>
                );
              })}
            </ul>
          ) : (
            <p className="px-3 py-3 text-[12px] leading-relaxed" style={{ color: aw.muted }}>
              {needle ? `No conversations match “${query.trim()}”.` : 'No conversations yet. Start one to describe a product.'}
            </p>
          )}
        </nav>
        {builds.length ? (
          <section className="max-h-[32%] shrink-0 overflow-y-auto border-t px-2.5 pb-1 pt-2.5" style={{ borderColor: aw.border }} aria-label="Builds in this conversation">
            <p className="px-2.5 pb-1 text-[10px] font-bold uppercase tracking-[0.15em]" style={{ color: aw.faint }}>Build history</p>
            <ul className="flex flex-col gap-0.5">
              {[...builds].reverse().map((build) => (
                <li key={build.id}>
                  <button type="button" onClick={() => { onSelectBuild(build.id); setRailOpen(false); }} aria-current={build.selected ? 'true' : undefined} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[#E4E2D8] ${awFocus}`} style={{ background: build.selected ? aw.surface : 'transparent' }}>
                    <StatusIcon kind={build.status.kind} className="h-3 w-3" />
                    <span className="text-[12px] font-medium" style={{ color: aw.text }}>Build {build.number}</span>
                    <span className="text-[11px]" style={{ color: aw.muted }}>{build.status.label}</span>
                    <span className="ml-auto text-[10.5px]" style={{ color: aw.muted }}>{build.when}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <div className="shrink-0 border-t px-3 pb-3 pt-2" style={{ borderColor: aw.border }}>
          <Link href="/dashboard" className={`mb-1 flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors hover:bg-black/[0.03] ${awFocus}`} style={{ color: aw.soft }}>
            <LayoutGrid className="h-4 w-4" aria-hidden /> Workspace
          </Link>
          <AgentAccountMenu userName={userName || 'You'} userEmail={userEmail} planName={planName} initials={initials} />
        </div>
      </>
    );
  };

  return (
    <div className="deplai-agent-workspace flex h-full min-h-0 overflow-hidden text-[15px] antialiased selection:bg-[#E4EBE5] selection:text-[#18261F]" style={{ background: aw.bg, color: aw.text, fontFamily: awSans }}>
      <style>{`
        .deplai-conv-action { opacity: 1; }
        @media (hover: hover) and (pointer: fine) {
          .deplai-conv-action { opacity: 0; }
          .deplai-conv-row:hover .deplai-conv-action,
          .deplai-conv-row:focus-within .deplai-conv-action,
          .deplai-conv-action[data-open="true"] { opacity: 1; }
        }
      `}</style>
      <aside className="hidden w-[264px] shrink-0 flex-col overflow-hidden border-r lg:flex" style={{ borderColor: aw.border, background: aw.sidebar }} aria-label="Agent navigation">
        {renderRail()}
      </aside>

      {railOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0" style={{ background: 'rgba(24,38,31,0.4)' }} onClick={() => setRailOpen(false)} aria-hidden />
          <aside ref={drawerRef} className="relative flex h-full w-[min(88vw,300px)] flex-col" style={{ background: aw.sidebar, boxShadow: aw.shadow }} aria-label="Agent navigation" role="dialog" aria-modal="true">
            {renderRail()}
          </aside>
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-[60px] shrink-0 items-center gap-2 border-b px-3 py-2 sm:px-5" style={{ borderColor: aw.hairline, background: 'rgba(243,241,232,0.92)' }} inert={overlay ? true : undefined}>
          <button ref={menuButtonRef} type="button" className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg lg:hidden ${awFocus}`} style={{ color: aw.soft }} aria-label="Open conversations" aria-expanded={railOpen} onClick={() => setRailOpen(true)}>
            <Menu className="h-5 w-5" />
          </button>
          {header}
        </header>

        <div ref={splitRef} className="relative flex min-h-0 flex-1" style={panelPx != null ? { ['--agent-panel-width' as string]: `${panelPx}px` } : undefined}>
          <section className="relative flex min-w-0 flex-1 flex-col" inert={overlay ? true : undefined} aria-label="Conversation">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
            <div className="relative shrink-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1 sm:px-6" style={{ background: aw.bg }}>
              {composer}
              <p className="mt-2 hidden text-center text-[10px] leading-4 sm:block" style={{ color: aw.faint }}>
                DeplAI can make mistakes. Check the preview, files, and checks before you rely on them.
              </p>
            </div>
          </section>

          {inspectorOpen && wide ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize inspector"
              aria-valuemin={MIN_PANEL}
              aria-valuenow={panelPx ?? undefined}
              tabIndex={0}
              onPointerDown={onSeparatorPointerDown}
              onPointerMove={onSeparatorPointerMove}
              onPointerUp={endSeparatorDrag}
              onPointerCancel={endSeparatorDrag}
              onKeyDown={(event) => {
                const current = panelPx ?? panelRef.current?.getBoundingClientRect().width;
                if (current == null) return;
                if (event.key === 'ArrowLeft') { event.preventDefault(); resizePanel(current + 24); }
                if (event.key === 'ArrowRight') { event.preventDefault(); resizePanel(current - 24); }
              }}
              className={`relative z-10 w-2 shrink-0 cursor-col-resize touch-none ${awFocus}`}
            >
              <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2" style={{ background: aw.border }} aria-hidden />
              <span className="absolute left-1/2 top-1/2 h-8 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ background: aw.borderStrong }} aria-hidden />
            </div>
          ) : null}

          {overlay ? <div className="fixed inset-0 z-40" style={{ background: 'rgba(24,38,31,0.3)' }} onClick={onCloseInspector} aria-hidden /> : null}

          {inspectorOpen ? (
            <aside
              ref={panelRef}
              className={wide
                ? `flex min-h-0 shrink-0 flex-col ${panelPx == null ? 'w-[min(46%,720px)]' : 'w-[var(--agent-panel-width)]'}`
                : 'fixed inset-y-0 right-0 z-50 flex w-full min-h-0 flex-col border-l md:w-[min(640px,88vw)]'}
              style={{ borderColor: aw.border, background: aw.bg, boxShadow: wide ? undefined : aw.shadow }}
              aria-label="Workspace inspector"
              role={wide ? undefined : 'dialog'}
              aria-modal={wide ? undefined : true}
            >
              {inspector}
            </aside>
          ) : null}
        </div>
      </div>
      {pendingDelete ? <DeleteConversationDialog busy={deleteBusy} error={deleteError} onCancel={closeDelete} onConfirm={() => { void confirmDelete(); }} /> : null}
    </div>
  );
}

function Highlight({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const index = text.toLowerCase().indexOf(needle);
  if (index < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded-sm px-px" style={{ background: '#E8DCC4', color: aw.ink }}>{text.slice(index, index + needle.length)}</mark>
      {text.slice(index + needle.length)}
    </>
  );
}

function ConversationActions({ id, title, open, disabled, onToggle, onDelete }: { id: string; title: string; open: boolean; disabled: boolean; onToggle: (open: boolean) => void; onDelete: () => void }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [box, setBox] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0) {
        setBox(null);
        return;
      }
      setBox({ top: rect.bottom + 4, left: Math.max(8, rect.right - 220) });
    };
    place();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onToggle(false);
      buttonRef.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (buttonRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-conversation-menu]')) return;
      onToggle(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('resize', place);
    };
  }, [onToggle, open]);

  return (
    <div className="deplai-conv-action relative shrink-0" data-open={open ? 'true' : 'false'}>
      <button
        ref={buttonRef}
        type="button"
        data-conversation-actions={id}
        className={`mr-1 inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/[0.04] ${awFocus}`}
        style={{ color: aw.soft }}
        aria-label={`Conversation actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => { event.stopPropagation(); onToggle(!open); }}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && box ? (
        <div role="menu" data-conversation-menu aria-label={`Conversation actions for ${title}`} className="fixed z-[60] w-[220px] overflow-hidden rounded-xl border py-1" style={{ top: box.top, left: box.left, borderColor: aw.border, background: aw.raised, boxShadow: aw.shadow }}>
          <button type="button" role="menuitem" className={`flex w-full px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus}`} style={{ color: aw.danger }} onClick={(event) => { event.stopPropagation(); onDelete(); }}>
            Delete conversation
          </button>
        </div>
      ) : null}
    </div>
  );
}
