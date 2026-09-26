'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowUpCircle,
  Blocks,
  ChevronRight,
  CircleHelp,
  Globe,
  Info,
  LogOut,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { LOGIN_HREF } from '@/lib/auth-providers';

type MenuItem =
  | { kind: 'link'; href: string; label: string; icon: LucideIcon; hint?: string; chevron?: boolean }
  | { kind: 'action'; id: 'logout'; label: string; icon: LucideIcon };

const SECTIONS: MenuItem[][] = [
  [
    { kind: 'link', href: '/dashboard/settings', label: 'Settings', icon: Settings, hint: 'Ctrl+Shift+,' },
    { kind: 'link', href: '/dashboard/settings', label: 'Language', icon: Globe },
    { kind: 'link', href: '/dashboard/documentation', label: 'Get help', icon: CircleHelp },
  ],
  [
    { kind: 'link', href: '/dashboard/billing', label: 'Upgrade plan', icon: ArrowUpCircle },
    { kind: 'link', href: '/dashboard/integrations', label: 'Get apps and extensions', icon: Blocks },
    { kind: 'link', href: '/dashboard/documentation', label: 'Learn more', icon: Info, chevron: true },
  ],
  [{ kind: 'action', id: 'logout', label: 'Log out', icon: LogOut }],
];

const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/25 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0b0f14]';

export function AccountMenu({
  userName,
  userEmail,
  className = '',
  panelClassName = '',
  trigger,
  onNavigate,
}: {
  userName: string;
  userEmail?: string;
  className?: string;
  panelClassName?: string;
  trigger: (api: { open: boolean; menuId: string; toggle: () => void }) => ReactNode;
  onNavigate?: (href: string) => void;
}) {
  const router = useRouter();
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const email = userEmail?.trim() || undefined;
  const heading = email || userName || 'Account';

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const logout = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
      router.push(LOGIN_HREF);
    } catch {
      setSigningOut(false);
    }
  };

  const itemClass = `flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] text-[#F2F3F0] transition-colors hover:bg-white/[0.06] ${focusRing}`;

  return (
    <div ref={rootRef} className={`relative ${className}`.trim()}>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label="Account"
          className={`absolute bottom-[calc(100%+8px)] left-0 z-50 w-[min(100vw-2rem,280px)] overflow-hidden rounded-2xl border border-white/10 bg-[#12151c] py-1.5 text-[#F2F3F0] shadow-[0_16px_40px_rgba(0,0,0,0.45)] ${panelClassName}`.trim()}
        >
          <p className="truncate px-3.5 pb-2 pt-2.5 text-[12px] text-white/45">{heading}</p>
          {SECTIONS.map((section, sectionIndex) => (
            <div key={sectionIndex}>
              {sectionIndex > 0 ? <div className="my-1.5 border-t border-white/10" /> : null}
              <div className="px-1.5">
                {section.map((item) => {
                  const Icon = item.icon;
                  if (item.kind === 'action') {
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        disabled={signingOut}
                        className={itemClass}
                        onClick={() => { void logout(); }}
                      >
                        <Icon className="h-4 w-4 shrink-0 opacity-70" />
                        <span className="min-w-0 flex-1">{signingOut ? 'Signing out…' : item.label}</span>
                      </button>
                    );
                  }
                  return (
                    <Link
                      key={`${item.label}-${item.href}`}
                      href={item.href}
                      role="menuitem"
                      className={itemClass}
                      onClick={() => {
                        setOpen(false);
                        onNavigate?.(item.href);
                      }}
                    >
                      <Icon className="h-4 w-4 shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1">{item.label}</span>
                      {item.hint ? (
                        <kbd className="shrink-0 font-mono text-[10px] text-white/35">{item.hint}</kbd>
                      ) : null}
                      {item.chevron ? <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-45" /> : null}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {trigger({ open, menuId, toggle: () => setOpen((value) => !value) })}
    </div>
  );
}
