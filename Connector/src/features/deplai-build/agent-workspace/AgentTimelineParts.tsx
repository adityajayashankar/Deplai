'use client';

import type { KeyboardEvent, ReactNode } from 'react';
import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Info,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import { DeplaiLogo } from '@/components/deplai-logo';
import { aw, awFocus, awSans } from './tokens';

type NoticeTone = 'error' | 'warning' | 'info' | 'success';

const noticeTone: Record<
  NoticeTone,
  { iconBg: string; iconInk: string; Icon: typeof X }
> = {
  error: { iconBg: aw.danger, iconInk: '#FFFFFF', Icon: X },
  warning: { iconBg: aw.warn, iconInk: '#FFFFFF', Icon: AlertTriangle },
  info: { iconBg: aw.info, iconInk: '#FFFFFF', Icon: Info },
  success: { iconBg: aw.ok, iconInk: '#FFFFFF', Icon: Check },
};

/** Shared shell for responses, notices, and errors in the agent timeline. */
export function AgentNoticeCard({
  tone,
  title,
  body,
  detail,
  actions,
  role,
}: {
  tone: NoticeTone;
  title: string;
  body: string;
  detail?: string;
  actions?: ReactNode;
  role?: 'alert' | 'status';
}) {
  const { iconBg, iconInk, Icon } = noticeTone[tone];
  return (
    <div
      className="rounded-2xl border px-4 py-3.5"
      style={{ borderColor: aw.border, background: aw.surface, fontFamily: awSans }}
      role={role ?? (tone === 'error' ? 'alert' : 'status')}
    >
      <div className="mb-2 flex items-center gap-2.5">
        <span
          className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full"
          style={{ background: iconBg, color: iconInk }}
          aria-hidden
        >
          <Icon className="h-2.5 w-2.5" strokeWidth={3} />
        </span>
        <p className="text-[13px] font-semibold leading-none" style={{ color: aw.ink }}>{title}</p>
      </div>
      <p className="text-[13px] leading-relaxed" style={{ color: aw.soft }}>{body}</p>
      {detail ? (
        <details className="mt-2.5">
          <summary className="cursor-pointer text-[11px] font-bold uppercase tracking-wide" style={{ color: aw.muted }}>
            Technical detail
          </summary>
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-5" style={{ color: aw.soft }}>{detail}</pre>
        </details>
      ) : null}
      {actions ? <div className="mt-3 flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

function Mark({ kind, initials }: { kind: 'you' | 'agent'; initials?: string }) {
  if (kind === 'you') {
    return (
      <div
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-bold tracking-tight"
        style={{ background: aw.userAvatar, color: aw.userInk }}
      >
        {initials || 'YO'}
      </div>
    );
  }
  return (
    <div
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
      style={{ background: aw.agentAvatar, color: aw.agentInk }}
      aria-hidden
    >
      <DeplaiLogo showWordmark={false} size={16} />
    </div>
  );
}

function Identity({ kind }: { kind: 'you' | 'agent' }) {
  return (
    <div className="mb-2 flex items-center gap-1.5">
      <span className="text-[10px] font-bold uppercase tracking-[0.1em]" style={{ color: aw.muted }}>
        {kind === 'you' ? 'You' : 'DeplAI'}
      </span>
    </div>
  );
}

export function AgentWorkingBanner({ label }: { label: string }) {
  return (
    <AgentNoticeCard
      tone="info"
      title="Working"
      body={label}
      actions={
        <div className="flex items-center gap-1.5" aria-hidden>
          <span className="h-1.5 w-1.5 animate-bounce rounded-full motion-reduce:animate-none" style={{ background: aw.muted }} />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full motion-reduce:animate-none" style={{ background: aw.muted, animationDelay: '0.15s' }} />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full motion-reduce:animate-none" style={{ background: aw.muted, animationDelay: '0.3s' }} />
        </div>
      }
    />
  );
}

export function UserBubble({ children, initials }: { children: ReactNode; initials?: string }) {
  return (
    <article className="flex gap-4" style={{ fontFamily: awSans }}>
      <Mark kind="you" initials={initials} />
      <div className="min-w-0 flex-1 pt-1">
        <Identity kind="you" />
        <div className="text-[13px] leading-relaxed" style={{ color: aw.soft }}>{children}</div>
      </div>
    </article>
  );
}

export function AgentTurn({ children }: { children: ReactNode }) {
  return (
    <article className="flex gap-4" style={{ fontFamily: awSans }}>
      <Mark kind="agent" />
      <div className="min-w-0 flex-1 pt-1">
        <Identity kind="agent" />
        <div className="text-[13px] leading-relaxed" style={{ color: aw.soft }}>{children}</div>
      </div>
    </article>
  );
}

export function AgentProse({ children }: { children: ReactNode }) {
  return <AgentTurn>{children}</AgentTurn>;
}

export function FileActivity({ verb, path, lines }: { verb: string; path: string; lines?: number }) {
  const name = path.split('/').pop() || path;
  const folder = path.slice(0, Math.max(0, path.length - name.length));
  return (
    <span
      className="grid w-full grid-cols-[4.75rem_minmax(0,1fr)_auto] items-baseline gap-3 rounded-xl border px-3 py-2.5 text-left"
      style={{ borderColor: aw.border, background: aw.surface }}
    >
      <span className="text-[10px] font-bold uppercase tracking-wider" style={{ color: aw.muted }}>{verb}</span>
      <span className="min-w-0 break-all font-mono text-[12px] leading-5" title={path}>
        <span style={{ color: aw.muted }}>{folder}</span>
        <span style={{ color: aw.ink }}>{name}</span>
      </span>
      <span className="whitespace-nowrap text-right text-[11px]" style={{ color: aw.muted }}>{lines ? `${lines} lines` : ''}</span>
    </span>
  );
}

export function CommandActivity({
  command,
  summary,
  output,
  durationLabel,
}: {
  command: string;
  summary?: string;
  output?: string;
  durationLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="overflow-hidden rounded-xl border" style={{ borderColor: aw.border, background: aw.surface }}>
      <button type="button" className={`flex w-full items-center gap-2 px-3 py-2.5 text-left ${awFocus}`} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Terminal className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} />
        <code className="min-w-0 flex-1 truncate font-mono text-[12px]" style={{ color: aw.ink }}>{command}</code>
        {durationLabel ? <span className="shrink-0 text-[11px]" style={{ color: aw.muted }}>{durationLabel}</span> : null}
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} />}
      </button>
      {summary && !open ? (
        <p className="border-t px-3 py-2 text-[12px]" style={{ borderColor: aw.border, color: aw.soft }}>{summary}</p>
      ) : null}
      {open && output ? (
        <pre className="max-h-56 overflow-auto border-t px-3 py-2 font-mono text-[11px] leading-relaxed" style={{ borderColor: aw.deep, color: aw.codeText, background: aw.codeBg }}>
          {output}
        </pre>
      ) : null}
    </div>
  );
}

