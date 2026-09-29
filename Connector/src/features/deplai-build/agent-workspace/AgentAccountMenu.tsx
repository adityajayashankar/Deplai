'use client';

import { ChevronDown } from 'lucide-react';
import { AccountMenu } from '@/features/workspace/AccountMenu';
import { aw, awFocus, awSans } from './tokens';

export function AgentAccountMenu({
  userName,
  userEmail,
  planName,
  initials,
}: {
  userName: string;
  userEmail?: string;
  planName?: string | null;
  initials: string;
}) {
  return (
    <AccountMenu
      userName={userName}
      userEmail={userEmail}
      className="w-full"
      panelClassName="!bg-[#18261F] !border-[rgba(255,255,255,0.08)]"
      trigger={({ open, menuId, toggle }) => (
        <button
          type="button"
          className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors hover:bg-black/[0.03] ${awFocus}`}
          style={{ fontFamily: awSans }}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={toggle}
        >
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
            style={{ background: aw.userAvatar, color: aw.userInk }}
          >
            {initials}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium" style={{ color: aw.text }}>{userName || 'You'}</p>
            <p className="min-h-[1lh] truncate text-[11px]" style={{ color: aw.muted }}>
              {planName ? `${planName} plan` : null}
            </p>
          </div>
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
            style={{ color: aw.muted }}
            aria-hidden
          />
        </button>
      )}
    />
  );
}
