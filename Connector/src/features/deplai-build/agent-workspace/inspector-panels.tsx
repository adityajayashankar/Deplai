'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  Folder,
  FolderOpen,
  GitCompare,
  Lock,
  Monitor,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Smartphone,
  Tablet,
} from 'lucide-react';
import type { ExecutionRecord } from '@/lib/deplai-build/conversation-types';
import type { AgentRuntimeView } from '@/lib/deplai-build/runtime-view';
import { PreviewFrame } from '../PreviewFrame';
import {
  checkTotals,
  fileTree,
  formatClock,
  formatMs,
  humanize,
  planTask,
  taskArea,
  type ApiEndpoint,
  type CheckGroup,
  type CheckRow,
  type ContextChip,
  type DatabaseTable,
  type FileNode,
  type FileSet,
  type LogCategory,
  type LogEntry,
  type PreviewView,
} from './workspace-model';
import { useRevisionFile } from '../use-execution-revision';
import { Skeleton, StatusBadge, StatusIcon, STATUS_TONE } from './status';
import { aw, awFocus } from './tokens';

const MonacoCode = dynamic(() => import('./MonacoCode'), {
  ssr: false,
  loading: () => <p className="p-5 text-[12.5px]" style={{ color: aw.codeText }}>Loading editor…</p>,
});

const toolButton = `inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40 ${awFocus}`;

export function PanelEmpty({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-8 py-10 text-center">
      <p className="text-[14px] font-semibold" style={{ color: aw.ink }}>{title}</p>
      <p className="mt-1.5 max-w-[42ch] text-[12.5px] leading-relaxed" style={{ color: aw.soft }}>{body}</p>
      {children ? <div className="mt-4">{children}</div> : null}
    </div>
  );
}

function Banner({ kind, children }: { kind: 'warning' | 'info' | 'failed'; children: ReactNode }) {
  const tone = kind === 'info' ? STATUS_TONE.running : STATUS_TONE[kind];
  return (
    <div className="shrink-0 border-b px-4 py-2 text-[12px] leading-relaxed" style={{ background: tone.bg, borderColor: tone.border, color: aw.ink }}>
      {children}
    </div>
  );
}

function useCopy() {
  const [copied, setCopied] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(''), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = async (key: string, text: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      setFailed(false);
      setCopied(key);
    } catch {
      setFailed(true);
    }
  };
  return { copied, failed, copy };
}

// ---------------------------------------------------------------- preview

type Viewport = 'desktop' | 'tablet' | 'mobile';
const VIEWPORT_WIDTH: Record<Viewport, string> = { desktop: '100%', tablet: '768px', mobile: '390px' };

