'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Command,
  Eye,
  FileCode2,
  Link2,
  ListChecks,
  MessageSquarePlus,
  MoreHorizontal,
  PanelRight,
  PanelRightClose,
  Rocket,
  RotateCcw,
  ScrollText,
  Square,
} from 'lucide-react';
import { SELECTED_PROJECT_STORAGE_KEY } from '@/features/deployment/state';
import { AgentComposer, type ModeAvailability } from './agent-workspace/AgentComposer';
import { AgentWorkspaceShell, type SidebarBuild, type SidebarConversation } from './agent-workspace/AgentWorkspaceShell';
import { AgentNoticeCard, AgentQuestionCard, AgentTurn, JumpToLatest, UserBubble } from './agent-workspace/AgentTimelineParts';
import { CommandPalette, type PaletteCommand } from './agent-workspace/CommandPalette';
import { ExecutionBlock, type InspectorTab } from './agent-workspace/ExecutionBlock';
import { WorkspaceInspector } from './agent-workspace/WorkspaceInspector';
import { formatSessionWhen } from './agent-workspace/agent-sessions';
import { Skeleton, StatusBadge } from './agent-workspace/status';
import { aw, awFocus, awSerif } from './agent-workspace/tokens';
import {
  activeArea,
  buildNumber,
  composeChange,
  composeRequest,
  modifyTarget,
  conversationState,
  dayGroup,
  executionState,
  failureChip,
  failureView,
  latestRequest,
  previewView,
  retryTarget,
  revisionOf,
  sortedExecutions,
  transcriptItems,
  type AgentMode,
  type ContextChip,
  type StatusView,
} from './agent-workspace/workspace-model';
import { useAgentConversation } from './use-agent-conversation';
import { useExecutionRuntime } from './use-execution-runtime';
import { hydrationKind, openClarification, showWaitingForAnswers } from '@/lib/deplai-build/conversation-view';
import { deriveExecutionPresentation } from '@/lib/deplai-build/execution-progress';
import type { ClarificationRecord, ConversationWorkspace, ExecutionRecord, MessageRecord } from '@/lib/deplai-build/conversation-types';

const TABS: InspectorTab[] = ['preview', 'files', 'logs', 'checks', 'api', 'database'];
const RUNTIME_TABS = new Set<InspectorTab>(['preview', 'logs', 'checks']);
const MODIFY_MARK = '\n\nChange requested:';
const DEBUG_MARK = '\n\nFix the previous build failure.';
type InspectorState = { open: boolean; tab: InspectorTab; executionId: string };

const CLOSED: InspectorState = { open: false, tab: 'checks', executionId: '' };
const scrollMemory = new Map<string, number>();
const inspectorMemory = new Map<string, InspectorState>();

/** `build` is an execution id, or a legacy 1-based build number from older links. */
function initialInspector(executions: ExecutionRecord[], seed: { panel?: string; build?: string }): InspectorState {
  const newest = executions.at(-1) ?? null;
  const seededTab = TABS.find((item) => item === seed.panel);
  const seededBuild = !seed.build ? undefined : /^\d+$/.test(seed.build) ? executions[Number(seed.build) - 1] : executions.find((item) => item.id === seed.build);
  if (seededTab || seededBuild) {
    return { open: true, tab: seededTab ?? 'checks', executionId: seededBuild && seededBuild.id !== newest?.id ? seededBuild.id : '' };
  }
  if (!newest || !window.matchMedia('(min-width: 1280px)').matches) return CLOSED;
  return { open: true, tab: newest.status === 'ready' && newest.previewUrl ? 'preview' : newest.status === 'running' ? 'logs' : 'checks', executionId: '' };
}