export function SecurityActivity({
  items,
  onView,
}: {
  items: Array<{ label: string; state: 'ok' | 'warn' | 'fail' | 'pending'; detail?: string }>;
  onView?: () => void;
}) {
  return (
    <div className="rounded-2xl border px-4 py-3.5" style={{ borderColor: aw.border, background: aw.surface, fontFamily: awSans }}>
      <div className="mb-2 flex items-center gap-2.5">
        <span
          className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full"
          style={{ background: aw.ok, color: '#FFFFFF' }}
          aria-hidden
        >
          <ShieldCheck className="h-2.5 w-2.5" strokeWidth={2.5} />
        </span>
        <p className="text-[13px] font-semibold leading-none" style={{ color: aw.ink }}>Security analysis</p>
      </div>
      <ul className="space-y-1.5">
        {items.map((item) => (
          <li key={item.label} className="flex items-center justify-between gap-3 text-[13px] leading-relaxed">
            <span style={{ color: aw.soft }}>{item.label}</span>
            <span style={{ color: item.state === 'ok' ? aw.ok : item.state === 'warn' ? aw.warn : item.state === 'fail' ? aw.danger : aw.muted }}>
              {item.detail || (item.state === 'ok' ? 'Passed' : item.state === 'warn' ? 'Warnings' : item.state === 'fail' ? 'Failed' : 'Pending')}
            </span>
          </li>
        ))}
      </ul>
      {onView ? (
        <button type="button" onClick={onView} className={`mt-3 text-[12px] font-medium underline-offset-2 hover:underline ${awFocus}`} style={{ color: aw.accent }}>
          View findings
        </button>
      ) : null}
    </div>
  );
}

