'use client';

import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Wrench, X } from 'lucide-react';
import type { ConversationWorkspace, ExecutionRecord } from '@/lib/deplai-build/conversation-types';
import type { AgentRuntimeView } from '@/lib/deplai-build/runtime-view';
import type { RuntimeLoad } from '../use-execution-runtime';
import { useExecutionRevision, useRevisionFile } from '../use-execution-revision';
import type { InspectorTab } from './ExecutionBlock';
import { ApiPanel, ChecksPanel, DatabasePanel, FilesPanel, LogsPanel, PanelEmpty, PreviewPanel } from './inspector-panels';
import {
  API_CONTRACT_PATH,
  apiEndpoints,
  checkGroups,
  checkTotals,
  DATABASE_CONTRACT_PATH,
  databaseTables,
  executionFiles,
  executionLog,
  executionState,
  humanize,
  previewView,
  revisionOf,
  type ContextChip,
} from './workspace-model';
import { StatusDot } from './status';
import { aw, awFocus } from './tokens';

export type RuntimeState = { runtime: AgentRuntimeView | null; load: RuntimeLoad; error: string; refresh: () => void };

const TAB_LABEL: Record<InspectorTab, string> = {
  preview: 'Preview',
  files: 'Files',
  logs: 'Logs',
  checks: 'Checks',
  api: 'API',
  database: 'Database',
};

