'use client';

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Activity, Braces, Database, ExternalLink, FileCode2, GitBranch, Layers3, LoaderCircle, MessageSquareText, Network, Play, RefreshCw, ScrollText, Server, Square, TestTube2, Workflow, Wrench } from 'lucide-react';
import Link from 'next/link';
import AgentChat from '@/features/deplai-build/AgentChat';
import { PreviewFrame } from '@/features/deplai-build/PreviewFrame';
import { appBtnInk, appBtnPaper, appInput, appPaper } from '@/features/workspace/theme';
import { greenfieldStages } from '@/lib/deplai-build/workspace-presentation';

type State = 'STARTING' | 'RUNNING' | 'HEALTHY' | 'STOPPED' | 'EXPIRED' | 'FAILED' | 'CANCELLED' | 'CRASHED' | 'RESTARTING' | 'BLOCKED' | 'UNKNOWN';
type ControlAction = 'restart_service' | 'restart_preview' | 'reset_data' | 'stop_preview' | 'start_preview';
type Service = { id: string; type: string; state: State; health: State; port: number | null; route: string | null; revision: string | null; restartCount: number; metrics: Record<string, number | string | boolean> | null; observedAt: string };
type Log = { serviceId: string; sequence: number; level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'; message: string; observedAt: string };
type Control = { id: string; action: ControlAction; serviceId: string | null; state: 'REQUESTED' | 'RUNNING' | 'COMPLETED' | 'FAILED'; requestedAt: string; observedAt: string | null; failureCode: string | null };
type Workspace = { sessionId: string; sourceType: 'NEW_PROJECT' | 'IMPORT_REPOSITORY'; preserveExisting: boolean; sourceRevision: string | null; buildState: string; activeRevision: string | null; worktreeId: string | null; preview: { id: string | null; state: State; health: State; origin: string | null; failureStage: string | null; failureCode: string | null; idleExpiresAt: string | null; observedAt: string | null }; services: Service[]; logs: Log[]; controls: Control[]; };
type Summary = Pick<Workspace, 'sessionId' | 'sourceType' | 'preserveExisting' | 'sourceRevision' | 'buildState' | 'activeRevision' | 'worktreeId' | 'preview'>;
type Tab = 'instructions' | 'preview' | 'status' | 'services' | 'files' | 'architecture' | 'database' | 'api' | 'queues' | 'logs' | 'tests' | 'git';

const tabs: Array<{ id: Tab; label: string; icon: typeof Activity }> = [
  { id: 'instructions', label: 'Conversation', icon: MessageSquareText }, { id: 'preview', label: 'Live Preview', icon: Activity }, { id: 'status', label: 'Build / Tasks', icon: Workflow }, { id: 'services', label: 'Services', icon: Server }, { id: 'files', label: 'Files', icon: FileCode2 }, { id: 'architecture', label: 'Architecture', icon: Layers3 }, { id: 'database', label: 'Database', icon: Database }, { id: 'api', label: 'API', icon: Braces }, { id: 'queues', label: 'Workers / Queues', icon: Network }, { id: 'logs', label: 'Logs', icon: ScrollText }, { id: 'tests', label: 'Tests', icon: TestTube2 }, { id: 'git', label: 'Git / Revision', icon: GitBranch },
];
const shortSha = (value: string | null) => value ? value.slice(0, 12) : 'Not observed';
const formatTime = (value: string | null) => value ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : 'Not observed';
const statusClass = (value: string) => ['HEALTHY', 'RUNNING', 'COMPLETED'].includes(value) ? 'bg-emerald-100 text-emerald-900' : ['FAILED', 'CRASHED', 'BLOCKED', 'CANCELLED'].includes(value) ? 'bg-rose-100 text-rose-900' : ['STARTING', 'RESTARTING', 'REQUESTED'].includes(value) ? 'bg-amber-100 text-amber-900' : 'bg-neutral-200 text-neutral-700';
const isQueue = (service: Service) => /queue|worker|redis|rabbit|kafka|scheduler|celery|bull/i.test(`${service.type} ${service.id}`);
const isDatabase = (service: Service) => /postgres|mongo|database|mysql|sqlite/i.test(`${service.type} ${service.id}`);

function Badge({ value }: { value: string }) { return <span className={`inline-flex border-2 border-black px-2 py-0.5 font-mono text-[10px] font-bold tracking-wider ${statusClass(value)}`}>{value}</span>; }
function Panel({ title, children }: { title: string; children: ReactNode }) { return <section className={`${appPaper} p-6`}><h2 className="text-xl font-semibold">{title}</h2><div className="mt-3 text-sm leading-6 text-neutral-600">{children}</div></section>; }

function Services({ services, restart }: { services: Service[]; restart: (id: string) => void }) {
  if (!services.length) return <p>No trusted service or resource status has been reported for this preview.</p>;
  return <div className="overflow-x-auto"><table className="w-full min-w-[660px] border-collapse text-left text-sm"><thead><tr className="border-b-2 border-black font-mono text-[10px] uppercase tracking-wider text-neutral-600"><th className="p-3">Service</th><th className="p-3">Type</th><th className="p-3">State</th><th className="p-3">Health</th><th className="p-3">Internal</th><th className="p-3">Revision</th><th className="p-3">Action</th></tr></thead><tbody>{services.map(service => <tr key={service.id} className="border-b border-black/15"><td className="p-3 font-semibold">{service.id}<p className="mt-1 text-xs font-normal text-neutral-500">Restarts: {service.restartCount}</p></td><td className="p-3">{service.type}</td><td className="p-3"><Badge value={service.state} /></td><td className="p-3"><Badge value={service.health} /></td><td className="p-3 font-mono text-xs">{service.route || (service.port ? `port ${service.port}` : 'Not exposed')}</td><td className="p-3 font-mono text-xs">{shortSha(service.revision)}</td><td className="p-3"><button type="button" className="underline disabled:cursor-not-allowed disabled:opacity-40" disabled={service.state === 'UNKNOWN'} onClick={() => restart(service.id)}>Restart</button></td></tr>)}</tbody></table></div>;
}

type PlannedBuild = { activities: Array<{ role: string; title: string; status: string; files: string[] }>; files: Array<{ path: string; owner: string; excerpt: string }>; architecture: Array<{ component: string; technology: string | null; reason: string }>; database: string[]; routes: string[]; kpis: string[]; preview: { url: string; reason: string } };

function BuildPrompt({ onPlanned }: { onPlanned: (build: PlannedBuild) => void }) {
  const [request, setRequest] = useState('A CRM for a small team, with organizations, roles, records, and a dashboard.');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/build/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'The build could not be planned.');
      onPlanned(data.build as PlannedBuild);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The build could not be planned.'); } finally { setBusy(false); }
  };
  return <form onSubmit={event => { event.preventDefault(); void submit(); }}><label className="block text-sm font-semibold" htmlFor="build-request">What should this product do?</label><textarea id="build-request" value={request} onChange={event => setRequest(event.target.value)} className={`${appInput} mt-3 min-h-32 resize-y`} /><button type="submit" className={`${appBtnInk} mt-4`} disabled={busy || request.trim().length < 8}>{busy ? 'Planning the build…' : 'Build this product'}</button>{error && <p role="status" className="mt-3 text-sm text-rose-800">{error}</p>}<p className="mt-3 text-xs">Secrets stay in Build secrets. The preview frame loads only the page this build serves.</p></form>;
}

