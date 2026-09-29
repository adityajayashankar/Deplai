'use client';

import { AlertTriangle, Check, Circle, CircleDashed, CirclePause, CircleStop, History, Loader2, X } from 'lucide-react';
import type { StatusKind } from './workspace-model';
import { aw } from './tokens';

export const STATUS_TONE: Record<StatusKind, { fg: string; bg: string; border: string }> = {
  running: { fg: aw.info, bg: '#E6EEF3', border: '#CBDAE5' },
  success: { fg: aw.ok, bg: aw.mint, border: aw.mintBorder },
  warning: { fg: aw.warn, bg: '#F3EBDD', border: '#E4D5BC' },
  failed: { fg: aw.danger, bg: '#F4E4E1', border: '#E6CBC6' },
  pending: { fg: aw.muted, bg: aw.surface, border: aw.border },
  queued: { fg: aw.soft, bg: aw.surface, border: aw.border },
  blocked: { fg: aw.warn, bg: '#F3EBDD', border: '#E4D5BC' },
  cancelled: { fg: aw.soft, bg: '#ECEAE2', border: aw.border },
  stale: { fg: aw.warn, bg: '#F6F0E4', border: '#E4D5BC' },
};

export function StatusIcon({ kind, className = 'h-3.5 w-3.5' }: { kind: StatusKind; className?: string }) {
  const color = STATUS_TONE[kind].fg;
  const props = { className: `${className} shrink-0`, style: { color }, 'aria-hidden': true } as const;
  switch (kind) {
    case 'running': return <Loader2 {...props} className={`${props.className} animate-spin motion-reduce:animate-none`} />;
    case 'success': return <Check {...props} strokeWidth={2.75} />;
    case 'failed': return <X {...props} strokeWidth={2.75} />;
    case 'warning': return <AlertTriangle {...props} />;
    case 'queued': return <CircleDashed {...props} />;
    case 'blocked': return <CirclePause {...props} />;
    case 'cancelled': return <CircleStop {...props} />;
    case 'stale': return <History {...props} />;
    default: return <Circle {...props} />;
  }
}

export function StatusBadge({ kind, label, compact = false }: { kind: StatusKind; label: string; compact?: boolean }) {
  const tone = STATUS_TONE[kind];
  return (
    <span
      className={`inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border font-semibold ${compact ? 'px-2 py-0.5 text-[10.5px]' : 'px-2.5 py-1 text-[11px]'}`}
      style={{ color: tone.fg, background: tone.bg, borderColor: tone.border }}
    >
      <StatusIcon kind={kind} className={compact ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
      <span className="truncate">{label}</span>
    </span>
  );
}

export function StatusDot({ kind, label }: { kind: StatusKind; label: string }) {
  return (
    <span className="relative inline-flex h-2 w-2 shrink-0" role="img" aria-label={label} title={label}>
      {kind === 'running' ? <span className="absolute inset-0 animate-ping rounded-full opacity-50 motion-reduce:animate-none" style={{ background: STATUS_TONE[kind].fg }} /> : null}
      <span className="relative h-2 w-2 rounded-full" style={{ background: kind === 'pending' ? aw.borderStrong : STATUS_TONE[kind].fg }} />
    </span>
  );
}

export function Skeleton({ className }: { className: string }) {
  return <div className={`animate-pulse rounded motion-reduce:animate-none ${className}`} style={{ background: aw.border }} aria-hidden />;
}