export function WorkspaceInspector({
  workspace,
  execution,
  executions,
  onSelectExecution,
  tab,
  onTab,
  focusTask,
  onFocusTask,
  runtime,
  canFix,
  onFix,
  busy = false,
  onAttach,
  onClose,
}: {
  workspace: ConversationWorkspace;
  execution: ExecutionRecord | null;
  executions: ExecutionRecord[];
  onSelectExecution: (executionId: string) => void;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  focusTask: string | null;
  onFocusTask: (taskId: string | null) => void;
  runtime: RuntimeState;
  canFix?: (execution: ExecutionRecord) => boolean;
  onFix?: (execution: ExecutionRecord) => void;
  busy?: boolean;
  onAttach: (chip: ContextChip) => void;
  onClose: () => void;
}) {
  const [filePath, setFilePath] = useState('');
  const [picked, setPicked] = useState<{ executionId: string; revisionId: string } | null>(null);
  const tabRefs = useRef(new Map<InspectorTab, HTMLButtonElement>());
  const conversationId = workspace.conversation.id;
  const summary = execution ? workspace.revisions?.[execution.id] ?? null : null;
  const pickedRevision = picked && picked.executionId === execution?.id ? picked.revisionId : null;
  const revision = useExecutionRevision(conversationId, summary ? execution?.id : undefined, summary?.headRevisionId ?? null, pickedRevision);
  const files = useMemo(() => executionFiles(workspace, execution, revision), [execution, revision, workspace]);
  const listed = (path: string) => files.retained && files.files.some((file) => file.path === path) ? path : null;
  const apiContract = useRevisionFile(conversationId, execution?.id, files.revisionId, listed(API_CONTRACT_PATH));
  const databaseContract = useRevisionFile(conversationId, execution?.id, files.revisionId, listed(DATABASE_CONTRACT_PATH));
  const endpoints = useMemo(() => apiEndpoints(apiContract.file?.contents), [apiContract.file]);
  const database = useMemo(() => databaseTables(databaseContract.file?.contents), [databaseContract.file]);
  const view = revision.view && revision.view.executionId === execution?.id ? revision.view : null;
  const gate = view?.runtimeGate ?? null;
  const observed = runtime.runtime && execution && runtime.runtime.executionId === execution.id ? runtime.runtime : null;
  const expectedRevision = revisionOf(execution, workspace);
  const groups = useMemo(() => checkGroups(execution, observed, gate), [execution, gate, observed]);
  const log = useMemo(() => executionLog(workspace, execution, observed, gate), [execution, gate, observed, workspace]);
  const preview = useMemo(() => previewView(execution, observed, expectedRevision), [execution, expectedRevision, observed]);
  const totals = checkTotals(groups);

  const tabs: InspectorTab[] = ['preview', 'files', 'logs', 'checks'];
  if (endpoints?.length) tabs.push('api');
  if (database?.tables.length) tabs.push('database');
  const active = tabs.includes(tab) ? tab : 'checks';

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = tabs.indexOf(active);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    onTab(tabs[next]);
    tabRefs.current.get(tabs[next])?.focus();
  };

  const badge = (id: InspectorTab) => {
    if (id === 'checks' && totals.failed) return <span className="rounded-full px-1.5 text-[10px] font-bold" style={{ background: '#F4E4E1', color: aw.danger }}>{totals.failed}</span>;
    if (id === 'preview' && execution) return <StatusDot kind={preview.kind} label={preview.label} />;
    if (id === 'files' && files.files.length) return <span className="text-[10.5px]" style={{ color: aw.muted }}>{files.files.length}</span>;
    return null;
  };

  const runtimeNote = execution && !observed && !gate && execution.status !== 'running' && runtime.load !== 'loading'
    ? 'No preview runtime evidence was stored for this build, so only task verification is shown.'
    : gate && view?.selected && gate.revisionId !== view.selected.revisionId
      ? `Runtime checks below verified revision ${gate.revisionId.slice(0, 7)}, not the selected revision ${view.selected.revisionId.slice(0, 7)}.`
      : null;
  const fixable = execution && canFix?.(execution) && onFix;

  return (
    <div className="flex h-full min-h-0 flex-col" style={{ background: aw.bg }}>
      <div className="@container shrink-0 border-b" style={{ borderColor: aw.hairline }}>
        <div className="flex flex-wrap items-center gap-x-2 px-2 pt-1.5 @md:flex-nowrap">
          <div role="tablist" aria-label="Workspace inspector" className="order-2 flex w-full min-w-0 gap-0.5 overflow-x-auto @md:order-1 @md:w-auto @md:flex-1" onKeyDown={onTabKey}>
            {tabs.map((id) => {
              const selected = id === active;
              return (
                <button
                  key={id}
                  ref={(node) => { if (node) tabRefs.current.set(id, node); else tabRefs.current.delete(id); }}
                  type="button"
                  role="tab"
                  id={`inspector-tab-${id}`}
                  aria-selected={selected}
                  aria-controls={`inspector-panel-${id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => onTab(id)}
                  className={`relative inline-flex shrink-0 items-center gap-1.5 rounded-t-md px-2.5 pb-2 pt-1.5 text-[12.5px] font-medium ${awFocus}`}
                  style={{ color: selected ? aw.ink : aw.muted }}
                >
                  {TAB_LABEL[id]}
                  {badge(id)}
                  {selected ? <span className="absolute inset-x-2 bottom-0 h-[2px] rounded-full" style={{ background: aw.accent }} aria-hidden /> : null}
                </button>
              );
            })}
          </div>
          <div className="order-1 flex w-full items-center justify-end gap-2 @md:order-2 @md:w-auto">
            <span className="mr-auto pl-1 text-[11px] font-bold uppercase tracking-[0.16em] @md:hidden" style={{ color: aw.eyebrow }}>Inspector</span>
            {executions.length ? (
              <label className="mb-1 shrink-0">
                <span className="sr-only">Build shown in the inspector</span>
                <select
                  value={execution?.id ?? ''}
                  onChange={(event) => { setFilePath(''); onSelectExecution(event.target.value); }}
                  className={`max-w-[150px] rounded-md border bg-transparent px-1.5 py-1 text-[11.5px] ${awFocus}`}
                  style={{ borderColor: aw.border, color: aw.soft }}
                >
                  {[...executions].reverse().map((item, index) => (
                    <option key={item.id} value={item.id}>Build {executions.length - index} · {executionState(item).label}</option>
                  ))}
                </select>
              </label>
            ) : null}
            <button type="button" onClick={onClose} className={`mb-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-black/[0.04] ${awFocus}`} style={{ color: aw.soft }} aria-label="Close inspector">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        {execution ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t px-3 py-1.5 text-[11px]" style={{ borderColor: aw.hairline, color: aw.muted }}>
            {view && view.revisions.length > 1 ? (
              <label className="inline-flex items-center gap-1">
                <span>Revision</span>
                <select
                  value={view.selected?.revisionId ?? ''}
                  onChange={(event) => { setFilePath(''); setPicked({ executionId: execution.id, revisionId: event.target.value }); }}
                  className={`max-w-[220px] rounded-md border bg-transparent px-1 py-0.5 font-mono text-[11px] ${awFocus}`}
                  style={{ borderColor: aw.border, color: aw.soft }}
                >
                  {[...view.revisions].reverse().map((item, index) => (
                    <option key={`${item.sequence}:${item.revisionId}`} value={item.revisionId}>
                      {item.revisionId.slice(0, 7)} · {humanize(item.kind)}{item.taskId ? ` ${item.taskId.replace(/^task-/, '')}` : ''}{index === 0 ? ' · latest' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ) : files.revisionId && files.revisionId !== 'legacy' ? (
              <span className="font-mono" title={`Revision ${files.revisionId}`}>rev {files.revisionId.slice(0, 7)}{view?.selected ? ` · ${humanize(view.selected.kind)}` : ''}</span>
            ) : files.revisionId === 'legacy' ? (
              <span>Stored before revisions were recorded</span>
            ) : (
              <span>{revision.load === 'loading' && summary ? 'Loading revision…' : 'No stored revision for this build'}</span>
            )}
            {view?.lineage.parentExecutionId ? <span>· Fix of build {buildLabel(executions, view.lineage.parentExecutionId)}</span> : null}
            {fixable ? (
              <button type="button" onClick={() => onFix!(execution)} disabled={busy} className={`ml-auto inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium disabled:opacity-50 ${awFocus}`} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.raised }}>
                <Wrench className="h-3 w-3" aria-hidden /> Ask Deplai to fix
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div role="tabpanel" id={`inspector-panel-${active}`} aria-labelledby={`inspector-tab-${active}`} className="@container min-h-0 flex-1">
        {!execution ? (
          <PanelEmpty title="Nothing to inspect yet" body="Preview, files, logs, and checks appear here once a build starts." />
        ) : active === 'preview' ? (
          <PreviewPanel execution={execution} view={preview} runtime={observed} runtimeError={runtime.error} onRefreshRuntime={runtime.refresh} />
        ) : active === 'files' ? (
          <FilesPanel key={`${execution.id}:${files.revisionId ?? ''}`} conversationId={conversationId} executionId={execution.id} set={files} selected={filePath} onSelect={setFilePath} onAttach={onAttach} />
        ) : active === 'logs' ? (
          <LogsPanel key={execution.id} entries={log} live={execution.status === 'running'} />
        ) : active === 'checks' ? (
          <ChecksPanel execution={execution} groups={groups} focusTask={focusTask} onFocusTask={onFocusTask} onOpenFile={(path) => { setFilePath(path); onTab('files'); }} runtimeNote={runtimeNote} />
        ) : active === 'api' && endpoints ? (
          <ApiPanel endpoints={endpoints} />
        ) : active === 'database' && database ? (
          <DatabasePanel engine={database.engine} tables={database.tables} />
        ) : null}
      </div>
    </div>
  );
}

function buildLabel(executions: ExecutionRecord[], id: string) {
  const index = executions.findIndex((item) => item.id === id);
  return index >= 0 ? String(index + 1) : id.slice(0, 8);
}
