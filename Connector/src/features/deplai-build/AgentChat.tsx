'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { SELECTED_PROJECT_STORAGE_KEY } from '@/features/deployment/state';
import { AgentComposer, type AgentMode, type ComposerAttachment } from './agent-workspace/AgentComposer';
import { AgentWorkspaceShell, type AgentDrawer } from './agent-workspace/AgentWorkspaceShell';
import {
  AgentCompletion,
  AgentErrorCard,
  AgentNoticeCard,
  AgentQuestionCard,
  AgentTurn,
  AgentWarningCard,
  FileActivity,
  JumpToLatest,
  UserBubble,
} from './agent-workspace/AgentTimelineParts';
import { BuildContextCard, BuildContextDialog } from './agent-workspace/BuildContextPanel';
import { BuildProgress } from './agent-workspace/BuildProgress';
import { toBuildContext, type BuildContextQuality } from './agent-workspace/build-context';
import { formatSessionWhen } from './agent-workspace/agent-sessions';
import { aw, awFocus, awSerif } from './agent-workspace/tokens';
import { previewMountDecision } from '@/lib/deplai-build/preview-frame';
import { PreviewFrame } from './PreviewFrame';
import { useAgentConversation } from './use-agent-conversation';
import {
  activeSpec,
  conversationStatusLabel,
  hydrationKind,
  latestExecution,
  openClarification,
  showWaitingForAnswers,
  visibleTranscript,
} from '@/lib/deplai-build/conversation-view';
import type { ClarificationRecord, CodeFile, ConversationRecord, ExecutionRecord, MessageRecord } from '@/lib/deplai-build/conversation-types';
import { deriveExecutionPresentation } from '@/lib/deplai-build/execution-progress';

const NO_MESSAGES: MessageRecord[] = [];

