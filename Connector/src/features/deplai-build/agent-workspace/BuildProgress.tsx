'use client';

import { useEffect, useState } from 'react';
import { clockLabels, type ExecutionPresentation, type TimelineState } from '@/lib/deplai-build/execution-progress';
import { aw, awSans } from './tokens';

const mark: Record<TimelineState, string> = {
  done: '✓',
  current: '●',
  queued: '○',
  failed: '×',
  blocked: '–',
};

export function BuildProgress({ presentation }: { presentation: ExecutionPresentation }) {
  const [now, setNow] = useState(() => Date.now());
  const ticking = presentation.liveness === 'alive' || presentation.liveness === 'delayed' || presentation.liveness === 'stale';
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  const clock = clockLabels(presentation, now);
  const elapsed = clock.elapsedLabel ?? presentation.elapsedLabel;
  const activity = clock.activityLabel ?? presentation.activityLabel;
  const heartbeat = presentation.liveness === 'stale' || presentation.liveness === 'delayed' ? clock.heartbeatLabel : presentation.heartbeatLabel;
  return (
    <section
      aria-live="polite"
      className="max-w-[520px] rounded-2xl border px-4 py-3"
      style={{ borderColor: aw.border, background: aw.surface, fontFamily: awSans }}
    >
      <p className="text-[10px] font-bold uppercase tracking-[0.16em]" style={{ color: aw.eyebrow }}>{presentation.eyebrow}</p>
      <div className="mt-1.5 flex items-start gap-2">
        {presentation.spinner ? <span className="mt-1.5 h-1.5 w-1.5 shrink-0 animate-pulse rounded-full motion-reduce:animate-none" style={{ background: aw.forest }} /> : null}
        <div className="min-w-0">
          <p className="text-[13px] font-semibold" style={{ color: aw.ink }}>{presentation.headline}</p>
          {presentation.detail ? <p className="mt-1 text-[12px] leading-relaxed" style={{ color: aw.soft }}>{presentation.detail}</p> : null}
        </div>
      </div>
      {elapsed || activity || heartbeat ? (
        <p className="mt-2 text-[11px]" style={{ color: aw.muted }}>
          {[elapsed, activity, heartbeat].filter(Boolean).join(' · ')}
        </p>
      ) : null}
      {presentation.failure ? (
        <p className="mt-2 text-[12px] leading-relaxed" style={{ color: aw.soft }}>
          {presentation.failure.lastActivity ? `Last activity: ${presentation.failure.lastActivity}` : null}
          {presentation.failure.modelTurns != null ? `${presentation.failure.lastActivity ? ' · ' : ''}${presentation.failure.modelTurns} model turns` : null}
        </p>
      ) : null}
      {presentation.timeline.length ? (
        <ul className="mt-3 space-y-1">
          {presentation.timeline.map((item) => (
            <li key={item.id} className="flex items-center gap-2 text-[12px]" style={{ color: item.state === 'current' ? aw.ink : aw.muted, paddingLeft: item.depth ? 16 : 0 }}>
              <span aria-hidden className="w-3 text-center">{mark[item.state]}</span>
              <span>{item.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