export function PreviewPanel({
  execution,
  view,
  runtime,
  runtimeError,
  onRefreshRuntime,
}: {
  execution: ExecutionRecord | null;
  view: PreviewView;
  runtime: AgentRuntimeView | null;
  runtimeError: string;
  onRefreshRuntime: () => void;
}) {
  const [viewport, setViewport] = useState<Viewport>('desktop');
  const [reloads, setReloads] = useState(0);
  const src = view.src;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2" style={{ borderColor: aw.hairline }}>
        <StatusBadge kind={view.kind} label={view.label} compact />
        {src ? (
          <div className="flex items-center rounded-lg border p-0.5" style={{ borderColor: aw.border }} role="group" aria-label="Preview viewport">
            {([['desktop', Monitor], ['tablet', Tablet], ['mobile', Smartphone]] as const).map(([id, Icon]) => (
              <button key={id} type="button" onClick={() => setViewport(id)} aria-pressed={viewport === id} aria-label={`${humanize(id)} viewport`} title={`${humanize(id)} viewport`} className={`inline-flex h-6 w-7 items-center justify-center rounded-md ${awFocus}`} style={{ background: viewport === id ? aw.active : 'transparent', color: viewport === id ? aw.ink : aw.muted }}>
                <Icon className="h-3.5 w-3.5" aria-hidden />
              </button>
            ))}
          </div>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <button type="button" className={toolButton} style={{ color: aw.soft }} onClick={() => { setReloads((value) => value + 1); onRefreshRuntime(); }} disabled={!execution}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Refresh
          </button>
          {src ? (
            <a href={src} target="_blank" rel="noreferrer noopener" className={toolButton} style={{ color: aw.soft }}>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden /> Open
            </a>
          ) : null}
        </div>
      </div>
      {view.kind === 'stale' ? <Banner kind="warning">{view.detail}</Banner> : null}
      {runtimeError ? <Banner kind="warning">Runtime status could not be read: {runtimeError}</Banner> : null}
      {src && execution ? (
        <div className="min-h-0 flex-1 overflow-auto p-3" style={{ background: aw.sidebar }}>
          <div className="mx-auto h-full min-h-[420px] overflow-hidden rounded-lg border bg-white" style={{ width: VIEWPORT_WIDTH[viewport], maxWidth: '100%', borderColor: aw.border }}>
            <PreviewFrame key={`${execution.id}:${execution.previewId ?? ''}:${reloads}`} title={`Preview of build for ${execution.specVersion ? `spec v${execution.specVersion}` : 'this conversation'}`} src={src} className="h-full w-full border-0 bg-white" />
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <PanelEmpty title={view.label} body={view.detail} />
          {runtime ? <RuntimeStages runtime={runtime} /> : null}
        </div>
      )}
    </div>
  );
}

function RuntimeStages({ runtime }: { runtime: AgentRuntimeView }) {
  return (
    <div className="mx-4 mb-6 rounded-xl border" style={{ borderColor: aw.border, background: aw.surface }}>
      <p className="border-b px-3 py-2 text-[10.5px] font-bold uppercase tracking-[0.14em]" style={{ borderColor: aw.hairline, color: aw.muted }}>Preview runtime</p>
      <ul className="divide-y" style={{ borderColor: aw.hairline }}>
        {runtime.services.map((service) => (
          <li key={service.id} className="flex items-center gap-2 px-3 py-1.5 text-[12px]">
            <StatusIcon kind={service.status === 'healthy' ? 'success' : service.status === 'failed' || service.status === 'unhealthy' ? 'failed' : service.status === 'starting' ? 'running' : 'pending'} className="h-3 w-3" />
            <span style={{ color: aw.ink }}>{humanize(service.id)}</span>
            <span className="ml-auto" style={{ color: aw.muted }}>{humanize(service.status)}</span>
          </li>
        ))}
        {runtime.stages.map((stage) => (
          <li key={`${stage.stage}:${stage.at}`} className="flex items-center gap-2 px-3 py-1.5 text-[12px]">
            <span className="font-mono text-[11px]" style={{ color: aw.muted }}>{formatClock(stage.at)}</span>
            <span style={{ color: aw.soft }}>{stage.stage}</span>
          </li>
        ))}
      </ul>
      {runtime.failure ? <p className="border-t px-3 py-2 text-[12px]" style={{ borderColor: aw.hairline, color: aw.danger }}>{runtime.failure.code}: {runtime.failure.message}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------- files

export function FilesPanel({ conversationId, executionId, set, selected, onSelect: setSelected, onAttach }: { conversationId: string; executionId: string; set: FileSet; selected: string; onSelect: (path: string) => void; onAttach: (chip: ContextChip) => void }) {
  const [query, setQuery] = useState('');
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const { copied, failed, copy } = useCopy();
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? set.files.filter((file) => file.path.toLowerCase().includes(needle)) : set.files;
  }, [query, set.files]);
  const tree = useMemo(() => fileTree(filtered), [filtered]);
  const file = set.files.find((item) => item.path === selected) ?? filtered.find((item) => !item.generated) ?? filtered[0] ?? null;
  const [diff, setDiff] = useState(false);
  const loaded = useRevisionFile(conversationId, executionId, set.retained ? set.revisionId : null, set.retained ? file?.path ?? null : null);
  const binary = Boolean(loaded.file?.binary);
  const contents = binary ? null : loaded.file?.contents ?? null;
  const canDiff = Boolean(set.retained && set.source === 'revision' && set.baseline && file?.change === 'changed' && !binary);
  const showDiff = diff && canDiff;
  const original = useRevisionFile(conversationId, executionId, showDiff ? set.revisionId : null, showDiff ? file?.path ?? null : null, true);
  const changed = set.files.filter((item) => item.change === 'new' || item.change === 'changed').length;

  if (set.source === 'loading') {
    return (
      <div className="space-y-2 p-4" role="status" aria-label="Loading this build's files">
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-1/3" />
      </div>
    );
  }

  if (!set.files.length) {
    return <PanelEmpty title="No files for this build" body={set.error ? `The stored source could not be loaded: ${set.error}` : 'Files appear here after the build writes them. A build that stopped before writing code has no stored revision.'} />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!set.retained ? (
        <Banner kind="info">
          {set.error ? `The stored source could not be loaded: ${set.error}. ` : 'No source revision was stored for this build (it ran before revisions were recorded). '}
          These are the paths the agents changed; file contents are unavailable.
        </Banner>
      ) : set.source === 'legacy' ? (
        <Banner kind="info">This build ran before revisions were recorded. Files come from its retained workspace copy.</Banner>
      ) : null}
      <div className="grid min-h-0 flex-1 grid-rows-[minmax(140px,38%)_1fr] @xl:grid-cols-[minmax(180px,34%)_1fr] @xl:grid-rows-1">
        <div className="flex min-h-0 flex-col border-b @xl:border-b-0 @xl:border-r" style={{ borderColor: aw.hairline }}>
          <div className="shrink-0 px-2.5 pb-1.5 pt-2.5">
            <label className="relative block">
              <span className="sr-only">Filter files</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: aw.muted }} aria-hidden />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter files" className={`w-full rounded-md border py-1.5 pl-8 pr-2 text-[12px] outline-none placeholder:text-[#8B948E] ${awFocus}`} style={{ borderColor: aw.border, background: aw.raised, color: aw.text }} />
            </label>
            <div className="mt-1.5 flex items-start gap-2 px-0.5">
              <p className="min-w-0 flex-1 text-[11px]" style={{ color: aw.muted }}>{set.files.length} files{changed && set.baseline ? ` · ${changed} new or changed since ${set.baseline}` : ''} · read-only</p>
              {set.retained && set.source === 'revision' && set.revisionId ? (
                <a
                  href={`/api/build/conversations/${conversationId}/executions/${executionId}/download?revision=${set.revisionId}`}
                  download
                  className={`inline-flex shrink-0 items-center gap-1 text-[11px] font-medium underline-offset-2 hover:underline ${awFocus}`}
                  style={{ color: aw.accent }}
                  title="Download every file of this revision as a zip"
                >
                  <Download className="h-3 w-3" aria-hidden /> Download code
                </a>
              ) : null}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2" role="tree" aria-label="Files">
            {tree.length ? tree.map((node) => (
              <TreeNode key={node.path} node={node} depth={0} selected={file?.path ?? ''} closed={closed} onToggle={(path) => setClosed((current) => ({ ...current, [path]: !current[path] }))} onSelect={setSelected} />
            )) : <p className="px-2 py-3 text-[12px]" style={{ color: aw.muted }}>No files match “{query}”.</p>}
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-col" style={{ background: aw.codeBg }}>
          {file ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5" style={{ borderColor: aw.deep, background: aw.codeBar }}>
                <p className="min-w-0 flex-1 truncate font-mono text-[11.5px]" style={{ color: aw.codeText }} title={file.path}>{file.path}</p>
                {file.generated ? <span className="rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide" style={{ background: '#3B4A55', color: '#F2F0E6' }} title="Written by Deplai (contracts and metadata), not by a specialist">generated</span> : null}
                {file.change && file.change !== 'unchanged' ? <span className="rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide" style={{ background: file.change === 'new' ? '#2F5A43' : '#5B4A2B', color: '#F2F0E6' }}>{file.change === 'changed' ? 'modified' : file.change}</span> : null}
                {contents != null ? <span className="text-[11px]" style={{ color: aw.muted }}>{contents.split('\n').length} lines</span> : null}
                {canDiff ? (
                  <button type="button" className={toolButton} style={{ color: aw.codeText, background: showDiff ? 'rgba(255,255,255,0.08)' : undefined }} aria-pressed={showDiff} title={`Compare with ${set.baseline}`} onClick={() => setDiff((value) => !value)}>
                    <GitCompare className="h-3.5 w-3.5" aria-hidden /> Diff
                  </button>
                ) : null}
                <button type="button" className={toolButton} style={{ color: aw.codeText }} onClick={() => onAttach({ id: `file:${file.path}`, kind: 'file', label: file.path.split('/').pop() || file.path, text: `File: ${file.path}` })}>
                  <Plus className="h-3.5 w-3.5" aria-hidden /> Context
                </button>
                <button type="button" className={toolButton} style={{ color: aw.codeText }} disabled={contents == null} onClick={() => void copy(file.path, contents ?? '')}>
                  {copied === file.path ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                  {copied === file.path ? 'Copied' : 'Copy'}
                </button>
              </div>
              {failed ? <p className="shrink-0 px-3 py-1.5 text-[11.5px]" style={{ color: '#E8C9A0' }}>Copy failed. Select the code and copy it manually.</p> : null}
              {showDiff && original.load === 'ready' ? <p className="shrink-0 px-3 py-1 text-[11px]" style={{ color: aw.muted, background: aw.codeBar }}>{original.file ? `Changes since ${set.baseline}` : `Not present in ${set.baseline}`}</p> : null}
              {contents != null ? (
                <div className="min-h-0 flex-1">
                  <MonacoCode key={`${set.revisionId}:${file.path}:${showDiff ? 'diff' : 'code'}`} path={file.path} contents={contents} original={showDiff && original.load === 'ready' ? original.file?.contents ?? '' : null} />
                </div>
              ) : (
                <p className="p-5 text-[12.5px]" style={{ color: aw.codeText }}>
                  {binary ? `Binary file (${formatBytes(loaded.file?.size ?? 0)}). It is stored byte-for-byte; use Download code to get it.` : !set.retained ? 'File contents were not stored for this build.' : loaded.load === 'loading' ? 'Loading…' : loaded.load === 'error' ? `This file could not be loaded: ${loaded.error}` : 'This file is not in the selected revision.'}
                </p>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function TreeNode({ node, depth, selected, closed, onToggle, onSelect }: { node: FileNode; depth: number; selected: string; closed: Record<string, boolean>; onToggle: (path: string) => void; onSelect: (path: string) => void }) {
  const folder = node.children.length > 0;
  const open = folder && !closed[node.path];
  const active = node.file?.path === selected;
  return (
    <div role="treeitem" aria-expanded={folder ? open : undefined} aria-selected={active || undefined}>
      <button
        type="button"
        onClick={() => (folder ? onToggle(node.path) : onSelect(node.path))}
        className={`flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[12px] ${awFocus}`}
        style={{ paddingLeft: 6 + depth * 12, background: active ? aw.active : 'transparent', color: active ? aw.ink : aw.soft }}
        title={node.path}
      >
        {folder ? (open ? <FolderOpen className="h-3.5 w-3.5 shrink-0" style={{ color: aw.eyebrow }} aria-hidden /> : <Folder className="h-3.5 w-3.5 shrink-0" style={{ color: aw.eyebrow }} aria-hidden />) : <FileCode2 className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} aria-hidden />}
        <span className="min-w-0 truncate font-mono text-[11.5px]">{node.name}</span>
        {node.file?.change === 'new' || node.file?.change === 'changed' ? (
          <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: node.file.change === 'new' ? aw.ok : aw.warn }} title={node.file.change === 'new' ? 'New file' : 'Changed file'} />
        ) : null}
      </button>
      {open ? node.children.map((child) => <TreeNode key={child.path} node={child} depth={depth + 1} selected={selected} closed={closed} onToggle={onToggle} onSelect={onSelect} />) : null}
    </div>
  );
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------- logs

const CATEGORIES: Array<{ id: LogCategory | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'agent', label: 'Agent' },
  { id: 'database', label: 'Database' },
  { id: 'backend', label: 'Backend' },
  { id: 'auth', label: 'Auth' },
  { id: 'frontend', label: 'Frontend' },
  { id: 'runtime', label: 'Runtime' },
];

export function LogsPanel({ entries, live }: { entries: LogEntry[]; live: boolean }) {
  const [category, setCategory] = useState<LogCategory | 'all'>('all');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const { copied, failed, copy } = useCopy();
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of entries) map.set(entry.category, (map.get(entry.category) ?? 0) + 1);
    return map;
  }, [entries]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => (category === 'all' || entry.category === category)
      && (!errorsOnly || entry.level === 'error' || entry.level === 'warn')
      && (!needle || entry.text.toLowerCase().includes(needle) || entry.source.toLowerCase().includes(needle)));
  }, [category, entries, errorsOnly, query]);
  const filtered = category !== 'all' || errorsOnly || query.trim() !== '';

  useEffect(() => {
    const el = scroller.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [follow, visible.length]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (!atBottom && follow) setFollow(false);
    if (atBottom && !follow && live) setFollow(true);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b px-3 py-2" style={{ borderColor: aw.hairline }}>
        <div className="flex gap-1 overflow-x-auto pb-0.5" role="group" aria-label="Log category">
          {CATEGORIES.map((item) => {
            const count = item.id === 'all' ? entries.length : counts.get(item.id) ?? 0;
            const active = category === item.id;
            return (
              <button key={item.id} type="button" onClick={() => setCategory(item.id)} aria-pressed={active} disabled={item.id !== 'all' && count === 0} className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium disabled:opacity-40 ${awFocus}`} style={{ borderColor: active ? aw.mintBorder : aw.border, background: active ? aw.active : aw.raised, color: active ? aw.ink : aw.soft }}>
                {item.label} <span style={{ color: aw.muted }}>{count}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative min-w-[140px] flex-1">
            <span className="sr-only">Search logs</span>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: aw.muted }} aria-hidden />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search logs" className={`w-full rounded-md border py-1 pl-8 pr-2 text-[12px] outline-none placeholder:text-[#8B948E] ${awFocus}`} style={{ borderColor: aw.border, background: aw.raised, color: aw.text }} />
          </label>
          <label className="inline-flex items-center gap-1.5 text-[11.5px]" style={{ color: aw.soft }}>
            <input type="checkbox" checked={errorsOnly} onChange={(event) => setErrorsOnly(event.target.checked)} className="accent-[#2A4235]" />
            Errors and warnings
          </label>
          <button type="button" className={toolButton} style={{ color: aw.soft }} onClick={() => setFollow((value) => !value)} aria-pressed={follow}>
            {follow ? <Pause className="h-3.5 w-3.5" aria-hidden /> : <Play className="h-3.5 w-3.5" aria-hidden />}
            {follow ? 'Pause' : 'Follow'}
          </button>
          <button type="button" className={toolButton} style={{ color: aw.soft }} disabled={!visible.length} onClick={() => void copy('logs', visible.map((entry) => `${entry.at} [${entry.source}] ${entry.text}`).join('\n'))}>
            {copied === 'logs' ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
            {copied === 'logs' ? 'Copied' : 'Copy'}
          </button>
          {filtered ? <button type="button" className={toolButton} style={{ color: aw.accent }} onClick={() => { setCategory('all'); setErrorsOnly(false); setQuery(''); }}>Clear filters</button> : null}
        </div>
        {failed ? <p className="text-[11.5px]" style={{ color: aw.danger }}>Copy failed. Select the lines and copy them manually.</p> : null}
      </div>
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-auto" style={{ background: aw.codeBg }} role="log" aria-live={live && follow ? 'polite' : 'off'} aria-label="Build log">
        {visible.length ? (
          <ol className="py-2 font-mono text-[11.5px] leading-[1.6]">
            {visible.map((entry) => (
              <li key={entry.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 px-3 py-[1px] @md:grid-cols-[4.5rem_7rem_minmax(0,1fr)]">
                <span style={{ color: '#6F8579' }}>{formatClock(entry.at)}</span>
                <span className="hidden truncate @md:block" style={{ color: '#9FB3A8' }} title={entry.source}>{entry.source}</span>
                <span className="whitespace-pre-wrap break-words" style={{ color: entry.level === 'info' ? aw.codeText : entry.level === 'success' ? '#9BD1AE' : entry.level === 'warn' ? '#E3C27F' : '#F0A197' }}>
                  <span className="@md:hidden" style={{ color: '#9FB3A8' }}>{entry.source} · </span>{entry.text}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="p-5 text-[12.5px]" style={{ color: aw.codeText }}>{entries.length ? 'No log lines match these filters.' : 'No log entries were recorded for this build yet.'}</p>
        )}
      </div>
      <p className="shrink-0 border-t px-3 py-1.5 text-[10.5px]" style={{ borderColor: aw.hairline, color: aw.muted }}>
        Assembled from recorded build events, verification runs, and preview runtime output. Model reasoning is not recorded.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- checks

export function ChecksPanel({
  execution,
  groups,
  focusTask,
  onFocusTask,
  onOpenFile,
  runtimeNote,
}: {
  execution: ExecutionRecord | null;
  groups: CheckGroup[];
  focusTask: string | null;
  onFocusTask: (taskId: string | null) => void;
  onOpenFile: (path: string) => void;
  runtimeNote: string | null;
}) {
  const totals = checkTotals(groups);
  const focusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusTask) focusRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focusTask]);
  if (!execution) return <PanelEmpty title="No build selected" body="Checks appear once a build starts." />;
  const task = focusTask ? execution.progress?.tasks.find((item) => item.id === focusTask) ?? null : null;
  const trace = focusTask ? [...(execution.diagnostics?.agentTraces ?? [])].reverse().find((item) => item.taskId === focusTask) ?? null : null;
  return (
    <div className="h-full min-h-0 overflow-auto">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2.5 text-[12px]" style={{ borderColor: aw.hairline }}>
        <span className="font-semibold" style={{ color: aw.ink }}>{totals.total ? `${totals.passed} of ${totals.total} checks passed` : 'No checks recorded yet'}</span>
        {totals.failed ? <span style={{ color: aw.danger }}>{totals.failed} failed</span> : null}
        {totals.running ? <span style={{ color: aw.info }}>{totals.running} running</span> : null}
      </div>
      {runtimeNote ? <p className="border-b px-4 py-2 text-[11.5px]" style={{ borderColor: aw.hairline, color: aw.muted }}>{runtimeNote}</p> : null}
      {focusTask && (task || trace) ? (
        <div ref={focusRef} className="m-3 rounded-xl border" style={{ borderColor: aw.mintBorder, background: aw.raised }}>
          <div className="flex items-center gap-2 border-b px-3 py-2" style={{ borderColor: aw.hairline }}>
            {task ? <StatusIcon kind={planTask(execution, task).kind} /> : null}
            <p className="text-[13px] font-semibold" style={{ color: aw.ink }}>{taskArea(task ?? { id: focusTask, specialist: trace?.specialist })}</p>
            <button type="button" className={`ml-auto text-[11.5px] ${awFocus}`} style={{ color: aw.accent }} onClick={() => onFocusTask(null)}>Show all</button>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 px-3 py-2.5 text-[12px]">
            {task?.title ? <Detail label="Task" value={task.title} /> : null}
            {trace ? <Detail label="Specialist" value={humanize(trace.specialist)} /> : null}
            {trace ? <Detail label="Outcome" value={`${humanize(trace.status)}${trace.code ? ` · ${trace.code}` : ''}`} /> : null}
            {task?.target ? <Detail label="Working in" value={task.target} mono /> : null}
            {trace ? <Detail label="Effort" value={`${trace.modelCalls} model turns · ${trace.toolCallsUsed}/${trace.toolBudget} tool calls · ${formatMs(trace.durationMs)}`} /> : null}
            {trace && trace.completionRejections ? <Detail label="Rejected completions" value={String(trace.completionRejections)} /> : null}
          </dl>
          {trace?.filesChanged.length ? (
            <div className="border-t px-3 py-2" style={{ borderColor: aw.hairline }}>
              <p className="mb-1 text-[10.5px] font-bold uppercase tracking-[0.14em]" style={{ color: aw.muted }}>Files changed</p>
              <ul className="space-y-0.5">
                {trace.filesChanged.map((path) => (
                  <li key={path}>
                    <button type="button" className={`break-all text-left font-mono text-[11.5px] underline-offset-2 hover:underline ${awFocus}`} style={{ color: aw.accent }} onClick={() => onOpenFile(path)}>{path}</button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="space-y-2 p-3">
        {groups.map((group) => <CheckGroupView key={group.id} group={group} focused={group.taskId === focusTask} onFocus={group.taskId ? () => onFocusTask(group.taskId) : undefined} />)}
        {!groups.length ? <PanelEmpty title="No checks yet" body="Verification results appear as each task finishes." /> : null}
      </div>
    </div>
  );
}

function Detail({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <>
      <dt style={{ color: aw.muted }}>{label}</dt>
      <dd className={`min-w-0 break-words ${mono ? 'font-mono text-[11.5px]' : ''}`} style={{ color: aw.ink }}>{value}</dd>
    </>
  );
}

function CheckGroupView({ group, focused, onFocus }: { group: CheckGroup; focused: boolean; onFocus?: () => void }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? (focused || group.kind === 'failed' || group.kind === 'running');
  const passed = group.rows.filter((row) => row.kind === 'success').length;
  return (
    <section className="overflow-hidden rounded-xl border" style={{ borderColor: focused ? aw.mintBorder : group.kind === 'failed' ? STATUS_TONE.failed.border : aw.border, background: aw.surface }}>
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={() => setOpen(!expanded)} aria-expanded={expanded} className={`flex min-w-0 flex-1 items-center gap-2 text-left ${awFocus}`}>
          {expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} aria-hidden /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} aria-hidden />}
          <StatusIcon kind={group.kind} />
          <span className="min-w-0 truncate text-[12.5px] font-semibold" style={{ color: aw.ink }}>{group.title}</span>
          <span className="shrink-0 text-[11px]" style={{ color: aw.muted }}>{group.rows.length ? `${passed}/${group.rows.length}` : ''}</span>
          {group.carriedFrom ? <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide" style={{ color: aw.eyebrow }}>Reused</span> : null}
          {group.revisionId ? <span className="hidden shrink-0 font-mono text-[10.5px] @md:inline" style={{ color: aw.muted }} title={`Verified revision ${group.revisionId}`}>rev {group.revisionId.slice(0, 7)}</span> : null}
        </button>
        {onFocus && !focused ? <button type="button" onClick={onFocus} className={`shrink-0 text-[11px] ${awFocus}`} style={{ color: aw.accent }}>Task details</button> : null}
      </div>
      {expanded ? (
        <div className="border-t" style={{ borderColor: aw.hairline }}>
          {group.rows.length && group.note ? <p className="border-b px-3 py-1.5 text-[11.5px]" style={{ borderColor: aw.hairline, color: aw.muted }}>{group.note}</p> : null}
          {group.rows.length ? (
            <ul>
              {group.rows.map((row) => <CheckRowView key={row.id} row={row} />)}
            </ul>
          ) : <p className="px-3 py-2 text-[12px]" style={{ color: aw.muted }}>{group.note}</p>}
          {group.epochs?.length ? (
            <div className="border-t px-3 py-2" style={{ borderColor: aw.hairline }}>
              <p className="mb-1 text-[10.5px] font-bold uppercase tracking-[0.14em]" style={{ color: aw.muted }}>Repair attempts</p>
              <ol className="space-y-0.5 text-[11.5px]" style={{ color: aw.soft }}>
                {group.epochs.map((epoch, index) => (
                  <li key={epoch.id}>
                    Attempt {index + 1} after failed check {epoch.sourceVerificationId}: {epoch.modelTurns} model turn{epoch.modelTurns === 1 ? '' : 's'}
                    {epoch.filesChanged.length ? `, changed ${epoch.filesChanged.join(', ')}` : ', no files changed'}
                    {epoch.closed ? '' : ' (still open)'}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function CheckRowView({ row }: { row: CheckRow }) {
  const [open, setOpen] = useState(row.kind === 'failed');
  const counts = row.counts;
  const facts = [
    counts ? `${counts.passed} passed${counts.failed ? `, ${counts.failed} failed` : ''}${counts.errors ? `, ${counts.errors} errors` : ''}${counts.skipped ? `, ${counts.skipped} skipped` : ''}` : null,
    row.exitCode != null ? `exit ${row.exitCode}` : null,
    row.durationMs != null ? formatMs(row.durationMs) : null,
    row.skipReason,
  ].filter(Boolean).join(' · ');
  const hasOutput = Boolean(row.summary.trim()) || row.command !== row.label;
  return (
    <li className="border-b last:border-b-0" style={{ borderColor: aw.hairline }}>
      <button type="button" disabled={!hasOutput} onClick={() => setOpen((value) => !value)} aria-expanded={hasOutput ? open : undefined} className={`flex w-full items-center gap-2 px-3 py-1.5 text-left disabled:cursor-default ${awFocus}`}>
        <StatusIcon kind={row.kind} className="h-3 w-3" />
        <span className="min-w-0 truncate text-[12px]" style={{ color: aw.ink }}>{row.label}</span>
        <span className="ml-auto shrink-0 text-[11px]" style={{ color: row.kind === 'failed' ? aw.danger : aw.muted }}>{facts || (row.state === 'pending' ? 'Not run' : humanize(row.state))}</span>
      </button>
      {open && hasOutput ? (
        <div className="px-3 pb-2">
          <p className="mb-1 break-all font-mono text-[10.5px]" style={{ color: aw.muted }}>{row.command}</p>
          {row.summary.trim() ? <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md p-2 font-mono text-[11px] leading-5" style={{ background: aw.codeBg, color: aw.codeText }}>{row.summary}</pre> : null}
        </div>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------- contracts

const METHOD_COLOR: Record<string, string> = { GET: aw.info, POST: aw.ok, PUT: aw.warn, PATCH: aw.warn, DELETE: aw.danger };

export function ApiPanel({ endpoints }: { endpoints: ApiEndpoint[] }) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const visible = needle ? endpoints.filter((item) => `${item.method} ${item.path} ${item.operationId}`.toLowerCase().includes(needle)) : endpoints;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b px-3 py-2" style={{ borderColor: aw.hairline }}>
        <p className="mb-1.5 text-[11.5px]" style={{ color: aw.muted }}>{endpoints.length} operations from the OpenAPI contract compiled for this build.</p>
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter endpoints" aria-label="Filter endpoints" className={`w-full rounded-md border px-2.5 py-1 text-[12px] outline-none placeholder:text-[#8B948E] ${awFocus}`} style={{ borderColor: aw.border, background: aw.raised, color: aw.text }} />
      </div>
      <ul className="min-h-0 flex-1 divide-y overflow-auto" style={{ borderColor: aw.hairline }}>
        {visible.map((item) => (
          <li key={`${item.method} ${item.path}`} className="px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 font-mono text-[11px] font-bold" style={{ color: METHOD_COLOR[item.method] ?? aw.soft }}>{item.method}</span>
              <span className="min-w-0 break-all font-mono text-[12px]" style={{ color: aw.ink }}>{item.path}</span>
              {item.auth ? <Lock className="ml-auto h-3 w-3 shrink-0" style={{ color: aw.muted }} aria-label="Requires authentication" /> : null}
            </div>
            <p className="mt-0.5 pl-16 text-[11px]" style={{ color: aw.muted }}>
              {[item.operationId, item.body ? 'request body' : null, item.parameters.length ? item.parameters.join(', ') : null, item.responses.length ? `responses ${item.responses.join(', ')}` : null].filter(Boolean).join(' · ')}
            </p>
          </li>
        ))}
        {!visible.length ? <li className="px-3 py-4 text-[12px]" style={{ color: aw.muted }}>No endpoints match “{query}”.</li> : null}
      </ul>
    </div>
  );
}

export function DatabasePanel({ engine, tables }: { engine: string | null; tables: DatabaseTable[] }) {
  return (
    <div className="h-full min-h-0 overflow-auto p-3">
      <p className="mb-2 text-[11.5px]" style={{ color: aw.muted }}>{tables.length} tables{engine ? ` · ${engine}` : ''} from the database contract compiled for this build.</p>
      <div className="space-y-2">
        {tables.map((table) => (
          <details key={table.name} className="overflow-hidden rounded-xl border" style={{ borderColor: aw.border, background: aw.surface }}>
            <summary className={`flex cursor-pointer items-center gap-2 px-3 py-2 ${awFocus}`}>
              <span className="font-mono text-[12.5px] font-semibold" style={{ color: aw.ink }}>{table.name}</span>
              <span className="text-[11px]" style={{ color: aw.muted }}>{table.columns.length} columns</span>
            </summary>
            <table className="w-full border-t text-left text-[11.5px]" style={{ borderColor: aw.hairline }}>
              <thead>
                <tr style={{ color: aw.muted }}>
                  <th className="px-3 py-1 font-medium">Column</th>
                  <th className="px-3 py-1 font-medium">Type</th>
                  <th className="px-3 py-1 font-medium">Constraints</th>
                </tr>
              </thead>
              <tbody>
                {table.columns.map((column) => (
                  <tr key={column.name} className="border-t align-top" style={{ borderColor: aw.hairline }}>
                    <td className="px-3 py-1 font-mono" style={{ color: aw.ink }}>{column.name}</td>
                    <td className="px-3 py-1 font-mono" style={{ color: aw.soft }}>{column.type}</td>
                    <td className="px-3 py-1" style={{ color: aw.soft }}>
                      {[column.primaryKey ? 'primary key' : null, column.generation ? `generated ${column.generation}` : null, column.unique ? 'unique' : null, column.nullable ? 'nullable' : 'required', column.references ? `→ ${column.references}` : null, column.enumValues.length ? `one of ${column.enumValues.join(', ')}` : null, column.defaultValue ? `default ${column.defaultValue}` : null].filter(Boolean).join(' · ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {table.checks.length || table.indexes.length ? (
              <p className="border-t px-3 py-1.5 font-mono text-[11px]" style={{ borderColor: aw.hairline, color: aw.muted }}>
                {[...table.checks.map((item) => `check ${item}`), ...table.indexes.map((item) => `index ${item}`)].join(' · ')}
              </p>
            ) : null}
          </details>
        ))}
      </div>
    </div>
  );
}