export function AgentQuestionCard({
  title,
  index,
  options,
  selectedId,
  onSelect,
  disabled,
}: {
  title: string;
  body?: string;
  index?: number;
  options: Array<{ id: string; label: string; detail?: string; recommended?: boolean }>;
  selectedId?: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
}) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || !options.length) return;
    if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = Math.max(0, options.findIndex((option) => option.id === selectedId));
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? options.length - 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? (current - 1 + options.length) % options.length
          : (current + 1) % options.length;
    const next = options[nextIndex];
    if (next) onSelect(next.id);
  };

  return (
    <fieldset className="min-w-0 border-0 p-0">
      <legend className="mb-3 flex items-baseline gap-3">
        <span className="text-[11px] font-bold tracking-[0.14em]" style={{ color: aw.eyebrow }}>
          {String((index ?? 0) + 1).padStart(2, '0')}
        </span>
        <span className="min-w-0 text-[15px] font-medium leading-6" style={{ color: aw.ink }}>{title}</span>
      </legend>
      <div role="radiogroup" aria-label={title} className="flex flex-col gap-2" onKeyDown={move}>
        {options.map((opt) => {
          const selected = selectedId === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onSelect(opt.id)}
              className={`w-full rounded-xl border p-4 text-left transition-colors duration-200 motion-reduce:transition-none disabled:cursor-default ${awFocus} ${selected ? 'border-[#D5DED8] bg-[#E4EBE5] shadow-[0_4px_20px_-4px_rgba(24,38,31,0.06)]' : 'border-[#E0DCD1] bg-[#F5F4EC] hover:border-[#C4C0B5]'}`}
            >
              <div className="flex items-start gap-3">
                <span
                  className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border"
                  style={{
                    borderColor: selected ? aw.accent : '#B8C0BC',
                    background: selected ? aw.accent : 'transparent',
                  }}
                  aria-hidden
                >
                  {selected ? <span className="h-1.5 w-1.5 rounded-full bg-white" /> : null}
                </span>
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-bold leading-5 break-words" style={{ color: aw.ink }}>{opt.label}</span>
                    {opt.recommended ? (
                      <span className="text-[10px] font-bold uppercase tracking-[0.12em]" style={{ color: aw.eyebrow }}>
                        Recommended
                      </span>
                    ) : null}
                  </span>
                  {opt.detail ? (
                    <span className="mt-1 block text-[13px] leading-snug break-words" style={{ color: aw.soft }}>{opt.detail}</span>
                  ) : null}
                </span>
              </div>
            </button>
          );
        })}
      </div>
      {disabled && selectedId ? (
        <p className="mt-3 text-[11px] font-bold uppercase tracking-[0.12em]" style={{ color: aw.ok }}>Answered</p>
      ) : null}
    </fieldset>
  );
}

export function AgentApprovalCard({
  title,
  body,
  onCancel,
  onApprove,
  disabled,
  approveLabel = 'Approve',
}: {
  title: string;
  body: string;
  onCancel: () => void;
  onApprove: () => void;
  disabled?: boolean;
  approveLabel?: string;
}) {
  return (
    <div className="overflow-hidden rounded-2xl border" style={{ borderColor: aw.border, background: aw.raised }}>
      <div className="border-b px-4 py-3 text-[13px] font-medium" style={{ borderColor: aw.border, color: aw.ink }}>{title}</div>
      <p className="px-4 py-3 text-[14px] leading-relaxed" style={{ color: aw.soft }}>{body}</p>
      <div className="flex justify-end gap-2 border-t px-4 py-3" style={{ borderColor: aw.border }}>
        <button type="button" disabled={disabled} onClick={onCancel} className={`rounded-lg border px-3 py-2 text-[13px] ${awFocus}`} style={{ borderColor: aw.border, color: aw.soft, background: aw.surface }}>Cancel</button>
        <button type="button" disabled={disabled} onClick={onApprove} className={`rounded-lg px-3 py-2 text-[13px] font-semibold ${awFocus}`} style={{ background: aw.accent, color: aw.accentInk }}>{approveLabel}</button>
      </div>
    </div>
  );
}

export function AgentCompletion({
  title,
  points,
  actions,
}: {
  title: string;
  points: string[];
  actions?: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div className="overflow-hidden rounded-2xl border" style={{ borderColor: aw.border, background: aw.surface, fontFamily: awSans }}>
      <button
        type="button"
        className={`flex w-full items-center gap-2.5 px-4 py-3.5 text-left ${awFocus}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span
          className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full"
          style={{ background: aw.ok, color: '#FFFFFF' }}
          aria-hidden
        >
          <Check className="h-2.5 w-2.5" strokeWidth={3} />
        </span>
        <p className="min-w-0 flex-1 text-[13px] font-semibold leading-none" style={{ color: aw.ink }}>{title}</p>
        {open ? <ChevronDown className="h-4 w-4 shrink-0" style={{ color: aw.muted }} /> : <ChevronRight className="h-4 w-4 shrink-0" style={{ color: aw.muted }} />}
      </button>
      {open ? (
        <div className="border-t px-4 pb-4 pt-3" style={{ borderColor: aw.border }}>
          <ul className="space-y-1.5">
            {points.map((point) => (
              <li key={point} className="flex gap-2 text-[13px] leading-relaxed" style={{ color: aw.soft }}>
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: aw.ok }} aria-hidden />
                <span>{point}</span>
              </li>
            ))}
          </ul>
          {actions ? <div className="mt-3 flex flex-wrap gap-2">{actions}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

export function AgentErrorCard({ title, body, detail }: { title: string; body: string; detail?: string }) {
  return <AgentNoticeCard tone="error" title={title} body={body} detail={detail} />;
}

export function AgentWarningCard({ title, body, actions }: { title: string; body: string; actions?: ReactNode }) {
  return <AgentNoticeCard tone="warning" title={title} body={body} actions={actions} />;
}

export function JumpToLatest({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full border px-3 py-1.5 text-[12px] font-medium ${awFocus}`}
      style={{ borderColor: aw.border, background: aw.raised, color: aw.ink, boxShadow: aw.shadowSoft }}
    >
      Jump to latest
    </button>
  );
}