function Controls({ workspace, refresh }: { workspace: Workspace; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState<ControlAction | null>(null); const [message, setMessage] = useState(''); const available = Boolean(workspace.preview.id);
  const request = async (action: ControlAction) => {
    if (action === 'reset_data' && !window.confirm('Reset this preview database and local preview data? This cannot be undone.')) return;
    setBusy(action); setMessage('');
    try { const response = await fetch('/api/build/workspace/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: workspace.sessionId, action, confirm_reset: action === 'reset_data' }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Preview control request failed'); setMessage(`${data.control.action.replaceAll('_', ' ')} requested. Status changes only when the runtime reports completion.`); await refresh(); } catch (error) { setMessage(error instanceof Error ? error.message : 'Preview control request failed'); } finally { setBusy(null); }
  };
  return <div className="mt-5 flex flex-wrap gap-3"><button type="button" className={appBtnPaper} disabled={!available || busy !== null} onClick={() => void request('restart_preview')}><RefreshCw className="h-4 w-4" />Restart</button><button type="button" className={appBtnPaper} disabled={!available || busy !== null} onClick={() => void request('reset_data')}><Database className="h-4 w-4" />Reset data</button>{workspace.preview.state === 'STOPPED' || workspace.preview.state === 'EXPIRED' ? <button type="button" className={appBtnInk} disabled={!available || busy !== null} onClick={() => void request('start_preview')}><Play className="h-4 w-4" />Start / wake</button> : <button type="button" className={appBtnPaper} disabled={!available || busy !== null} onClick={() => void request('stop_preview')}><Square className="h-4 w-4" />Stop</button>}<span role="status" className="basis-full text-sm text-neutral-600">{message}</span></div>;
}

function WorkspacePanel({ tab, workspace, refresh, planned, onPlanned }: { tab: Tab; workspace: Workspace; refresh: () => Promise<void>; planned: PlannedBuild | null; onPlanned: (build: PlannedBuild) => void }) {
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop'); const [previewKey, setPreviewKey] = useState(0); const [filter, setFilter] = useState('all'); const [message, setMessage] = useState('');
  const restart = async (serviceId: string) => { setMessage(''); try { const response = await fetch('/api/build/workspace/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: workspace.sessionId, action: 'restart_service', service_id: serviceId }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Restart was not requested'); setMessage(`Restart requested for ${serviceId}. Awaiting runtime observation.`); await refresh(); } catch (error) { setMessage(error instanceof Error ? error.message : 'Restart was not requested'); } };
  if (tab === 'preview') { const width = viewport === 'mobile' ? 'max-w-[390px]' : viewport === 'tablet' ? 'max-w-[820px]' : 'max-w-none'; return <section className={`${appPaper} min-h-[660px] p-4 md:p-6`}><div className="flex flex-wrap items-start justify-between gap-4"><div><p className="font-mono text-xs uppercase tracking-widest text-neutral-500">Live Preview</p><h2 className="mt-2 text-2xl font-semibold">{workspace.preview.origin ? 'Observed preview endpoint' : 'Preview not available'}</h2><p className="mt-2 break-all font-mono text-xs text-neutral-600">{workspace.preview.origin || 'The runtime has not reported a preview URL.'}</p></div><div className="flex items-center gap-2"><Badge value={workspace.preview.health} /><button type="button" className={appBtnPaper} disabled={!workspace.preview.origin} onClick={() => setPreviewKey(key => key + 1)}><RefreshCw className="h-4 w-4" />Reload</button>{workspace.preview.origin && <a className={appBtnPaper} href={workspace.preview.origin} target="_blank" rel="noreferrer"><ExternalLink className="h-4 w-4" />Open</a>}</div></div><div className="mt-5 flex flex-wrap items-center gap-2"><span className="mr-2 font-mono text-[10px] uppercase tracking-wider">Viewport</span>{(['desktop', 'tablet', 'mobile'] as const).map(value => <button type="button" key={value} onClick={() => setViewport(value)} className={`border-2 border-black px-3 py-1 text-xs font-semibold ${viewport === value ? 'bg-black text-white' : 'bg-white'}`}>{value}</button>)}</div><div className="mt-5 min-h-[440px] overflow-auto bg-neutral-100 p-4"><div className={`mx-auto overflow-hidden border-[3px] border-black bg-white ${width}`}>{workspace.preview.origin ? <PreviewFrame key={previewKey} title="Live project preview" src={workspace.preview.origin} className="h-[520px] w-full border-0" /> : planned?.preview.url ? <PreviewFrame key={planned.preview.url} title="Live project preview" src={planned.preview.url} className="h-[520px] w-full border-0" /> : <div className="flex h-[440px] items-center justify-center p-8 text-center text-sm leading-6 text-neutral-600">Build a product to open its preview. This frame loads only a page this workspace serves.</div>}</div></div>{workspace.preview.failureStage && <div className="mt-5 border-2 border-rose-700 bg-rose-50 p-4 text-sm"><strong>Preview failure: </strong>{workspace.preview.failureStage}{workspace.preview.failureCode ? ` · ${workspace.preview.failureCode}` : ''}</div>}<Controls workspace={workspace} refresh={refresh} /></section>; }
  if (tab === 'services') return <Panel title="Services and resources"><Services services={workspace.services} restart={restart} /><p role="status" className="mt-4">{message}</p></Panel>;
  if (tab === 'logs') { const logs = workspace.logs.filter(log => filter === 'all' || log.serviceId === filter); return <Panel title="Service logs"><label className="block max-w-sm text-xs font-semibold">Filter service<select value={filter} onChange={event => setFilter(event.target.value)} className={`${appInput} mt-2`}><option value="all">All services</option>{workspace.services.map(service => <option key={service.id} value={service.id}>{service.id}</option>)}</select></label><div className="mt-5 max-h-[520px] overflow-auto border-2 border-black bg-black p-4 font-mono text-xs text-white">{logs.length ? logs.map(log => <p key={`${log.serviceId}-${log.sequence}`} className="mb-2 break-words"><span className="text-amber-300">[{log.serviceId}]</span> <span className="text-sky-300">{log.level}</span> {log.message}</p>) : <p className="text-neutral-400">No redacted, runtime-observed logs are available.</p>}</div></Panel>; }
  if (tab === 'status') return <div className="grid gap-5 lg:grid-cols-2"><Panel title="Build graph"><ol className="mt-4 space-y-2">{greenfieldStages(workspace.buildState).map(stage => <li key={stage.id} className="flex items-center gap-2 capitalize"><Badge value={stage.reached ? 'PASSED' : 'BLOCKED'} />{stage.id}</li>)}</ol><p className="mt-4">Task events show the role, title, status, tool, files, and tests. Model reasoning is not shown.</p><div className="mt-4 flex flex-wrap gap-2"><button type="button" className={appBtnPaper} disabled title="Pause applies when a task is running.">Pause</button><button type="button" className={appBtnPaper} disabled title="Resume applies to a paused task.">Resume</button><button type="button" className={appBtnPaper} disabled title="Retry applies to a failed task.">Retry failed task</button></div></Panel><Panel title="Build status"><div className="mt-4 flex flex-wrap items-center gap-3"><Badge value={workspace.buildState} /><Badge value={workspace.preview.state} /></div><dl className="mt-5 grid gap-3 text-sm"><div><dt className="font-mono text-xs uppercase text-neutral-500">Session</dt><dd>{workspace.sessionId}</dd></div><div><dt className="font-mono text-xs uppercase text-neutral-500">Last runtime observation</dt><dd>{formatTime(workspace.preview.observedAt)}</dd></div><div><dt className="font-mono text-xs uppercase text-neutral-500">Idle expiry</dt><dd>{formatTime(workspace.preview.idleExpiresAt)}</dd></div></dl></Panel><Panel title="Control requests">{workspace.controls.length ? <ol className="space-y-3">{workspace.controls.map(control => <li key={control.id} className="border-l-4 border-black pl-3"><Badge value={control.state} /><p className="mt-2 capitalize">{control.action.replaceAll('_', ' ')}{control.serviceId ? ` · ${control.serviceId}` : ''}</p><p className="mt-1 text-xs">Requested {formatTime(control.requestedAt)}{control.failureCode ? ` · ${control.failureCode}` : ''}</p></li>)}</ol> : <p>No preview control requests are pending.</p>}</Panel></div>;
  if (tab === 'instructions') return <Panel title="Conversation and instructions"><BuildPrompt onPlanned={onPlanned} />{planned && <ol className="mt-6 space-y-3">{planned.activities.map(event => <li key={event.role} className="border-l-4 border-black pl-3"><Badge value={event.status} /><p className="mt-2 font-semibold">{event.title}</p><p className="text-xs">Delegated to {event.role}{event.files.length ? ` · ${event.files.join(', ')}` : ''}</p></li>)}</ol>}</Panel>;
  if (tab === 'files') return <Panel title="Files">{planned?.files.length ? <ul className="space-y-3">{planned.files.map(file => <li key={file.path}><code>{file.path}</code><p className="text-xs">{file.owner}: {file.excerpt}</p></li>)}</ul> : <><p>Active worktree: <code>{workspace.worktreeId || 'Not observed'}</code></p><p className="mt-3">File browsing appears when a build publishes a contained file index for this worktree.</p></>}</Panel>;
  if (tab === 'architecture') return <Panel title="Architecture">{planned?.architecture.length ? <ul className="space-y-3">{planned.architecture.map(item => <li key={item.component}><strong className="capitalize">{item.component}</strong>: {item.technology}<p className="text-xs">{item.reason}</p></li>)}</ul> : workspace.preserveExisting ? <><Badge value="PRESERVE_EXISTING" /><p className="mt-4">This imported project keeps its detected architecture. Source revision <code>{shortSha(workspace.sourceRevision)}</code>. A migration is not scheduled unless this session records approval.</p></> : <><Badge value="NEW_PROJECT" /><ol className="mt-4 space-y-1">{greenfieldStages(workspace.buildState).map(stage => <li key={stage.id} className="capitalize">{stage.reached ? 'Reached' : 'Not reached'}: {stage.id}</li>)}</ol></>}<p className="mt-4">Optional components such as Redis or Kafka appear only when the approved architecture selects them.</p></Panel>;
  if (tab === 'database') return <Panel title="Database">{planned?.database.length ? <ul>{planned.database.map(table => <li key={table}><code>{table}</code></li>)}</ul> : workspace.services.filter(isDatabase).length ? <Services services={workspace.services.filter(isDatabase)} restart={restart} /> : <p>No database resource has been observed. A database is not inferred from configuration alone.</p>}</Panel>;
  if (tab === 'api') return <Panel title="API">{planned?.routes.length ? <ul>{planned.routes.map(route => <li key={route}><code>{route}</code></li>)}</ul> : <p>API health is shown through backend service observations. This workspace never exposes internal host routes or credentials.</p>}{planned?.kpis.length ? <p className="mt-4">KPIs: {planned.kpis.join(', ')}</p> : null}<div className="mt-5">{workspace.services.filter(service => /api|backend/i.test(`${service.type} ${service.id}`)).map(service => <div key={service.id} className="border-t-2 border-black py-3"><strong>{service.id}</strong> <Badge value={service.health} /></div>)}</div></Panel>;
  if (tab === 'queues') return <Panel title="Workers and queues">{workspace.services.filter(isQueue).length ? <Services services={workspace.services.filter(isQueue)} restart={restart} /> : <p>No worker, queue, scheduler, or event resource has been observed for this preview. Provider-specific queue metrics appear only for a configured resource.</p>}</Panel>;
  if (tab === 'tests') return <Panel title="Tests">Browser and runtime acceptance outcomes appear here when the trusted verifier writes them for this exact revision. A running process is not a passing test.</Panel>;
  return <Panel title="Git and revision status"><dl className="grid gap-4 text-sm"><div><dt className="font-mono text-xs uppercase text-neutral-500">Source revision</dt><dd className="mt-1 font-mono">{workspace.sourceRevision || 'Not observed'}</dd></div><div><dt className="font-mono text-xs uppercase text-neutral-500">Active preview revision</dt><dd className="mt-1 font-mono">{workspace.activeRevision || 'Not observed'}</dd></div><div><dt className="font-mono text-xs uppercase text-neutral-500">Worktree</dt><dd className="mt-1 font-mono">{workspace.worktreeId || 'Not observed'}</dd></div></dl></Panel>;
}

export default function BuildWorkspace() {
  const [sessions, setSessions] = useState<Summary[]>([]); const [workspace, setWorkspace] = useState<Workspace | null>(null); const [planned, setPlanned] = useState<PlannedBuild | null>(null); const [tab, setTab] = useState<Tab>('instructions'); const [loading, setLoading] = useState(true); const [message, setMessage] = useState('');
  const loadWorkspace = useCallback(async (sessionId: string) => { const response = await fetch(`/api/build/workspace?session_id=${encodeURIComponent(sessionId)}`, { cache: 'no-store' }); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Unable to load BuildSession'); setWorkspace(data.workspace as Workspace); }, []);
  const refresh = useCallback(async () => { if (!workspace) return; try { await loadWorkspace(workspace.sessionId); setMessage(''); } catch { setMessage('Unable to refresh preview status.'); } }, [loadWorkspace, workspace]);
  useEffect(() => { let alive = true; (async () => { try { const response = await fetch('/api/build/workspace', { cache: 'no-store' }); const data = await response.json(); if (!response.ok) throw new Error(); if (!alive) return; const found = data.sessions as Summary[]; setSessions(found); if (found[0]) await loadWorkspace(found[0].sessionId); } catch { if (alive) setMessage(''); } finally { if (alive) setLoading(false); } })(); return () => { alive = false; }; }, [loadWorkspace]);
  useEffect(() => { if (!workspace) return; const timer = window.setInterval(() => { void refresh(); }, 15_000); return () => window.clearInterval(timer); }, [workspace, refresh]);
  const selected = useMemo(() => sessions.find(session => session.sessionId === workspace?.sessionId), [sessions, workspace]);
  if (loading) {
    return (
        <main className="flex h-full items-center justify-center" style={{ background: '#F3F1E8', color: '#596660' }}>
        <LoaderCircle className="h-5 w-5 animate-spin" />
        <span className="ml-3 text-[13px]">Loading workspace…</span>
      </main>
    );
  }
  if (!workspace) return <main className="h-screen min-h-0 overflow-hidden"><AgentChat />{message ? <p className="sr-only">{message}</p> : null}</main>;

  return (
    <main className="flex h-screen min-h-0 flex-col overflow-hidden" style={{ background: '#0B0C0E', color: '#F2F3F5' }}>
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b px-4" style={{ borderColor: 'rgba(255,255,255,0.07)', background: '#111317' }}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: ['HEALTHY', 'RUNNING'].includes(workspace.preview.health) ? '#3DD68C' : '#666B74' }} />
            <p className="truncate text-[13px] font-medium">{workspace.preserveExisting ? 'Imported project' : 'New project'} · {shortSha(workspace.activeRevision)}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge value={workspace.preview.health} />
          <button type="button" className="inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px]" style={{ borderColor: 'rgba(255,255,255,0.12)', color: '#A5A8AF' }} onClick={() => void refresh()}>
            <RefreshCw className="h-3.5 w-3.5" />Refresh
          </button>
          <Link href="/dashboard/deploy" className="inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[12px] font-semibold" style={{ background: '#E8FF47', color: '#0B0C0E' }}>
            Deploy
          </Link>
        </div>
      </header>
      {sessions.length > 1 ? (
        <label className="border-b px-4 py-2 text-[11px]" style={{ borderColor: 'rgba(255,255,255,0.07)', color: '#666B74' }}>
          Build session
          <select
            value={selected?.sessionId || ''}
            onChange={(event) => { void loadWorkspace(event.target.value); setTab('instructions'); }}
            className="ml-2 rounded-md border bg-transparent px-2 py-1 text-[12px]"
            style={{ borderColor: 'rgba(255,255,255,0.12)', color: '#F2F3F5' }}
          >
            {sessions.map((session) => (
              <option key={session.sessionId} value={session.sessionId}>
                {session.sourceType === 'IMPORT_REPOSITORY' ? 'Imported' : 'New'} · {shortSha(session.activeRevision)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Build workspace areas" className="hidden w-[200px] shrink-0 overflow-y-auto border-r p-2 md:block" style={{ borderColor: 'rgba(255,255,255,0.07)', background: '#111317' }}>
          <Link href="/dashboard/agents/secrets" className="mb-2 flex items-center gap-2 rounded-md px-3 py-2 text-[12px] font-medium hover:bg-white/[0.04]" style={{ color: '#A5A8AF' }}>
            <Wrench className="h-3.5 w-3.5" />Build secrets
          </Link>
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                type="button"
                key={item.id}
                onClick={() => setTab(item.id)}
                className="mb-0.5 flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-[13px] font-medium"
                style={{ background: active ? '#1D2026' : 'transparent', color: active ? '#F2F3F5' : '#A5A8AF' }}
              >
                <Icon className="h-3.5 w-3.5" />{item.label}
              </button>
            );
          })}
        </nav>
        <div className="min-w-0 flex-1 overflow-y-auto p-4 md:p-6" style={{ background: '#0B0C0E' }}>
          <p role="status" className="mb-4 text-sm text-rose-300">{message}</p>
          <div className="[&_.border-black]:border-white/15 [&_.bg-white]:bg-[#17191E] [&_.text-black]:text-[#F2F3F5] [&_.text-neutral-600]:text-[#A5A8AF] [&_.text-neutral-500]:text-[#666B74]">
            <WorkspacePanel tab={tab} workspace={workspace} refresh={refresh} planned={planned} onPlanned={setPlanned} />
          </div>
        </div>
      </div>
    </main>
  );
}