export default function AgentChat({ conversationId }: { conversationId?: string }) {
  const router = useRouter();
  const session = useAgentConversation(conversationId);
  const [draft, setDraft] = useState('');
  const [drawer, setDrawer] = useState<AgentDrawer>(null);
  const [openFile, setOpenFile] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [mode, setMode] = useState<AgentMode>('build');
  const [projectName, setProjectName] = useState('DeplAI workspace');
  const [projectId, setProjectId] = useState<string | null>(null);
  const [stickBottom, setStickBottom] = useState(true);
  const [showJump, setShowJump] = useState(false);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [filesOpen, setFilesOpen] = useState<Record<string, boolean>>({});
  const [notesOpen, setNotesOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [userName, setUserName] = useState('You');
  const [userEmail, setUserEmail] = useState('');
  const [userInitials, setUserInitials] = useState('YO');
  const [selectedExecution, setSelectedExecution] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const scrolls = useRef(new Map<string, number>());
  const drawers = useRef(new Map<string, AgentDrawer>());
  const executionMemory = useRef(new Map<string, string>());
  const fileMemory = useRef(new Map<string, string>());

  const workspace = session.workspace;
  const active = workspace && workspace.conversation.id === conversationId ? workspace : null;
  const messages = active?.messages ?? NO_MESSAGES;
  const rows = useMemo(() => visibleTranscript(messages), [messages]);
  const execution = active ? latestExecution(active) : null;
  const shownExecution = active?.executions.find((item) => item.id === selectedExecution) ?? execution;
  const open = active ? openClarification(active) : null;
  const waiting = active ? showWaitingForAnswers(active) : false;
  const presentation = useMemo(() => deriveExecutionPresentation(active), [active]);
  const status = active?.conversation.status ?? 'idle';
  const kind = conversationId
    ? hydrationKind({
      phase: session.load === 'denied' ? 'denied' : session.load === 'error' ? 'error' : session.load === 'ready' ? 'ready' : 'loading',
      messageCount: active?.messages.length ?? 0,
    })
    : session.load === 'ready' ? 'empty' : session.load === 'error' ? 'error' : 'loading';

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const stored = window.localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY);
        setProjectId(stored);
        const [projectsRes, sessionRes] = await Promise.all([
          fetch('/api/projects', { cache: 'no-store' }),
          fetch('/api/auth/session', { cache: 'no-store' }),
        ]);
        if (cancelled) return;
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
          const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() || '').join('');
          setUserInitials(initials || 'YO');
        }
      } catch {
        /* profile chrome is optional */
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!conversationId || session.load !== 'ready' || !active) {
      setDrawer(null);
      return;
    }
    const remembered = drawers.current.get(conversationId);
    if (remembered !== undefined) {
      setDrawer(remembered);
      return;
    }
    const latest = latestExecution(active);
    setDrawer(latest?.status === 'ready' && latest.previewUrl ? 'preview' : null);
  }, [active, conversationId, session.load]);

  useEffect(() => {
    if (!active) return;
    const remembered = executionMemory.current.get(active.conversation.id);
    const latest = latestExecution(active);
    const next = remembered && active.executions.some((item) => item.id === remembered) ? remembered : latest?.id || '';
    setSelectedExecution(next);
    const rememberedFile = fileMemory.current.get(active.conversation.id);
    const files = next ? active.files[next] ?? [] : [];
    setOpenFile(rememberedFile && files.some((file) => file.path === rememberedFile) ? rememberedFile : files[0]?.path || '');
  }, [active]);

  useEffect(() => {
    setDraft('');
    setNotesOpen(false);
    setStickBottom(!(conversationId && scrolls.current.has(conversationId)));
    setShowJump(false);
  }, [conversationId]);

  useEffect(() => {
    setCopied(false);
    setCopyError('');
  }, [openFile, drawer, conversationId]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || session.load !== 'ready') return;
    if (stickBottom) {
      el.scrollTop = el.scrollHeight;
      setShowJump(false);
      return;
    }
    const saved = conversationId ? scrolls.current.get(conversationId) : undefined;
    if (saved != null) el.scrollTop = saved;
  }, [conversationId, messages.length, session.busy, session.load, stickBottom]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el || !conversationId || session.load !== 'ready') return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    scrolls.current.set(conversationId, el.scrollTop);
    setStickBottom(nearBottom);
    if (nearBottom) setShowJump(false);
    else setShowJump(true);
  };

  const scrollToLatest = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    setStickBottom(true);
    setShowJump(false);
  };

  const changeDrawer = (next: AgentDrawer) => {
    setDrawer(next);
    if (conversationId) drawers.current.set(conversationId, next);
  };

  const clearAttachments = (items: ComposerAttachment[]) => {
    for (const item of items) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setAttachments([]);
  };

  const submit = () => {
    if (mode === 'deploy') {
      session.setActionError('Deploy stays a separate confirmation. This conversation builds the product.');
      return;
    }
    if (mode === 'secure') {
      session.setActionError('Security review is a separate workflow. This conversation builds the product.');
      return;
    }
    if (waiting && !session.busy) {
      setStickBottom(true);
      void session.sendAnswers();
      return;
    }
    const text = draft.trim();
    if (text.length < 8 || session.busy) return;
    const pending = attachments;
    const note = pending.length ? `\n\nAttached context (${pending.length}): ${pending.map((item) => item.file.name).join(', ')}` : '';
    setDraft('');
    clearAttachments(pending);
    setStickBottom(true);
    void session.sendRequest(`${text}${note}`).catch((error: unknown) => {
      if (!(error as { persisted?: boolean }).persisted) setDraft(text);
    });
  };

  const filesFor = (item: ExecutionRecord | null): CodeFile[] => {
    if (!active || !item) return [];
    const stored = active.files[item.id] ?? [];
    if (stored.length) return stored;
    const message = messages.find((entry) => entry.kind === 'files' && entry.refId === item.id);
    return (message?.body || '').split('\n').filter(Boolean).map((path) => ({ path, contents: '' }));
  };

  const shownFiles = filesFor(shownExecution);
  const file = shownFiles.find((item) => item.path === openFile) ?? shownFiles[0];
  const latestRequest = [...messages].reverse().find((item) => item.kind === 'request')?.body || '';
  const contextClarification = open || [...(active?.clarifications ?? [])].at(-1) || null;
  const contextExecution = execution;
  const contextError = status === 'blocked' || status === 'paused'
    ? [...messages].reverse().find((item) => item.kind === 'error')?.body || session.actionError
    : session.actionError;
  const buildContext = toBuildContext({
    request: latestRequest,
    phase: status === 'writing' ? 'writing' : status === 'preparing' || waiting ? 'asking' : status === 'done' ? 'done' : 'idle',
    busy: session.busy || status === 'writing' || status === 'preparing',
    error: contextError,
    interview: contextClarification ? { understanding: contextClarification.understanding, questions: contextClarification.questions } : null,
    choices: contextClarification?.choices ?? {},
    custom: contextClarification?.custom ?? {},
    codebase: contextExecution ? {
      note: contextExecution.note,
      decisions: contextExecution.decisions,
      diagnostics: { version: contextExecution.specVersion, buildSpecId: contextExecution.specId, plannerSummary: contextExecution.summary },
      quality: qualityOf(contextExecution.quality),
    } : null,
  });

  const copyShownFile = async () => {
    if (!file?.contents) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(file.contents);
      setCopied(true);
      setCopyError('');
    } catch {
      setCopied(false);
      setCopyError('Copy failed. Select the code and copy it manually.');
    }
  };

  const working = session.busy || status === 'writing' || status === 'preparing';
  const allowSendAnswers = waiting && !working && kind === 'ready';
  const allowAsk = !open && !working && kind !== 'loading' && kind !== 'error' && kind !== 'denied' && draft.trim().length >= 8;
  const spec = active ? activeSpec(active) : null;

  let drawerBody: ReactNode = null;
  let drawerTitle = '';
  if (session.load !== 'ready' || !active) {
    drawerBody = null;
  } else if (drawer === 'info') {
    drawerTitle = 'Project info';
    drawerBody = (
      <div className="space-y-4 p-4 text-[13px]" style={{ color: aw.soft }}>
        <div>
          <p className="text-[11px] uppercase tracking-wide" style={{ color: aw.muted }}>Workspace</p>
          <p className="mt-1 font-medium" style={{ color: aw.text }}>{projectName}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wide" style={{ color: aw.muted }}>Status</p>
          <p className="mt-1 capitalize" style={{ color: aw.text }}>{conversationStatusLabel(status) || 'New'}</p>
        </div>
        {spec ? (
          <div className="space-y-2 border-t pt-3" style={{ borderColor: aw.border }}>
            <p className="text-[11px] uppercase tracking-wide" style={{ color: aw.muted }}>Build identity</p>
            <p className="break-all font-mono text-[11px]" style={{ color: aw.text }}>Spec {spec.specId.slice(0, 8)} · v{spec.version}</p>
            {shownExecution ? <p className="break-all font-mono text-[11px]" style={{ color: aw.soft }}>Execution {shownExecution.id.slice(0, 8)}</p> : null}
            {shownExecution?.previewId ? <p className="break-all font-mono text-[11px]" style={{ color: aw.soft }}>Preview {shownExecution.previewId.slice(0, 8)}</p> : null}
            {active.specs.length > 1 ? (
              <ul className="space-y-1">
                {active.specs.map((item) => (
                  <li key={`${item.specId}-${item.version}`} className="font-mono text-[11px]" style={{ color: aw.soft }}>v{item.version} · {item.specId.slice(0, 8)}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  } else if (drawer === 'code') {
    drawerTitle = 'Code';
    drawerBody = shownFiles.length ? (
      <div className="flex h-full min-h-0 flex-col" style={{ background: aw.codeBg, color: aw.codeText }}>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center gap-1 border-b px-2 pt-2" style={{ borderColor: aw.deep, background: aw.codeBar }}>
            <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
              {shownFiles.map((item) => (
                <button key={item.path} type="button" title={item.path} onClick={() => { setOpenFile(item.path); if (conversationId) fileMemory.current.set(conversationId, item.path); }} className={`max-w-[180px] shrink-0 truncate rounded-t-lg px-3 py-2 text-left font-mono text-[12px] ${awFocus}`} style={{ background: item.path === file?.path ? aw.codeBg : 'transparent', color: item.path === file?.path ? aw.codeText : aw.muted }}>{item.path.split('/').pop()}</button>
              ))}
            </div>
            <button type="button" onClick={() => void copyShownFile()} disabled={!file?.contents} className={`mb-1 ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-medium disabled:opacity-40 ${awFocus}`} style={{ color: aw.codeText }}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="shrink-0 break-all border-b px-4 py-2 font-mono text-[11px] leading-5" style={{ borderColor: aw.deep, color: aw.muted }}>{file?.path || 'No file selected'}</p>
          {copyError ? (
            <div className="shrink-0 px-4 py-2">
              <AgentNoticeCard tone="warning" title="Copy failed" body={copyError} />
            </div>
          ) : null}
          <pre className="min-h-0 min-w-0 flex-1 overflow-auto p-5 font-mono text-[13px] leading-relaxed whitespace-pre" style={{ color: aw.codeText }}>{file?.contents || 'File contents are unavailable.'}</pre>
        </div>
      </div>
    ) : (
      <div className="flex h-full items-center justify-center p-8 text-center text-[13px]" style={{ color: aw.muted }}>Generated files appear here after DeplAI writes the codebase.</div>
    );
  } else if (drawer === 'preview') {
    drawerTitle = 'Preview';
    const previewDecision = shownExecution?.previewUrl
      ? previewMountDecision({ previewUrl: shownExecution.previewUrl, executionId: shownExecution.id })
      : null;
    drawerBody = previewDecision?.mount ? (
      <div className="flex h-full min-h-0 flex-col" style={{ background: aw.bg }}>
        <div className="flex items-center gap-2 border-b px-3 py-2" style={{ borderColor: aw.deep, background: aw.codeBar }}>
          <p className="min-w-0 flex-1 truncate font-mono text-[11px]" style={{ color: aw.codeText }}>{previewDecision.src}</p>
          <a href={previewDecision.src} target="_blank" rel="noreferrer" className={`rounded-md p-1.5 hover:bg-white/10 ${awFocus}`} style={{ color: aw.codeText }} aria-label="Open preview">
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
        <PreviewFrame key={`${shownExecution?.id}:${shownExecution?.previewId || ''}`} title="Live project preview" src={previewDecision.src} className="min-h-0 w-full flex-1 border-0 bg-white" />
      </div>
    ) : shownExecution?.previewUrl ? (
      <div className="flex h-full items-center justify-center p-8 text-center text-[13px]" style={{ color: aw.muted }}>{previewDecision?.reason || 'This preview is not the active execution.'}</div>
    ) : (
      <div className="flex h-full items-center justify-center p-8 text-center text-[13px]" style={{ color: aw.muted }}>Preview opens when a build delivers a URL.</div>
    );
  }

  const conversationItems = useMemo(() => {
    const rows = [...session.conversations];
    if (active && !rows.some((item) => item.id === active.conversation.id)) rows.unshift(active.conversation);
    return rows
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id))
      .map((item) => ({
        id: item.id,
        title: item.title,
        when: whenLabel(item),
        active: item.id === conversationId,
      }));
  }, [active, conversationId, session.conversations]);

  return (
    <AgentWorkspaceShell
      projectName={projectName}
      projectId={projectId}
      drawer={session.load === 'ready' ? drawer : null}
      onDrawer={changeDrawer}
      drawerTitle={drawerTitle}
      drawerBody={drawerBody}
      onNewChat={() => { void session.createNew().catch((error: unknown) => session.setActionError(error instanceof Error ? error.message : 'Unable to create a conversation.')); }}
      onOpenConversation={(id) => {
        if (id !== conversationId) router.push(`/dashboard/agents/${id}`);
      }}
      onDeleteConversation={(id) => session.deleteConversation(id)}
      conversations={conversationItems}
      userName={userName}
      userEmail={userEmail}
      userWorkspace={projectName}
      composer={
        <AgentComposer
          value={draft}
          onChange={setDraft}
          onSubmit={submit}
          onStop={() => { void session.stop(); }}
          disabled={working || kind === 'loading' || kind === 'error' || kind === 'denied'}
          inputDisabled={working || waiting || kind === 'loading' || kind === 'error' || kind === 'denied'}
          canSendOverride={allowSendAnswers || allowAsk}
          working={working}
          mode={mode}
          onModeChange={setMode}
          attachments={attachments}
          onAttachmentsChange={setAttachments}
          placeholder={presentation.composerPlaceholder}
        />
      }
    >
      <div className="relative flex h-full min-h-0 flex-col">
        <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1000px] px-6 pb-8 pt-6 md:px-10 md:pt-10">
            {kind === 'loading' ? <ConversationSkeleton /> : null}
            {kind === 'error' ? (
              <div className="max-w-[480px] pt-8">
                <h1 className="text-[28px] font-medium" style={{ fontFamily: awSerif, color: aw.ink }}>Unable to load conversation</h1>
                <p className="mt-3 text-[14px]" style={{ color: aw.soft }}>{session.hydrationError || 'The conversation could not be loaded.'}</p>
                <button type="button" onClick={session.retry} className={`mt-5 rounded-lg px-3 py-2 text-[12px] font-semibold ${awFocus}`} style={{ background: aw.accent, color: aw.accentInk }}>Retry</button>
              </div>
            ) : null}
            {kind === 'denied' ? (
              <div className="max-w-[480px] pt-8">
                <h1 className="text-[28px] font-medium" style={{ fontFamily: awSerif, color: aw.ink }}>Access denied</h1>
                <p className="mt-3 text-[14px]" style={{ color: aw.soft }}>You do not have access to this conversation.</p>
              </div>
            ) : null}
            {kind === 'empty' ? (
              <div className="max-w-[640px] pt-2 md:pt-4">
                <p className="text-[11px] font-bold uppercase tracking-[0.2em]" style={{ color: aw.eyebrow }}>DeplAI Agent</p>
                <h1 className="mt-4 max-w-[12em] text-[34px] font-medium leading-[1.05] tracking-tight md:text-[44px]" style={{ fontFamily: awSerif, color: aw.ink }}>Describe the product you want to build.</h1>
                <p className="mt-4 max-w-[480px] text-[14px] leading-relaxed" style={{ color: '#717A75' }}>DeplAI asks a few questions, writes the codebase for that product, and opens a preview only after the checks pass.</p>
              </div>
            ) : null}
            {kind === 'ready' && active ? (
              <>
                <div className="mb-14 grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1fr)_280px] lg:gap-14">
                  <div className="order-last lg:order-first">
                    <p className="text-[11px] font-bold uppercase tracking-[0.2em]" style={{ color: aw.eyebrow }}>DeplAI Agent</p>
                    <h1 className="mt-4 text-[32px] font-medium leading-[1.08] tracking-tight md:text-[42px]" style={{ fontFamily: awSerif, color: aw.ink }}>{active.conversation.title}</h1>
                    <p className="mt-4 max-w-[480px] text-[14px] leading-relaxed" style={{ color: '#717A75' }}>{presentation.headline}</p>
                  </div>
                  {buildContext ? (
                    <div className="order-first lg:sticky lg:top-4 lg:order-last lg:self-start">
                      <BuildContextCard model={buildContext} onOpen={() => setNotesOpen(true)} />
                    </div>
                  ) : null}
                </div>
                <div className="flex max-w-[700px] flex-col gap-10">
                  {rows.map((row) => {
                    if (row.type === 'request') {
                      const message = messages.find((item) => item.id === row.id);
                      const text = message?.body || '';
                      const long = text.length > 280;
                      return (
                        <UserBubble key={row.id} initials={userInitials}>
                          <p className={`whitespace-pre-wrap break-words ${long && !expanded[row.id] ? 'max-h-32 overflow-hidden' : ''}`}>{text}</p>
                          {long ? <button type="button" className={`mt-2 text-[12px] ${awFocus}`} style={{ color: aw.muted }} onClick={() => setExpanded((current) => ({ ...current, [row.id]: !current[row.id] }))}>{expanded[row.id] ? 'Show less' : 'Show more'}</button> : null}
                        </UserBubble>
                      );
                    }
                    if (row.type === 'questions') {
                      const clarification = active.clarifications.find((item) => item.id === row.refId);
                      if (!clarification) return null;
                      return <QuestionRound key={row.id} clarification={clarification} waiting={waiting && clarification.id === open?.id} editable={waiting && clarification.id === open?.id} onChange={session.updateAnswers} />;
                    }
                    if (row.type === 'files') {
                      const item = active.executions.find((entry) => entry.id === row.refId);
                      if (!item) return null;
                      return (
                        <FileRound
                          key={row.id}
                          execution={item}
                          files={filesFor(item)}
                          expanded={Boolean(filesOpen[item.id])}
                          onToggle={() => setFilesOpen((current) => ({ ...current, [item.id]: !current[item.id] }))}
                          onOpen={(path) => {
                            setSelectedExecution(item.id);
                            executionMemory.current.set(active.conversation.id, item.id);
                            setOpenFile(path);
                            fileMemory.current.set(active.conversation.id, path);
                            changeDrawer('code');
                          }}
                          onPreview={() => {
                            setSelectedExecution(item.id);
                            executionMemory.current.set(active.conversation.id, item.id);
                            changeDrawer('preview');
                          }}
                          onCode={() => {
                            setSelectedExecution(item.id);
                            executionMemory.current.set(active.conversation.id, item.id);
                            changeDrawer('code');
                          }}
                          onNew={() => { void session.createNew().catch((error: unknown) => session.setActionError(error instanceof Error ? error.message : 'Unable to create a conversation.')); }}
                        />
                      );
                    }
                    if (row.type === 'error') {
                      const message = messages.find((item) => item.id === row.id);
                      const text = message?.body || 'The build stopped.';
                      return <AgentErrorCard key={row.id} title={/paused/i.test(text) ? 'Build paused' : /stopped/i.test(text) ? 'Stopped' : 'Blocked'} body={text.split('\n')[0].slice(0, 280)} detail={text.includes('\n') ? text : undefined} />;
                    }
                    if (row.type === 'notice') {
                      const message = messages.find((item) => item.id === row.id);
                      const text = message?.body || 'Notice';
                      return <AgentNoticeCard key={row.id} tone="info" title="Notice" body={text.split('\n')[0].slice(0, 280)} detail={text.includes('\n') ? text : undefined} />;
                    }
                    const message = messages.find((item) => item.id === row.id);
                    if (!message?.body) return null;
                    return <AgentNoticeCard key={row.id} tone="info" title="DeplAI" body={message.body.split('\n')[0].slice(0, 280)} detail={message.body.includes('\n') ? message.body : undefined} />;
                  })}
                  {session.pending && !messages.some((item) => item.kind === 'request' && item.body === session.pending) ? (
                    <UserBubble initials={userInitials}><p className="whitespace-pre-wrap break-words">{session.pending}</p></UserBubble>
                  ) : null}
                  {presentation.showBlock ? <BuildProgress presentation={presentation} /> : null}
                  {session.actionError && !messages.some((item) => item.kind === 'error' && item.body === session.actionError) ? <AgentErrorCard title="Needs attention" body={session.actionError.slice(0, 280)} /> : null}
                  <div ref={bottom} />
                </div>
              </>
            ) : null}
          </div>
        </div>
        {showJump && kind === 'ready' ? <JumpToLatest onClick={scrollToLatest} /> : null}
        {notesOpen && buildContext ? <BuildContextDialog model={buildContext} onClose={() => setNotesOpen(false)} /> : null}
      </div>
    </AgentWorkspaceShell>
  );
}

function QuestionRound({ clarification, waiting, editable, onChange }: { clarification: ClarificationRecord; waiting: boolean; editable: boolean; onChange: (choices: Record<string, string>, custom: Record<string, string>) => void }) {
  return (
    <AgentTurn>
      <p className="text-[10px] font-bold uppercase tracking-[0.16em]" style={{ color: aw.muted }}>Understanding</p>
      <p className="mt-2 max-w-[68ch] text-[13px] leading-relaxed" style={{ color: aw.soft }}>{clarification.understanding}</p>
      {waiting && clarification.questions.length > 0 ? <p className="mt-3 text-[12px]" style={{ color: aw.muted }}>Waiting for answers. Send when these are right.</p> : null}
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
    </AgentTurn>
  );
}

function FileRound({ execution, files, expanded, onToggle, onOpen, onPreview, onCode, onNew }: {
  execution: ExecutionRecord;
  files: CodeFile[];
  expanded: boolean;
  onToggle: () => void;
  onOpen: (path: string) => void;
  onPreview: () => void;
  onCode: () => void;
  onNew: () => void;
}) {
  const ready = execution.status === 'ready' && Boolean(execution.previewUrl);
  const visible = expanded ? files : files.slice(0, 8);
  return (
    <AgentTurn>
      <p className="max-w-[68ch]">{execution.note}</p>
      <div className="mt-4 space-y-2">
        {visible.map((item) => (
          <button key={item.path} type="button" className={`block w-full text-left ${awFocus}`} onClick={() => onOpen(item.path)}>
            <FileActivity verb="Created" path={item.path} lines={item.contents ? item.contents.split('\n').length : 0} />
          </button>
        ))}
        {files.length > 8 ? (
          <button type="button" className={`text-[12px] font-medium ${awFocus}`} style={{ color: aw.muted }} onClick={onToggle}>{expanded ? 'Show fewer files' : `Show ${files.length - 8} more files`}</button>
        ) : null}
        {ready ? (
          <AgentCompletion
            title="Ready to review"
            points={['Intent matches the request', 'Requirements are covered', 'Visual structure was reviewed', 'Preview belongs to this build', 'Runtime structure was checked', 'Deploy stays a separate confirmation']}
            actions={
              <>
                <button type="button" onClick={onPreview} className={`rounded-lg px-3 py-2 text-[12px] font-semibold ${awFocus}`} style={{ background: aw.accent, color: aw.accentInk }}>Preview</button>
                <button type="button" onClick={onCode} className={`rounded-lg border px-3 py-2 text-[12px] font-medium ${awFocus}`} style={{ borderColor: aw.border, color: aw.soft, background: aw.raised }}>View changes</button>
                <button type="button" onClick={onNew} className={`rounded-lg border px-3 py-2 text-[12px] font-medium ${awFocus}`} style={{ borderColor: aw.border, color: aw.soft, background: aw.raised }}>New conversation</button>
              </>
            }
          />
        ) : (
          <AgentWarningCard
            title={execution.status === 'ready' ? 'Not ready to review' : 'Build recorded'}
            body={execution.status === 'ready' ? 'Files were returned, but the quality checks for this build have not all passed.' : 'This build did not reach a reviewable preview.'}
            actions={<button type="button" onClick={onCode} className={`rounded-lg border px-3 py-2 text-[12px] font-medium ${awFocus}`} style={{ borderColor: aw.border, color: aw.soft, background: aw.raised }}>View changes</button>}
          />
        )}
      </div>
    </AgentTurn>
  );
}

function ConversationSkeleton() {
  return (
    <div role="status" aria-label="Loading conversation" className="max-w-[640px] space-y-4 pt-6">
      <div className="h-3 w-24 rounded" style={{ background: aw.border }} />
      <div className="h-10 w-4/5 rounded" style={{ background: aw.border }} />
      <div className="h-24 rounded-2xl" style={{ background: aw.surface }} />
      <div className="h-40 rounded-2xl" style={{ background: aw.surface }} />
    </div>
  );
}

function whenLabel(item: ConversationRecord) {
  const parsed = Date.parse(item.updatedAt);
  const when = Number.isFinite(parsed) ? formatSessionWhen(parsed) : 'Just now';
  const label = conversationStatusLabel(item.status);
  return label ? `${when} · ${label}` : when;
}

function qualityOf(value: Record<string, boolean> | null): BuildContextQuality | undefined {
  if (!value) return undefined;
  return value as BuildContextQuality;
}
