'use client';

import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Code2,
  Eye,
  Info,
  LayoutGrid,
  Menu,
  MoreHorizontal,
  Pencil,
  Rocket,
  Search,
  X,
} from 'lucide-react';
import { DeplaiLogo } from '@/components/deplai-logo';
import { AgentAccountMenu } from './AgentAccountMenu';
import './agent-fonts.css';
import { DeleteConversationDialog } from './DeleteConversationDialog';
import { aw, awFocus, awSans, awSerif } from './tokens';

export type AgentDrawer = 'code' | 'preview' | 'info' | 'deploy' | null;

export type AgentConversationItem = {
  id: string;
  title: string;
  when: string;
  active?: boolean;
};

const MIN_PANEL = 280;
const MIN_CHAT = 340;

function clampPanel(width: number, containerWidth: number) {
  const maxPanel = Math.max(MIN_PANEL, containerWidth - MIN_CHAT);
  return Math.min(maxPanel, Math.max(MIN_PANEL, Math.round(width)));
}

export function AgentWorkspaceShell({
  projectName,
  projectId,
  drawer,
  onDrawer,
  drawerTitle,
  drawerBody,
  children,
  composer,
  onNewChat,
  onOpenConversation,
  onDeleteConversation,
  conversations,
  userName,
  userEmail,
  userWorkspace,
}: {
  projectName: string;
  projectId?: string | null;
  drawer: AgentDrawer;
  onDrawer: (next: AgentDrawer) => void;
  drawerTitle?: string;
  drawerBody?: ReactNode;
  children: ReactNode;
  composer: ReactNode;
  onNewChat?: () => void;
  onOpenConversation?: (id: string) => void;
  onDeleteConversation?: (id: string) => Promise<void>;
  conversations?: AgentConversationItem[];
  userName?: string;
  userEmail?: string;
  userWorkspace?: string;
}) {
  const deployHref = projectId
    ? `/dashboard/deploy?projectId=${encodeURIComponent(projectId)}`
    : '/dashboard/deploy';

  const closeRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [panelPx, setPanelPx] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AgentConversationItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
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
    if (!pendingDelete || deleteBusy || !onDeleteConversation) return;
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
  const toggle = (id: AgentDrawer) => onDrawer(drawer === id ? null : id);
  const initials = (userName || 'You')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || '')
    .join('') || 'YO';
  const recents = useMemo(
    () => conversations ?? [{ id: 'current', title: projectName || 'Current conversation', when: 'Just now', active: true }],
    [conversations, projectName],
  );
  const activeTitle = recents.find((item) => item.active)?.title || projectName || 'Conversation';
  const panelPxRef = useRef<number | null>(null);
  useEffect(() => {
    panelPxRef.current = panelPx;
  }, [panelPx]);
  const resizePanel = (next: number) => {
    const container = splitRef.current;
    if (!container) return;
    setPanelPx(clampPanel(next, container.clientWidth));
  };
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return recents;
    return recents.filter((item) => item.title.toLowerCase().includes(needle));
  }, [query, recents]);

  if (drawer && railOpen) setRailOpen(false);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 1279px)');
    const apply = () => setNarrow(media.matches);
    apply();
    media.addEventListener('change', apply);
    window.addEventListener('resize', apply);
    return () => {
      media.removeEventListener('change', apply);
      window.removeEventListener('resize', apply);
    };
  }, []);

  useEffect(() => {
    if (!drawer) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDrawer(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      returnFocus.current?.focus();
    };
  }, [drawer, onDrawer]);

  useEffect(() => {
    if (!railOpen || drawer) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || actionsFor) return;
      setRailOpen(false);
      menuButtonRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionsFor, railOpen, drawer]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onNewChat?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onNewChat]);

  useEffect(() => {
    const container = splitRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      const current = panelPxRef.current;
      if (current == null) return;
      const next = clampPanel(current, container.clientWidth);
      if (next !== current) setPanelPx(next);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const onSeparatorPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const container = splitRef.current;
    const panel = container?.querySelector<HTMLElement>('[data-agent-panel]');
    if (!container || !panel || getComputedStyle(panel).position !== 'static') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startWidth: panel.getBoundingClientRect().width };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };
  const onSeparatorPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    resizePanel(drag.startWidth + (drag.startX - event.clientX));
  };
  const endSeparatorDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };

  const renderRail = () => (
    <>
      <div className="flex items-center gap-3 px-6 pb-2 pt-6">
        <Link
          href="/dashboard"
          prefetch={true}
          className={`inline-flex items-center rounded-lg transition-opacity hover:opacity-80 ${awFocus}`}
          aria-label="Go to home"
        >
          <DeplaiLogo
            size={28}
            showWordmark
            wordmarkClassName="font-serif text-[18px] font-medium tracking-tight text-[#26372F]"
          />
        </Link>
      </div>

      <div className="px-6 pb-6 pt-4">
        <button
          type="button"
          onClick={onNewChat}
          className={`flex w-full items-center justify-center gap-2 rounded-lg bg-[#2A4235] px-4 py-2.5 text-[13px] font-medium text-white transition-colors motion-reduce:transition-none hover:bg-[#1F3128] ${awFocus}`}
          style={{ boxShadow: aw.shadowSoft }}
        >
          <Pencil className="h-4 w-4" />
          New conversation
        </button>
      </div>

      <div className="px-6 pb-6">
        <label className="relative block">
          <span className="sr-only">Find a conversation</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: aw.muted }} aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a conversation"
            className={`w-full rounded-lg border py-2 pl-9 pr-3 text-[12px] outline-none placeholder:text-[#8B948E] ${awFocus}`}
            style={{ background: aw.surface, borderColor: aw.border, color: aw.text }}
          />
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4">
        <p className="mb-3 px-2 text-[10px] font-bold uppercase tracking-[0.15em]" style={{ color: aw.faint }}>
          Your workspace
        </p>
        {filtered.length ? (
          <ul className="flex flex-col gap-1">
            {filtered.map((item) => (
              <li key={item.id} className="deplai-conv-row">
                <div
                  className={`flex items-start rounded-xl border ${item.active ? '' : 'hover:bg-[#E4E2D8]'}`}
                  style={{
                    background: item.active ? aw.surface : 'transparent',
                    borderColor: item.active ? aw.hairline : 'transparent',
                    boxShadow: item.active ? aw.shadowSoft : undefined,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onOpenConversation?.(item.id);
                      setRailOpen(false);
                    }}
                    className={`min-w-0 flex-1 rounded-xl px-3 py-2.5 text-left ${awFocus}`}
                    aria-current={item.active ? 'true' : undefined}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: item.active ? aw.eyebrow : '#C3C7C4' }}
                        aria-hidden
                      />
                      <p className="min-w-0 flex-1 truncate text-[13px] font-medium leading-tight" style={{ color: item.active ? aw.text : aw.soft }}>
                        {item.title}
                      </p>
                    </div>
                    <p className="pl-3.5 pt-0.5 text-[10px]" style={{ color: aw.muted }}>{item.when}</p>
                  </button>
                  {onDeleteConversation ? (
                    <ConversationActions
                      id={item.id}
                      title={item.title}
                      open={actionsFor === item.id}
                      disabled={deleteBusy && pendingDelete?.id === item.id}
                      onToggle={(next) => setActionsFor(next ? item.id : null)}
                      onDelete={() => {
                        setActionsFor(null);
                        setDeleteError('');
                        setPendingDelete(item);
                      }}
                    />
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-3 py-2 text-[12px]" style={{ color: aw.muted }}>No matching conversations.</p>
        )}
      </div>

      <div className="mt-auto px-4 pb-4 pt-3">
        <Link
          href="/dashboard"
          className={`mb-2 flex items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] transition-colors hover:bg-black/[0.03] ${awFocus}`}
          style={{ color: aw.soft }}
        >
          <LayoutGrid className="h-4 w-4" />
          Workspace
        </Link>
        <AgentAccountMenu
          userName={userName || 'You'}
          userEmail={userEmail}
          userWorkspace={userWorkspace || projectName || 'DeplAI workspace'}
          initials={initials}
        />
      </div>
    </>
  );

  return (
    <div
      className="deplai-agent-workspace flex h-full min-h-0 overflow-hidden text-[15px] antialiased selection:bg-[#E4EBE5] selection:text-[#18261F]"
      style={{ background: aw.bg, color: aw.text, fontFamily: awSans }}
    >
      <style>{`
        .deplai-conv-action { opacity: 1; }
        @media (hover: hover) and (pointer: fine) {
          .deplai-conv-action { opacity: 0; }
          .deplai-conv-row:hover .deplai-conv-action,
          .deplai-conv-row:focus-within .deplai-conv-action,
          .deplai-conv-action[data-open="true"] { opacity: 1; }
        }
      `}</style>
      <aside
        className="hidden w-[300px] shrink-0 flex-col overflow-hidden border-r md:flex"
        style={{ borderColor: aw.border, background: aw.sidebar }}
        aria-label="Agent navigation"
      >
        {renderRail()}
      </aside>

      {railOpen ? (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="absolute inset-0" style={{ background: 'rgba(24,38,31,0.4)' }} onClick={() => setRailOpen(false)} aria-hidden />
          <aside
            className="relative flex h-full w-[min(100%,300px)] flex-col"
            style={{ background: aw.sidebar }}
            aria-label="Agent navigation"
          >
            {renderRail()}
          </aside>
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header
          className="flex h-[72px] shrink-0 items-center justify-between gap-4 border-b px-4 md:px-8"
          style={{ borderColor: aw.hairline, background: 'rgba(243,241,232,0.88)' }}
        >
          <div className="flex min-w-0 items-center gap-4">
            <button
              ref={menuButtonRef}
              type="button"
              className={`inline-flex h-9 w-9 items-center justify-center rounded-lg md:hidden ${awFocus}`}
              style={{ color: aw.muted }}
              aria-label="Open conversations"
              aria-expanded={railOpen}
              onClick={() => setRailOpen(true)}
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <p className="text-[10px] font-bold uppercase tracking-[0.15em] leading-tight" style={{ color: aw.faint }}>DeplAI Agent</p>
              <p className="mt-0.5 truncate text-[14px] font-bold leading-tight" style={{ fontFamily: awSerif, color: aw.text }}>{activeTitle}</p>
            </div>
          </div>

          <div className="relative shrink-0">
              <button
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/[0.04] ${awFocus}`}
                style={{ color: aw.soft }}
                aria-label="More actions"
                aria-expanded={menuOpen}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
              {menuOpen ? (
                <div
                  className="absolute right-0 top-full z-30 mt-1 w-44 overflow-hidden rounded-xl border py-1"
                  style={{ borderColor: aw.border, background: aw.raised, boxShadow: aw.shadow }}
                >
                  <button type="button" className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus}`} style={{ color: aw.text }} onClick={() => { toggle('info'); setMenuOpen(false); }}>
                    <Info className="h-3.5 w-3.5" /> Info
                  </button>
                  <button type="button" className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus}`} style={{ color: aw.text }} onClick={() => { toggle('code'); setMenuOpen(false); }}>
                    <Code2 className="h-3.5 w-3.5" /> Code
                  </button>
                  <button type="button" className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus}`} style={{ color: aw.text }} onClick={() => { toggle('preview'); setMenuOpen(false); }}>
                    <Eye className="h-3.5 w-3.5" /> Preview
                  </button>
                  <Link href={deployHref} className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus}`} style={{ color: aw.text }} onClick={() => setMenuOpen(false)}>
                    <Rocket className="h-3.5 w-3.5" /> Deploy
                  </Link>
                  {onNewChat ? (
                    <button type="button" className={`flex w-full items-center gap-2 border-t px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] md:hidden ${awFocus}`} style={{ borderColor: aw.border, color: aw.text }} onClick={() => { onNewChat(); setMenuOpen(false); }}>
                      <Pencil className="h-3.5 w-3.5" /> New conversation
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
        </header>

        <div ref={splitRef} className="relative flex min-h-0 flex-1" style={panelPx != null ? { ['--agent-panel-width' as string]: `${panelPx}px` } : undefined}>
          <section className="relative flex min-w-0 flex-1 flex-col" inert={drawer && narrow ? true : undefined}>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
            <div className="relative shrink-0 px-4 pb-3 pt-1 md:px-8" style={{ background: aw.bg }}>
              {composer}
              <p className="mt-3 text-center text-[10px] leading-4" style={{ color: aw.faint }}>
                DeplAI can make mistakes. Check the preview and files before you rely on them.
              </p>
            </div>
          </section>

          {drawer && drawerBody ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize conversation and preview"
              aria-valuemin={MIN_PANEL}
              aria-valuenow={panelPx ?? undefined}
              tabIndex={0}
              onPointerDown={onSeparatorPointerDown}
              onPointerMove={onSeparatorPointerMove}
              onPointerUp={endSeparatorDrag}
              onPointerCancel={endSeparatorDrag}
              onKeyDown={(event) => {
                const panel = splitRef.current?.querySelector<HTMLElement>('[data-agent-panel]');
                const current = panelPx ?? panel?.getBoundingClientRect().width;
                if (current == null) return;
                if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  resizePanel(current + 24);
                } else if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  resizePanel(current - 24);
                }
              }}
              className={`relative z-30 hidden w-3 shrink-0 cursor-col-resize touch-none xl:block ${awFocus}`}
            >
              <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2" style={{ background: aw.border }} aria-hidden />
              <span className="absolute left-1/2 top-1/2 h-8 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ background: aw.borderStrong }} aria-hidden />
            </div>
          ) : null}

          {drawer && drawerBody ? (
            <aside
              data-agent-panel
              className={`absolute inset-y-0 right-0 z-20 flex min-h-0 w-full max-w-[760px] flex-col border-l xl:static xl:max-w-none ${panelPx == null ? 'xl:w-[min(52%,760px)]' : 'xl:w-[var(--agent-panel-width)] xl:max-w-none xl:shrink-0'}`}
              style={{
                borderColor: aw.border,
                background: aw.bg,
                boxShadow: narrow ? aw.shadowSoft : undefined,
              }}
              aria-label={drawerTitle || 'Context'}
            >
              <div className="flex h-12 shrink-0 items-center justify-between border-b px-4" style={{ borderColor: aw.hairline, background: drawer === 'code' ? aw.codeBar : aw.bg }}>
                <p className="text-[13px] font-medium" style={{ color: drawer === 'code' ? aw.codeText : aw.ink }}>{drawerTitle || 'Context'}</p>
                <button
                  ref={closeRef}
                  type="button"
                  className={`flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/[0.04] ${awFocus}`}
                  style={{ color: drawer === 'code' ? aw.codeText : aw.soft }}
                  onClick={() => onDrawer(null)}
                  aria-label="Close panel"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className={`min-h-0 flex-1 ${drawer === 'info' ? 'overflow-auto' : 'overflow-hidden'}`}>{drawerBody}</div>
            </aside>
          ) : null}
        </div>
      </div>
      {pendingDelete ? (
        <DeleteConversationDialog
          busy={deleteBusy}
          error={deleteError}
          onCancel={closeDelete}
          onConfirm={() => { void confirmDelete(); }}
        />
      ) : null}
    </div>
  );
}

function ConversationActions({
  id,
  title,
  open,
  disabled,
  onToggle,
  onDelete,
}: {
  id: string;
  title: string;
  open: boolean;
  disabled: boolean;
  onToggle: (open: boolean) => void;
  onDelete: () => void;
}) {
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
        className={`mt-2 mr-1.5 inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/[0.04] ${awFocus}`}
        style={{ color: aw.soft }}
        aria-label={`Conversation actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(!open);
        }}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
      {open && box ? (
        <div
          role="menu"
          data-conversation-menu
          aria-label={`Conversation actions for ${title}`}
          className="fixed z-50 w-[220px] overflow-hidden rounded-xl border py-1"
          style={{ top: box.top, left: box.left, borderColor: aw.border, background: aw.raised, boxShadow: aw.shadow }}
        >
          <button
            type="button"
            role="menuitem"
            className={`flex w-full px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus}`}
            style={{ color: aw.danger }}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
          >
            Delete conversation
          </button>
        </div>
      ) : null}
    </div>
  );
}