export default function AgentChat({ conversationId, initialPanel, initialBuild }: { conversationId?: string; initialPanel?: string; initialBuild?: string }) {
  const router = useRouter();
  const session = useAgentConversation(conversationId);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<AgentMode>('build');
  const [chips, setChips] = useState<ContextChip[]>([]);
  const [inspector, setInspector] = useState<InspectorState>(CLOSED);
  const [viewFor, setViewFor] = useState(conversationId);
  const [initializedFor, setInitializedFor] = useState<string | null>(null);
  const [seed, setSeed] = useState<{ panel?: string; build?: string }>({ panel: initialPanel, build: initialBuild });
  const [focusTask, setFocusTask] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [projectName, setProjectName] = useState('DeplAI workspace');
  const [projectId, setProjectId] = useState<string | null>(null);
  const [planName, setPlanName] = useState<string | null>(null);
  const [userName, setUserName] = useState('You');
  const [userEmail, setUserEmail] = useState('');
  const [userInitials, setUserInitials] = useState('YO');
  const [stickBottom, setStickBottom] = useState(() => !(conversationId && scrollMemory.has(conversationId)));
  const [showJump, setShowJump] = useState(() => Boolean(conversationId && scrollMemory.has(conversationId)));
  const [now, setNow] = useState(() => Date.now());
  const scroller = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const active = session.workspace && session.workspace.conversation.id === conversationId ? session.workspace : null;
  const executions = useMemo(() => (active ? sortedExecutions(active) : []), [active]);
  const latest = executions.at(-1) ?? null;
  const shown = executions.find((item) => item.id === inspector.executionId) ?? latest;
  const items = useMemo(() => (active ? transcriptItems(active) : []), [active]);
  const open = active ? openClarification(active) : null;
  const waiting = active ? showWaitingForAnswers(active) : false;
  const presentation = useMemo(() => deriveExecutionPresentation(active, now), [active, now]);
  const retry = active ? retryTarget(active) : null;
  const status = active?.conversation.status ?? 'idle';
  const working = session.busy || status === 'writing' || status === 'preparing';
  const latestFailure = useMemo(() => failureView(latest), [latest]);
  const runtime = useExecutionRuntime(conversationId, shown, inspector.open && RUNTIME_TABS.has(inspector.tab));
  const kind = conversationId
    ? hydrationKind({
      phase: session.load === 'denied' ? 'denied' : session.load === 'error' ? 'error' : session.load === 'ready' ? 'ready' : 'loading',
      messageCount: active?.messages.length ?? 0,
    })
    : session.load === 'ready' ? 'empty' : session.load === 'error' ? 'error' : 'loading';
  const deployHref = projectId ? `/dashboard/deploy?projectId=${encodeURIComponent(projectId)}` : '/dashboard/deploy';

  // ------------------------------------------------------------ profile chrome

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const stored = window.localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY);
        setProjectId(stored);
        const [projectsRes, sessionRes, planRes] = await Promise.all([
          fetch('/api/projects', { cache: 'no-store' }),
          fetch('/api/auth/session', { cache: 'no-store' }),
          fetch('/api/billing/plan-access', { cache: 'no-store' }).catch(() => null),
        ]);
        if (cancelled) return;
        if (planRes?.ok) {
          const plan = await planRes.json() as { plan_name?: unknown };
          if (!cancelled) setPlanName(typeof plan.plan_name === 'string' && plan.plan_name ? plan.plan_name : null);
        }
        if (projectsRes.ok) {
          const data = await projectsRes.json() as { projects?: Array<{ id: string; name: string }> };
          const list = Array.isArray(data.projects) ? data.projects : [];
          const match = stored ? list.find((item) => item.id === stored) : list[0];
          if (match) {
            setProjectName(match.name);
            setProjectId(match.id);
          }
        }
        if (sessionRes.ok) {
          const payload = await sessionRes.json() as { user?: { name?: string | null; login?: string | null; email?: string | null } };
          const name = payload.user?.name || payload.user?.login || payload.user?.email || 'You';
          setUserName(name);
          setUserEmail(payload.user?.email || '');
          setUserInitials(name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() || '').join('') || 'YO');
        }
      } catch {
        /* profile chrome is optional */
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // ------------------------------------------------------------ per-conversation UI state

  if (viewFor !== conversationId) {
    setViewFor(conversationId);
    setDraft('');
    setChips([]);
    setMode('build');
    setFocusTask(null);
    setMenuOpen(false);
    setShowJump(Boolean(conversationId && scrollMemory.has(conversationId)));
    setStickBottom(!(conversationId && scrollMemory.has(conversationId)));
    setInspector((conversationId && inspectorMemory.get(conversationId)) || CLOSED);
  }

  if (active && conversationId && initializedFor !== conversationId) {
    setInitializedFor(conversationId);
    const remembered = inspectorMemory.get(conversationId);
    setInspector(remembered && !seed.panel && !seed.build ? remembered : initialInspector(executions, seed));
    setSeed({});
  }

  useEffect(() => {
    if (conversationId && initializedFor === conversationId) inspectorMemory.set(conversationId, inspector);
  }, [conversationId, initializedFor, inspector]);

  useEffect(() => {
    if (!conversationId || session.load !== 'ready' || !active) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('panel');
    url.searchParams.delete('build');
    if (inspector.open) {
      url.searchParams.set('panel', inspector.tab);
      if (inspector.executionId && shown && shown.id !== latest?.id) url.searchParams.set('build', shown.id);
    }
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
  }, [active, conversationId, inspector, latest?.id, session.load, shown]);

  useEffect(() => {
    if (latest?.status !== 'running') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [latest?.status]);

  // ------------------------------------------------------------ scrolling

  useEffect(() => {
    const el = scroller.current;
    if (!el || session.load !== 'ready') return;
    if (stickBottom) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const saved = conversationId ? scrollMemory.get(conversationId) : undefined;
    if (saved != null) el.scrollTop = saved;
  }, [conversationId, items.length, latest?.progress?.sequence, session.busy, session.load, stickBottom]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el || !conversationId || session.load !== 'ready') return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) scrollMemory.delete(conversationId);
    else scrollMemory.set(conversationId, el.scrollTop);
    setStickBottom(nearBottom);
    setShowJump(!nearBottom);
  };

  const scrollToLatest = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    setStickBottom(true);
    setShowJump(false);
  };

  // ------------------------------------------------------------ actions

  const newConversation = useCallback(() => {
    void session.createNew().catch((error: unknown) => session.setActionError(error instanceof Error ? error.message : 'Unable to create a conversation.'));
  }, [session]);

  const inspect = useCallback((executionId: string, tab: InspectorTab, taskId?: string) => {
    setInspector({ open: true, tab, executionId: executionId === latest?.id ? '' : executionId });
    setFocusTask(tab === 'checks' ? taskId ?? null : null);
  }, [latest?.id]);

  const openTab = useCallback((tab: InspectorTab) => {
    setInspector((current) => ({ ...current, open: true, tab }));
    if (tab !== 'checks') setFocusTask(null);
  }, []);

  const closeInspector = useCallback(() => setInspector((current) => ({ ...current, open: false })), []);

  const selectBuild = useCallback((executionId: string) => {
    setInspector((current) => ({ open: true, tab: current.open ? current.tab : 'checks', executionId: executionId === latest?.id ? '' : executionId }));
    setFocusTask(null);
  }, [latest?.id]);

  const addChip = useCallback((chip: ContextChip) => {
    setChips((current) => (current.some((item) => item.id === chip.id) ? current : [...current, chip].slice(-4)));
    window.requestAnimationFrame(() => textarea.current?.focus());
  }, []);

  const hasRequest = Boolean(active && latestRequest(active));
  const availability: ModeAvailability = {
    build: null,
    modify: hasRequest ? null : 'Available after the first request in this conversation.',
    debug: executions.length ? null : 'Available after a build has run in this conversation.',
  };
  const effectiveMode: AgentMode = availability[mode] ? 'build' : mode;

  const canFix = useCallback((execution: ExecutionRecord) => fixable(active, retry, execution), [active, retry]);

  /** Fixes in place from the failed build's stored revision; without one, falls back to a Debug request. */
  const askFix = useCallback((execution: ExecutionRecord) => {
    if (!active) return;
    if (retry && fixable(active, retry, execution)) {
      setStickBottom(true);
      void session.fixBuild(retry.id, execution.id);
      return;
    }
    const failure = failureView(execution);
    if (!failure) return;
    setMode('debug');
    addChip(failureChip(failure, execution, buildNumber(active, execution.id)));
  }, [active, addChip, retry, session]);

  const retryBuild = useCallback(() => {
    if (!retry) return;
    setStickBottom(true);
    void session.retryBuild(retry.id);
  }, [retry, session]);

  const stopBuild = useCallback(() => { void session.stop(); }, [session]);

  const changeBase = effectiveMode === 'modify' && active ? modifyTarget(active) : null;
  const composed = changeBase ? composeChange(draft, chips) : composeRequest(effectiveMode, draft, chips, active ? latestRequest(active) : '');
  const canSendAnswers = waiting && !working && kind === 'ready';
  const canAsk = !open && !working && kind !== 'loading' && kind !== 'error' && kind !== 'denied' && composed.trim().length >= 8
    && (effectiveMode === 'build' || draft.trim().length > 0 || (effectiveMode === 'debug' && chips.length > 0));

  const submit = () => {
    if (canSendAnswers) {
      setStickBottom(true);
      void session.sendAnswers();
      return;
    }
    if (!canAsk) return;
    const text = composed.trim();
    const previousDraft = draft;
    const previousChips = chips;
    setDraft('');
    setChips([]);
    if (effectiveMode === 'debug') setMode('modify');
    setStickBottom(true);
    const sent = changeBase ? session.modifyBuild(changeBase.id, text) : session.sendRequest(text);
    void sent.catch((error: unknown) => {
      if ((error as { persisted?: boolean }).persisted) return;
      setDraft(previousDraft);
      setChips(previousChips);
    });
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setLinkCopied(true);
      window.setTimeout(() => setLinkCopied(false), 1600);
    } catch {
      session.setActionError('The link could not be copied. Copy it from the address bar.');
    }
  };

  // ------------------------------------------------------------ global keys

  useEffect(() => {
    if (kind !== 'empty') return;
    const frame = window.requestAnimationFrame(() => textarea.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [kind, conversationId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((value) => !value);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setMenuOpen(false); }
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  // ------------------------------------------------------------ sidebar and header data

  const conversations = useMemo<SidebarConversation[]>(() => {
    const rows = [...session.conversations];
    if (active && !rows.some((item) => item.id === active.conversation.id)) rows.unshift(active.conversation);
    return rows
      .map((item) => (active && item.id === active.conversation.id ? active.conversation : item))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id))
      .map((item) => {
        const parsed = Date.parse(item.updatedAt);
        return {
          id: item.id,
          title: item.title || 'New conversation',
          status: conversationState(item.status),
          when: Number.isFinite(parsed) ? formatSessionWhen(parsed) : 'Just now',
          group: dayGroup(item.updatedAt),
          active: item.id === conversationId,
        };
      });
  }, [active, conversationId, session.conversations]);

  const builds = useMemo<SidebarBuild[]>(() => executions.map((item, index) => ({
    id: item.id,
    number: index + 1,
    status: executionState(item),
    when: new Date(item.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
    selected: inspector.open && item.id === shown?.id,
  })), [executions, inspector.open, shown?.id]);

  const headerStatus: StatusView = latest && status !== 'preparing' && status !== 'asking' && status !== 'idle' ? executionState(latest) : conversationState(status);
  const stage = latest?.status === 'running' ? activeArea(latest) ?? presentation.eyebrow : latestFailure?.area ?? null;
  const revision = revisionOf(shown, active);
  const preview = shown ? previewView(shown, runtime.runtime, revision) : null;
  const specVersion = shown?.specVersion ?? null;

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      { id: 'new', label: 'New conversation', group: 'Actions', Icon: MessageSquarePlus, run: newConversation },
    ];
    if (active && executions.length) {
      list.push(
        { id: 'preview', label: 'Open preview', group: 'Actions', Icon: Eye, run: () => openTab('preview') },
        { id: 'files', label: 'Open files', group: 'Actions', Icon: FileCode2, run: () => openTab('files') },
        { id: 'logs', label: 'Open logs', group: 'Actions', Icon: ScrollText, run: () => openTab('logs') },
        { id: 'checks', label: 'Open checks', group: 'Actions', Icon: ListChecks, run: () => openTab('checks') },
      );
    }
    if (retry) list.push({ id: 'retry', label: 'Retry build', group: 'Actions', hint: 'Same conversation', Icon: RotateCcw, run: retryBuild });
    if (working && conversationId) list.push({ id: 'stop', label: 'Stop build', group: 'Actions', Icon: Square, run: stopBuild });
    list.push({ id: 'deploy', label: 'Go to deployment', group: 'Actions', hint: 'Separate confirmation', Icon: Rocket, run: () => router.push(deployHref) });
    executions.forEach((item, index) => {
      list.push({ id: `build:${item.id}`, label: `Build ${index + 1}`, group: 'Builds in this conversation', hint: executionState(item).label, Icon: ListChecks, run: () => selectBuild(item.id) });
    });
    for (const item of conversations.filter((row) => !row.active).slice(0, 30)) {
      list.push({ id: `conversation:${item.id}`, label: item.title, group: 'Conversations', hint: item.status.label, Icon: Command, run: () => router.push(`/dashboard/agents/${item.id}`) });
    }
    return list;
  }, [active, conversationId, conversations, deployHref, executions, newConversation, openTab, retry, retryBuild, router, selectBuild, stopBuild, working]);

  // ------------------------------------------------------------ render

  const header = (
    <>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[10px] font-bold uppercase leading-tight tracking-[0.15em]" style={{ color: aw.faint }}>DeplAI Agent · {projectName}</p>
        <h1 className="mt-0.5 truncate text-[15px] font-semibold leading-tight" style={{ fontFamily: awSerif, color: aw.text }}>
          {active?.conversation.title || (kind === 'empty' ? 'New conversation' : kind === 'loading' ? 'Loading…' : 'Conversation')}
        </h1>
      </div>
      {active ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <StatusBadge kind={headerStatus.kind} label={stage ? `${headerStatus.label} · ${stage}` : headerStatus.label} compact />
          {latest ? <span className="hidden text-[11.5px] md:inline" style={{ color: aw.muted }}>Build {buildNumber(active, (shown ?? latest).id)}{specVersion ? ` · spec v${specVersion}` : ''}</span> : null}
          {revision ? <span className="hidden font-mono text-[11px] xl:inline" style={{ color: aw.muted }} title={`Revision ${revision}`}>rev {revision.slice(0, 7)}</span> : null}
          {preview && shown && (shown.previewUrl || runtime.runtime) ? (
            <button type="button" onClick={() => openTab('preview')} className={`hidden rounded-full lg:inline-flex ${awFocus}`} aria-label={`Preview: ${preview.label}`}>
              <StatusBadge kind={preview.kind} label={`Preview · ${preview.label}`} compact />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex shrink-0 items-center gap-1">
        {working && conversationId ? (
          <button type="button" onClick={stopBuild} className={`hidden h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium sm:inline-flex ${awFocus}`} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.surface }}>
            <Square className="h-3 w-3 fill-current" aria-hidden /> Stop
          </button>
        ) : retry ? (
          <button type="button" onClick={retryBuild} disabled={session.busy} className={`hidden h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-semibold text-white hover:bg-[#1F3128] disabled:opacity-50 sm:inline-flex ${awFocus}`} style={{ background: aw.accent }}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden /> Retry build
          </button>
        ) : null}
        {active && kind === 'ready' ? (
          <button type="button" onClick={() => (inspector.open ? closeInspector() : openTab(inspector.tab))} aria-pressed={inspector.open} aria-label={inspector.open ? 'Close inspector' : 'Open inspector'} title={inspector.open ? 'Close inspector' : 'Open inspector'} className={`inline-flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/[0.04] ${awFocus}`} style={{ color: inspector.open ? aw.ink : aw.soft, background: inspector.open ? aw.active : undefined }}>
            {inspector.open ? <PanelRightClose className="h-4 w-4" aria-hidden /> : <PanelRight className="h-4 w-4" aria-hidden />}
          </button>
        ) : null}
        <div ref={menuRef} className="relative">
          <button type="button" onClick={() => setMenuOpen((value) => !value)} className={`inline-flex h-8 w-8 items-center justify-center rounded-lg hover:bg-black/[0.04] ${awFocus}`} style={{ color: aw.soft }} aria-label="More actions" aria-haspopup="menu" aria-expanded={menuOpen}>
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </button>
          {menuOpen ? (
            <div role="menu" className="absolute right-0 top-full z-40 mt-1 w-60 overflow-hidden rounded-xl border py-1" style={{ borderColor: aw.border, background: aw.raised, boxShadow: aw.shadow }}>
              {working && conversationId ? <MenuItem Icon={Square} label="Stop build" onClick={() => { setMenuOpen(false); stopBuild(); }} className="sm:hidden" /> : null}
              {retry ? <MenuItem Icon={RotateCcw} label="Retry build" onClick={() => { setMenuOpen(false); retryBuild(); }} className="sm:hidden" /> : null}
              <MenuItem Icon={Command} label="Command launcher" hint="Ctrl K" onClick={() => { setMenuOpen(false); setPaletteOpen(true); }} />
              <MenuItem Icon={MessageSquarePlus} label="New conversation" onClick={() => { setMenuOpen(false); newConversation(); }} />
              {conversationId ? <MenuItem Icon={Link2} label={linkCopied ? 'Link copied' : 'Copy link to this view'} onClick={() => { void copyLink(); }} /> : null}
              <MenuItem Icon={Rocket} label="Go to deployment" hint="Separate step" onClick={() => { setMenuOpen(false); router.push(deployHref); }} />
            </div>
          ) : null}
        </div>
      </div>
    </>
  );

  const lastExecutionItem = [...items].reverse().find((item) => item.type === 'execution');
  const persistedErrors = new Set(active?.messages.filter((item) => item.kind === 'error').map((item) => item.body) ?? []);
  const showActionError = session.actionError && !persistedErrors.has(session.actionError) && session.actionError !== latestFailure?.message;
  const placeholder = waiting
    ? 'Answer the questions above, then press send…'
    : working
      ? presentation.composerPlaceholder
      : effectiveMode === 'modify'
        ? changeBase && active
          ? `Describe the change. DeplAI edits build ${buildNumber(active, changeBase.id)} and checks the preview again…`
          : 'Describe the change. DeplAI rebuilds with it applied…'
        : effectiveMode === 'debug'
          ? 'Add anything DeplAI should know about the failure (optional)…'
          : 'Describe the product you want to build…';

  return (
    <AgentWorkspaceShell
      planName={planName}
      conversations={conversations}
      loadingConversations={session.load === 'boot' || (session.load === 'loading' && !session.conversations.length)}
      builds={builds}
      onSelectBuild={selectBuild}
      onNewChat={newConversation}
      onOpenConversation={(id) => { if (id !== conversationId) router.push(`/dashboard/agents/${id}`); }}
      onDeleteConversation={(id) => session.deleteConversation(id)}
      userName={userName}
      userEmail={userEmail}
      header={header}
      inspectorOpen={Boolean(inspector.open && active && kind === 'ready')}
      onCloseInspector={closeInspector}
      inspector={active ? (
        <WorkspaceInspector
          workspace={active}
          execution={shown}
          executions={executions}
          onSelectExecution={selectBuild}
          tab={inspector.tab}
          onTab={openTab}
          focusTask={focusTask}
          onFocusTask={setFocusTask}
          runtime={runtime}
          canFix={canFix}
          onFix={askFix}
          busy={session.busy || working}
          onAttach={(chip) => { addChip(chip); if (effectiveMode === 'build' && hasRequest) setMode('modify'); }}
          onClose={closeInspector}
        />
      ) : null}
      composer={
        <AgentComposer
          value={draft}
          onChange={setDraft}
          onSubmit={submit}
          onStop={conversationId ? stopBuild : undefined}
          working={working}
          inputDisabled={working || waiting || kind === 'loading' || kind === 'error' || kind === 'denied'}
          canSend={canSendAnswers || canAsk}
          sendLabel={canSendAnswers ? 'Send answers' : effectiveMode === 'modify' ? 'Apply change' : effectiveMode === 'debug' ? 'Fix' : 'Build'}
          mode={effectiveMode}
          onModeChange={setMode}
          availability={availability}
          chips={chips}
          onRemoveChip={(id) => setChips((current) => current.filter((item) => item.id !== id))}
          placeholder={placeholder}
          textareaRef={textarea}
        />
      }
    >
      <div className="relative flex h-full min-h-0 flex-col">
        <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[820px] px-4 pb-8 pt-6 sm:px-8 md:pt-8">
            {kind === 'loading' ? <ConversationSkeleton /> : null}
            {kind === 'error' ? (
              <div className="max-w-[480px] pt-8" role="alert">
                <h2 className="text-[26px] font-medium" style={{ fontFamily: awSerif, color: aw.ink }}>Unable to load conversation</h2>
                <p className="mt-3 text-[14px]" style={{ color: aw.soft }}>{session.hydrationError || 'The conversation could not be loaded.'}</p>
                <button type="button" onClick={session.reload} className={`mt-5 rounded-lg px-3 py-2 text-[12px] font-semibold ${awFocus}`} style={{ background: aw.accent, color: aw.accentInk }}>Try again</button>
              </div>
            ) : null}
            {kind === 'denied' ? (
              <div className="max-w-[480px] pt-8" role="alert">
                <h2 className="text-[26px] font-medium" style={{ fontFamily: awSerif, color: aw.ink }}>Access denied</h2>
                <p className="mt-3 text-[14px]" style={{ color: aw.soft }}>You do not have access to this conversation.</p>
              </div>
            ) : null}
            {kind === 'empty' ? (
              <div className="max-w-[620px] pt-2 md:pt-6">
                <p className="text-[11px] font-bold uppercase tracking-[0.2em]" style={{ color: aw.eyebrow }}>DeplAI Agent</p>
                <h2 className="mt-4 max-w-[13em] text-[32px] font-medium leading-[1.06] tracking-tight md:text-[42px]" style={{ fontFamily: awSerif, color: aw.ink }}>Describe the product you want to build.</h2>
                <p className="mt-4 max-w-[500px] text-[14px] leading-relaxed" style={{ color: aw.soft }}>DeplAI asks what it needs to know, plans the architecture, builds the database, backend, and interface, verifies each part, and opens a preview only after the checks pass.</p>
              </div>
            ) : null}
            {kind === 'ready' && active ? (
              <div className="flex flex-col gap-8">
                {items.map((item) => {
                  if (item.type === 'request') return <RequestBubble key={item.id} message={item.message} initials={userInitials} expanded={Boolean(expanded[item.id])} onToggle={() => setExpanded((current) => ({ ...current, [item.id]: !current[item.id] }))} />;
                  if (item.type === 'questions') {
                    const clarification = active.clarifications.find((entry) => entry.id === item.clarificationId);
                    if (!clarification) return null;
                    const editable = waiting && clarification.id === open?.id;
                    return <QuestionRound key={item.id} clarification={clarification} waiting={editable} editable={editable} onChange={session.updateAnswers} />;
                  }
                  if (item.type === 'execution') {
                    const execution = item.executionId ? executions.find((entry) => entry.id === item.executionId) ?? null : null;
                    const isLatest = item === lastExecutionItem;
                    return (
                      <ExecutionBlock
                        key={item.id}
                        workspace={active}
                        execution={execution}
                        number={execution ? buildNumber(active, execution.id) : 0}
                        retry={item.retry}
                        fix={Boolean(item.fix)}
                        modify={Boolean(item.modify)}
                        errors={item.errors}
                        latest={isLatest}
                        presentation={isLatest && execution?.status === 'running' ? presentation : null}
                        canRetry={Boolean(retry)}
                        busy={session.busy}
                        onInspect={inspect}
                        onRetry={retryBuild}
                        onStop={stopBuild}
                        onAskFix={askFix}
                        canFix={execution ? canFix(execution) : false}
                      />
                    );
                  }
                  if (item.type === 'error') {
                    const text = item.message.body || 'The request stopped.';
                    return <AgentTurn key={item.id}><AgentNoticeCard tone="error" title={/paused/i.test(text) ? 'Paused' : /stopped/i.test(text) ? 'Stopped' : 'Request not completed'} body={text.split('\n')[0].slice(0, 280)} detail={text.includes('\n') ? text : undefined} /></AgentTurn>;
                  }
                  if (item.type === 'notice') {
                    const text = item.message.body || 'Notice';
                    return <AgentTurn key={item.id}><AgentNoticeCard tone="info" title="Notice" body={text.split('\n')[0].slice(0, 280)} detail={text.includes('\n') ? text : undefined} /></AgentTurn>;
                  }
                  return null;
                })}
                {session.pending && !active.messages.some((item) => (item.kind === 'request' || item.kind === 'change') && item.body === session.pending) ? (
                  <UserBubble initials={userInitials}><p className="whitespace-pre-wrap break-words">{session.pending}</p></UserBubble>
                ) : null}
                {status === 'preparing' ? (
                  <AgentTurn>
                    <div className="space-y-2" role="status" aria-label="Understanding the request">
                      <p className="text-[13px] font-semibold" style={{ color: aw.ink }}>Understanding the request</p>
                      <Skeleton className="h-2.5 w-3/4" />
                      <Skeleton className="h-2.5 w-1/2" />
                    </div>
                  </AgentTurn>
                ) : null}
                {showActionError ? <AgentTurn><AgentNoticeCard tone="error" title="Needs attention" body={session.actionError.slice(0, 280)} /></AgentTurn> : null}
              </div>
            ) : null}
          </div>
        </div>
        {showJump && kind === 'ready' ? <JumpToLatest onClick={scrollToLatest} /> : null}
      </div>
      {paletteOpen ? <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} /> : null}
    </AgentWorkspaceShell>
  );
}

