'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Eye, FileCode2, ListChecks, RotateCcw, ScrollText, Square, Wrench } from 'lucide-react';
import type { ConversationWorkspace, ExecutionRecord, MessageRecord } from '@/lib/deplai-build/conversation-types';
import { formatDuration, type ExecutionPresentation } from '@/lib/deplai-build/execution-progress';
import { DeplaiLogo } from '@/components/deplai-logo';
import {
  buildPlan,
  checkGroups,
  checkTotals,
  executionState,
  failureView,
  formatMs,
  revisionOf,
  storedFileCount,
  type FailureView,
  type PlanStage,
  type PlanTask,
} from './workspace-model';
import { Skeleton, StatusBadge, StatusIcon, STATUS_TONE } from './status';
import { aw, awFocus, awSans, awSerif } from './tokens';

export type InspectorTab = 'preview' | 'files' | 'logs' | 'checks' | 'api' | 'database';

const secondaryButton = `inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors hover:bg-black/[0.03] disabled:cursor-not-allowed disabled:opacity-50 ${awFocus}`;
const primaryButton = `inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-semibold transition-colors hover:bg-[#1F3128] disabled:cursor-not-allowed disabled:opacity-50 ${awFocus}`;

export function ExecutionBlock({
  workspace,
  execution,
  number,
  retry,
  errors,
  latest,
  presentation,
  canRetry,
  busy,
  onInspect,
  onRetry,
  onStop,
  onAskFix,
  canFix = false,
  fix = false,
  modify = false,
}: {
  workspace: ConversationWorkspace;
  execution: ExecutionRecord | null;
  number: number;
  retry: boolean;
  /** This build was started by "Ask Deplai to fix" from an earlier failed build. */
  fix?: boolean;
  /** This build applies a change request to an earlier finished build. */
  modify?: boolean;
  /** The server can fix this build in place from its stored revision. */
  canFix?: boolean;
  errors: MessageRecord[];
  latest: boolean;
  presentation: ExecutionPresentation | null;
  canRetry: boolean;
  busy: boolean;
  onInspect: (executionId: string, tab: InspectorTab, taskId?: string) => void;
  onRetry: () => void;
  onStop: () => void;
  onAskFix: (execution: ExecutionRecord) => void;
}) {
  const plan = useMemo(() => buildPlan(execution), [execution]);
  const failure = useMemo(() => failureView(execution), [execution]);
  const state = executionState(execution);
  const running = execution?.status === 'running';
  const [planOpen, setPlanOpen] = useState<boolean | null>(null);
  const expanded = planOpen ?? (running || Boolean(failure && latest));

  if (!execution) {
    const starting = latest && (workspace.conversation.status === 'writing' || busy);
    return (
      <AgentFrame>
        <div className="rounded-2xl border px-4 py-3.5" style={{ borderColor: aw.border, background: aw.surface }}>
          <div className="flex items-center gap-2.5">
            <StatusIcon kind={starting ? 'running' : errors.length ? 'failed' : 'pending'} />
            <p className="text-[13px] font-semibold" style={{ color: aw.ink }}>{fix ? 'Fixing the failed build' : modify ? 'Applying the change' : retry ? 'Retrying the build' : 'Starting the build'}</p>
          </div>
          {starting ? (
            <div className="mt-3 space-y-2" role="status" aria-label="Waiting for the build to start">
              <p className="text-[12.5px]" style={{ color: aw.soft }}>Specifying the product and preparing the build plan.</p>
              <Skeleton className="h-2.5 w-2/3" />
              <Skeleton className="h-2.5 w-1/2" />
            </div>
          ) : errors.length ? (
            <ErrorLines errors={errors} />
          ) : (
            <p className="mt-2 text-[12.5px]" style={{ color: aw.muted }}>This attempt did not create a build record.</p>
          )}
        </div>
      </AgentFrame>
    );
  }

  const elapsed = running
    ? presentation?.elapsedLabel ?? null
    : formatDuration(Math.max(0, Date.parse(execution.updatedAt) - Date.parse(execution.createdAt)));
  const doneStages = plan.filter((stage) => stage.kind === 'success').length;

  return (
    <AgentFrame>
      <section
        className="overflow-hidden rounded-2xl border"
        style={{ borderColor: failure && latest ? STATUS_TONE.failed.border : aw.border, background: aw.surface }}
        aria-label={`Build ${number}`}
      >
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pb-3 pt-3.5">
          <h3 className="text-[15px] font-medium" style={{ fontFamily: awSerif, color: aw.ink }}>Build {number}</h3>
          <StatusBadge kind={state.kind} label={state.label} compact />
          {fix || modify || retry ? <span className="text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: aw.eyebrow }}>{fix ? 'Fix' : modify ? 'Change' : 'Retry'}</span> : null}
          <span className="text-[11.5px]" style={{ color: aw.muted }}>Spec v{execution.specVersion}{elapsed ? ` · ${running ? elapsed : `took ${elapsed}`}` : ''}</span>
          <button type="button" onClick={() => onInspect(execution.id, running ? 'logs' : 'checks')} className={`ml-auto text-[12px] font-medium underline-offset-2 hover:underline ${awFocus}`} style={{ color: aw.accent }}>
            Details
          </button>
        </header>

        {running && presentation ? <LiveActivity presentation={presentation} onStop={onStop} /> : null}

        <div className="border-t" style={{ borderColor: aw.hairline }}>
          <button
            type="button"
            onClick={() => setPlanOpen(!expanded)}
            aria-expanded={expanded}
            className={`flex w-full items-center gap-2 px-4 py-2.5 text-left ${awFocus}`}
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" style={{ color: aw.muted }} aria-hidden /> : <ChevronRight className="h-3.5 w-3.5" style={{ color: aw.muted }} aria-hidden />}
            <span className="text-[10.5px] font-bold uppercase tracking-[0.14em]" style={{ color: aw.muted }}>Build plan</span>
            <span className="text-[11.5px]" style={{ color: aw.muted }}>{doneStages} of {plan.length} stages complete</span>
            {!expanded ? <StageStrip plan={plan} /> : null}
          </button>
          {expanded ? <PlanList plan={plan} onTask={(taskId) => onInspect(execution.id, 'checks', taskId)} /> : null}
        </div>

        {failure ? (
          <FailureCard
            failure={failure}
            number={number}
            latest={latest}
            canRetry={canRetry && latest}
            canFix={canFix}
            busy={busy}
            errors={errors}
            onView={() => onInspect(execution.id, 'checks', failure.taskId ?? undefined)}
            onLogs={() => onInspect(execution.id, 'logs')}
            onRetry={onRetry}
            onAskFix={() => onAskFix(execution)}
          />
        ) : null}

        {execution.status === 'ready' ? <ReadySummary workspace={workspace} execution={execution} onInspect={onInspect} /> : null}
      </section>
    </AgentFrame>
  );
}

function AgentFrame({ children }: { children: ReactNode }) {
  return (
    <article className="flex gap-3 sm:gap-4" style={{ fontFamily: awSans }}>
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full" style={{ background: aw.agentAvatar, color: aw.agentInk }} aria-hidden>
        <DeplaiLogo showWordmark={false} size={16} />
      </div>
      <div className="min-w-0 flex-1 pt-1">
        <p className="mb-2 text-[10px] font-bold uppercase tracking-[0.1em]" style={{ color: aw.muted }}>DeplAI</p>
        {children}
      </div>
    </article>
  );
}

function LiveActivity({ presentation, onStop }: { presentation: ExecutionPresentation; onStop: () => void }) {
  const stale = presentation.liveness === 'stale' || presentation.liveness === 'delayed';
  const meta = [presentation.activityLabel, presentation.heartbeatLabel].filter(Boolean).join(' · ');
  return (
    <div className="flex items-start gap-3 border-t px-4 py-3" style={{ borderColor: aw.hairline, background: stale ? STATUS_TONE.stale.bg : aw.raised }} role="status" aria-live="polite">
      <StatusIcon kind={stale ? 'stale' : 'running'} className="mt-0.5 h-4 w-4" />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold" style={{ color: aw.ink }}>{presentation.headline}</p>
        {presentation.detail ? <p className="mt-0.5 break-words text-[12.5px]" style={{ color: aw.soft }}>{presentation.detail}</p> : null}
        {meta ? <p className="mt-1 text-[11px]" style={{ color: aw.muted }}>{meta}</p> : null}
      </div>
      <button type="button" onClick={onStop} className={secondaryButton} style={{ borderColor: aw.border, color: aw.soft, background: aw.surface }}>
        <Square className="h-3 w-3 fill-current" aria-hidden /> Stop
      </button>
    </div>
  );
}

function StageStrip({ plan }: { plan: PlanStage[] }) {
  return (
    <span className="ml-auto hidden items-center gap-1 sm:flex" aria-hidden>
      {plan.map((stage) => (
        <span key={stage.id} className="h-1.5 w-5 rounded-full" style={{ background: stage.kind === 'pending' || stage.kind === 'queued' ? aw.border : STATUS_TONE[stage.kind].fg }} title={`${stage.label}: ${stage.stateLabel}`} />
      ))}
    </span>
  );
}

function PlanList({ plan, onTask }: { plan: PlanStage[]; onTask: (taskId: string) => void }) {
  return (
    <ol className="px-4 pb-3" aria-label="Build stages">
      {plan.map((stage, index) => (
        <li key={stage.id} className="relative flex gap-3 pb-1">
          {index < plan.length - 1 ? <span className="absolute bottom-0 left-[6.5px] top-5 w-px" style={{ background: aw.border }} aria-hidden /> : null}
          <span className="relative z-[1] mt-[3px] flex h-3.5 w-3.5 items-center justify-center rounded-full" style={{ background: aw.surface }}>
            <StatusIcon kind={stage.kind} className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0 flex-1 pb-1.5">
            <div className="flex items-center gap-2">
              <span className="text-[12.5px] font-semibold" style={{ color: stage.kind === 'pending' ? aw.muted : aw.ink }}>{stage.label}</span>
              <span className="text-[11px]" style={{ color: STATUS_TONE[stage.kind].fg }}>{stage.stateLabel}</span>
            </div>
            {stage.tasks.length ? (
              <ul className="mt-1.5 space-y-1">
                {stage.tasks.map((task) => <TaskRow key={task.id} task={task} onClick={() => onTask(task.id)} />)}
              </ul>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function TaskRow({ task, onClick }: { task: PlanTask; onClick: () => void }) {
  const meta = [
    task.checks.total ? `${task.checks.passed}/${task.checks.total} checks passed` : null,
    task.modelTurns != null ? `${task.modelTurns} model turn${task.modelTurns === 1 ? '' : 's'}` : null,
    task.filesChanged.length ? `${task.filesChanged.length} file${task.filesChanged.length === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(' · ');
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className={`flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors hover:bg-black/[0.02] ${awFocus}`}
        style={{ borderColor: task.kind === 'failed' ? STATUS_TONE.failed.border : aw.hairline, background: aw.raised }}
        aria-label={`${task.label}: ${task.stateLabel}. Open verification details`}
      >
        <StatusIcon kind={task.kind} className="h-3 w-3" />
        <span className="min-w-0 truncate text-[12px] font-medium" style={{ color: aw.ink }}>{task.label}</span>
        <span className="shrink-0 text-[11px]" style={{ color: STATUS_TONE[task.kind].fg }}>{task.stateLabel}</span>
        {task.failedCheck ? <span className="hidden shrink-0 text-[11px] sm:inline" style={{ color: aw.danger }}>· {task.failedCheck} failed</span> : null}
        <span className="ml-auto hidden min-w-0 truncate text-[11px] md:inline" style={{ color: aw.muted }}>{meta}</span>
      </button>
    </li>
  );
}

function FailureCard({
  failure,
  number,
  latest,
  canRetry,
  canFix,
  busy,
  errors,
  onView,
  onLogs,
  onRetry,
  onAskFix,
}: {
  failure: FailureView;
  number: number;
  latest: boolean;
  canRetry: boolean;
  canFix: boolean;
  busy: boolean;
  errors: MessageRecord[];
  onView: () => void;
  onLogs: () => void;
  onRetry: () => void;
  onAskFix: () => void;
}) {
  const tone = failure.stopped ? STATUS_TONE.cancelled : failure.paused ? STATUS_TONE.blocked : STATUS_TONE.failed;
  const counts = failure.counts;
  const technical = [failure.message, ...errors.map((item) => item.body)].filter((value, index, all) => value && all.indexOf(value) === index).join('\n\n');
  return (
    <div className="border-t px-4 py-3.5" style={{ borderColor: tone.border, background: tone.bg }} role={latest ? 'alert' : undefined}>
      <p className="text-[13px] font-semibold" style={{ color: tone.fg }}>{failure.title}</p>
      <p className="mt-1 text-[13px] leading-relaxed" style={{ color: aw.ink }}>{failure.summary}</p>
      {failure.summary !== failure.explanation ? <p className="mt-0.5 text-[12.5px] leading-relaxed" style={{ color: aw.soft }}>{failure.explanation}</p> : null}
      {counts || failure.modelTurns != null ? (
        <ul className="mt-2 flex flex-wrap gap-1.5 text-[11px]" aria-label="Failure evidence">
          {counts ? <Fact label={`${counts.passed} passed`} /> : null}
          {counts?.failed ? <Fact label={`${counts.failed} failed`} danger /> : null}
          {counts?.errors ? <Fact label={`${counts.errors} errors`} danger /> : null}
          {failure.failedCheck?.exitCode != null ? <Fact label={`exit ${failure.failedCheck.exitCode}`} /> : null}
          {failure.modelTurns != null ? <Fact label={`${failure.modelTurns} model turns`} /> : null}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        {!failure.stopped ? (
          <button type="button" onClick={onView} className={secondaryButton} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.raised }}>
            <ListChecks className="h-3.5 w-3.5" aria-hidden /> View failure
          </button>
        ) : null}
        <button type="button" onClick={onLogs} className={secondaryButton} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.raised }}>
          <ScrollText className="h-3.5 w-3.5" aria-hidden /> Logs
        </button>
        {canRetry ? (
          <button type="button" onClick={onRetry} disabled={busy} className={primaryButton} style={{ background: aw.accent, color: aw.accentInk }}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden /> Retry build
          </button>
        ) : null}
        {(canFix || latest) && !failure.stopped ? (
          <button type="button" onClick={onAskFix} disabled={busy} className={secondaryButton} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.raised }}>
            <Wrench className="h-3.5 w-3.5" aria-hidden /> Ask Deplai to fix
          </button>
        ) : null}
      </div>
      {canRetry ? <p className="mt-2 text-[11px]" style={{ color: aw.muted }}>Retry rebuilds from the accepted specification as a new build in this conversation.</p> : null}
      {canFix && !failure.stopped ? <p className="mt-1 text-[11px]" style={{ color: aw.muted }}>Ask Deplai to fix starts from build {number}&apos;s stored source and repairs {failure.area ? `the ${failure.area.toLowerCase()} failure` : 'the failure'}. Build {number} stays available to inspect.</p> : null}
      {technical ? (
        <details className="mt-2.5">
          <summary className={`cursor-pointer text-[11px] font-bold uppercase tracking-wide ${awFocus}`} style={{ color: aw.muted }}>Technical details · {failure.code}</summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg p-2.5 font-mono text-[11px] leading-5" style={{ background: aw.raised, color: aw.soft }}>{technical}</pre>
        </details>
      ) : null}
    </div>
  );
}

function Fact({ label, danger = false }: { label: string; danger?: boolean }) {
  return (
    <li className="rounded-md border px-1.5 py-0.5 font-medium" style={{ borderColor: danger ? STATUS_TONE.failed.border : aw.border, color: danger ? aw.danger : aw.soft, background: aw.raised }}>{label}</li>
  );
}

function ErrorLines({ errors }: { errors: MessageRecord[] }) {
  const first = errors[0]?.body ?? '';
  return (
    <div className="mt-2">
      <p className="text-[12.5px] leading-relaxed" style={{ color: aw.danger }}>{first.split('\n')[0].slice(0, 280)}</p>
      {first.includes('\n') || errors.length > 1 ? (
        <details className="mt-2">
          <summary className={`cursor-pointer text-[11px] font-bold uppercase tracking-wide ${awFocus}`} style={{ color: aw.muted }}>Technical details</summary>
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-5" style={{ color: aw.soft }}>{errors.map((item) => item.body).join('\n\n')}</pre>
        </details>
      ) : null}
    </div>
  );
}

function ReadySummary({ workspace, execution, onInspect }: { workspace: ConversationWorkspace; execution: ExecutionRecord; onInspect: (executionId: string, tab: InspectorTab) => void }) {
  const fileCount = storedFileCount(workspace, execution);
  const revision = revisionOf(execution, workspace);
  const totals = checkTotals(checkGroups(execution, null));
  const duration = execution.diagnostics?.agentTraces.reduce((sum, trace) => sum + trace.durationMs, 0) ?? 0;
  return (
    <div className="border-t px-4 py-3.5" style={{ borderColor: aw.hairline, background: aw.raised }}>
      <p className="text-[13px] font-semibold" style={{ color: aw.ok }}>Ready to review</p>
      {execution.note ? <p className="mt-1 max-w-[68ch] text-[13px] leading-relaxed" style={{ color: aw.soft }}>{execution.note}</p> : null}
      <ul className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
        {fileCount ? <Fact label={`${fileCount} files`} /> : null}
        {revision && revision !== 'legacy' ? <Fact label={`rev ${revision.slice(0, 7)}`} /> : null}
        {totals.total ? <Fact label={`${totals.passed}/${totals.total} checks passed`} /> : null}
        {duration ? <Fact label={`${formatMs(duration)} of agent work`} /> : null}
      </ul>
      <div className="mt-3 flex flex-wrap gap-2">
        {execution.previewUrl ? (
          <button type="button" onClick={() => onInspect(execution.id, 'preview')} className={primaryButton} style={{ background: aw.accent, color: aw.accentInk }}>
            <Eye className="h-3.5 w-3.5" aria-hidden /> Preview
          </button>
        ) : null}
        <button type="button" onClick={() => onInspect(execution.id, 'files')} className={secondaryButton} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.surface }}>
          <FileCode2 className="h-3.5 w-3.5" aria-hidden /> Files
        </button>
        <button type="button" onClick={() => onInspect(execution.id, 'checks')} className={secondaryButton} style={{ borderColor: aw.borderStrong, color: aw.ink, background: aw.surface }}>
          <ListChecks className="h-3.5 w-3.5" aria-hidden /> Checks
        </button>
      </div>
    </div>
  );
}