/** Mirrors the server's fixOf rules: a failed or blocked build of the current accepted spec, with a stored revision. */
function fixable(workspace: ConversationWorkspace | null, retry: ClarificationRecord | null, execution: ExecutionRecord) {
  if (!workspace || !retry) return false;
  if (execution.status !== 'failed' && execution.status !== 'blocked') return false;
  return execution.clarificationId === retry.id && workspace.revisions?.[execution.id]?.source === 'revision';
}

function MenuItem({ Icon, label, hint, onClick, className = '' }: { Icon: typeof Command; label: string; hint?: string; onClick: () => void; className?: string }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-black/[0.03] ${awFocus} ${className}`} style={{ color: aw.text }}>
      <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: aw.soft }} aria-hidden />
      <span className="min-w-0 flex-1">{label}</span>
      {hint ? <span className="text-[11px]" style={{ color: aw.muted }}>{hint}</span> : null}
    </button>
  );
}

function RequestBubble({ message, initials, expanded, onToggle }: { message: MessageRecord; initials: string; expanded: boolean; onToggle: () => void }) {
  const body = message.body;
  const marker = body.includes(MODIFY_MARK) ? MODIFY_MARK : body.includes(DEBUG_MARK) ? DEBUG_MARK : null;
  const original = marker ? body.slice(0, body.indexOf(marker)) : '';
  const change = marker ? body.slice(body.indexOf(marker) + 2) : body;
  const long = change.length > 320;
  return (
    <UserBubble initials={initials}>
      {marker || message.kind === 'change' ? <p className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: aw.eyebrow }}>{message.kind === 'change' ? 'Change' : marker === MODIFY_MARK ? 'Modify' : 'Debug'}</p> : null}
      <p className={`whitespace-pre-wrap break-words ${long && !expanded ? 'max-h-32 overflow-hidden' : ''}`}>{change}</p>
      {long ? <button type="button" className={`mt-2 text-[12px] ${awFocus}`} style={{ color: aw.muted }} onClick={onToggle}>{expanded ? 'Show less' : 'Show more'}</button> : null}
      {original ? (
        <details className="mt-2">
          <summary className={`cursor-pointer text-[11px] ${awFocus}`} style={{ color: aw.muted }}>Includes the original request</summary>
          <p className="mt-1 whitespace-pre-wrap break-words text-[12px]" style={{ color: aw.muted }}>{original}</p>
        </details>
      ) : null}
    </UserBubble>
  );
}

function QuestionRound({ clarification, waiting, editable, onChange }: { clarification: ClarificationRecord; waiting: boolean; editable: boolean; onChange: (choices: Record<string, string>, custom: Record<string, string>) => void }) {
  return (
    <AgentTurn>
      <p className="text-[10px] font-bold uppercase tracking-[0.16em]" style={{ color: aw.muted }}>Understanding</p>
      <p className="mt-2 max-w-[68ch] text-[13px] leading-relaxed" style={{ color: aw.soft }}>{clarification.understanding}</p>
      {waiting && clarification.questions.length > 0 ? <p className="mt-3 text-[12px]" style={{ color: aw.muted }}>Waiting for your answers. Send when these are right.</p> : null}
      {clarification.questions.length ? (
        <div className="mt-6 space-y-6">
          {clarification.questions.map((question, index) => (
            <div key={question.id} className="space-y-2">
              <AgentQuestionCard
                index={index}
                title={question.prompt}
                disabled={!editable || Boolean(clarification.custom[question.id]?.trim())}
                selectedId={clarification.custom[question.id]?.trim() ? undefined : clarification.choices[question.id]}
                options={question.options.map((option) => ({ id: option.id, label: option.label, detail: option.detail, recommended: option.id === question.recommendationId }))}
                onSelect={(id) => onChange({ ...clarification.choices, [question.id]: id }, { ...clarification.custom, [question.id]: '' })}
              />
              <input
                value={clarification.custom[question.id] ?? ''}
                onChange={(event) => onChange({ ...clarification.choices, [question.id]: '' }, { ...clarification.custom, [question.id]: event.target.value })}
                disabled={!editable}
                placeholder="Or type your own answer"
                aria-label={`Your own answer for ${question.prompt}`}
                className={`w-full rounded-xl border px-3 py-2.5 text-[13px] outline-none placeholder:text-[#A3A8A5] disabled:opacity-50 ${awFocus}`}
                style={{ borderColor: aw.border, background: aw.raised, color: aw.text }}
              />
            </div>
          ))}
        </div>
      ) : null}
    </AgentTurn>
  );
}

function ConversationSkeleton() {
  return (
    <div role="status" aria-label="Loading conversation" className="max-w-[640px] space-y-5 pt-4">
      <div className="flex gap-4">
        <Skeleton className="h-8 w-8 rounded-full" />
        <div className="flex-1 space-y-2 pt-1"><Skeleton className="h-2.5 w-16" /><Skeleton className="h-3 w-4/5" /></div>
      </div>
      <div className="flex gap-4">
        <Skeleton className="h-8 w-8 rounded-full" />
        <div className="flex-1 space-y-2 pt-1"><Skeleton className="h-2.5 w-16" /><Skeleton className="h-28 w-full rounded-2xl" /></div>
      </div>
      <div className="flex gap-4">
        <Skeleton className="h-8 w-8 rounded-full" />
        <div className="flex-1 space-y-2 pt-1"><Skeleton className="h-2.5 w-16" /><Skeleton className="h-44 w-full rounded-2xl" /></div>
      </div>
    </div>
  );
}
