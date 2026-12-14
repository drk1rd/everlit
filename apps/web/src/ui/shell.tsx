import { Link, useRouterState } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { get, type ApprovalView } from '../lib/api';
import { useLiveStatus } from '../lib/context';
import { cx } from './kit';

const NAV = [
  { to: '/', label: 'Home', icon: 'M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z' },
  { to: '/sessions', label: 'Sessions', icon: 'M4 6h16M4 12h16M4 18h10' },
  { to: '/sessions/new', label: 'New', icon: 'M12 5v14M5 12h14' },
  { to: '/approvals', label: 'Approvals', icon: 'M5 13l4 4L19 7' },
  { to: '/queue', label: 'Queue', icon: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' },
  { to: '/repos', label: 'Repos', icon: 'M4 4h16v16H4zM4 9h16M9 20V9' },
  { to: '/reports', label: 'Reports', icon: 'M7 3h7l5 5v13H7zM14 3v5h5' },
  { to: '/devices', label: 'Devices', icon: 'M4 5h16v11H4zM2 19h20' },
  {
    to: '/settings',
    label: 'Settings',
    icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 2.9-1.2V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  },
] as const;

/** Phone tab bar: the four most used places plus More. */
const TABS = ['/', '/sessions', '/sessions/new', '/approvals'] as const;

function Icon({ d }: { d: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={d} />
    </svg>
  );
}

function useActive() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (to: string) =>
    to === '/'
      ? path === '/'
      : to === '/sessions'
        ? path === '/sessions' || /^\/sessions\/(?!new)/.test(path)
        : path.startsWith(to);
}

export function Shell({ children }: { children: ReactNode }) {
  const active = useActive();
  const live = useLiveStatus();
  const approvals = useQuery({
    queryKey: ['approvals'],
    queryFn: () => get<{ approvals: ApprovalView[] }>('/v1/approvals'),
  });
  const pending = approvals.data?.approvals.length ?? 0;

  return (
    <div className="min-h-dvh bg-black text-neutral-200">
      {/* Desktop sidebar: text only, the active page marked by a white rule. */}
      <aside className="fixed inset-y-0 left-0 hidden w-52 flex-col border-r border-neutral-900 bg-black py-6 md:flex">
        <Link
          to="/"
          className="mb-8 px-5 font-mono text-sm font-semibold tracking-[0.3em] text-white"
        >
          EVERLIT
        </Link>
        <nav>
          {NAV.map((n) => (
            <Link
              key={n.to}
              to={n.to}
              className={cx(
                'flex items-center border-l-2 px-5 py-1.5 text-sm',
                active(n.to)
                  ? 'border-white text-white'
                  : 'border-transparent text-neutral-500 hover:text-neutral-200',
              )}
            >
              <span className="flex-1">{n.label}</span>
              {n.to === '/approvals' && pending > 0 && (
                <span className="bg-white px-1.5 font-mono text-[11px] font-semibold text-black tabular-nums">
                  {pending}
                </span>
              )}
            </Link>
          ))}
        </nav>
        <div className="mt-auto flex items-center gap-2 px-5 font-mono text-[11px] tracking-wide text-neutral-600 uppercase">
          <span className={cx('size-1.5', live === 'open' ? 'bg-neutral-300' : 'bg-neutral-700')} />
          {live === 'open'
            ? 'Live'
            : live === 'connecting'
              ? 'Connecting'
              : 'Offline, reconnecting'}
        </div>
      </aside>

      <div className="md:pl-52">
        <main className="mx-auto w-full max-w-4xl px-4 pt-6 pb-28 md:px-10 md:pt-10 md:pb-12">
          {live !== 'open' && (
            <div className="mb-3 border border-neutral-800 px-3 py-1.5 font-mono text-[11px] text-neutral-400 uppercase md:hidden">
              {live === 'connecting' ? 'Connecting…' : 'Offline, reconnecting…'}
            </div>
          )}
          {children}
        </main>
      </div>

      {/* Phone tab bar */}
      <nav className="fixed inset-x-0 bottom-0 z-20 flex border-t border-neutral-800 bg-black pb-[env(safe-area-inset-bottom)] md:hidden">
        {TABS.map((to) => {
          const n = NAV.find((x) => x.to === to)!;
          return (
            <Link
              key={to}
              to={to}
              className={cx(
                'relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px]',
                active(to) ? 'text-white' : 'text-neutral-500',
              )}
            >
              <Icon d={n.icon} />
              {n.label}
              {to === '/approvals' && pending > 0 && (
                <span className="absolute top-1 right-[calc(50%-18px)] bg-white px-1 font-mono text-[10px] font-semibold text-black">
                  {pending}
                </span>
              )}
            </Link>
          );
        })}
        <Link
          to="/more"
          className={cx(
            'flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px]',
            active('/more') ? 'text-white' : 'text-neutral-500',
          )}
        >
          <Icon d="M5 12h.01M12 12h.01M19 12h.01" />
          More
        </Link>
      </nav>
    </div>
  );
}

export function MoreMenu() {
  return (
    <div className="space-y-1">
      {NAV.filter((n) => !(TABS as readonly string[]).includes(n.to)).map((n) => (
        <Link
          key={n.to}
          to={n.to}
          className="flex items-center gap-3 border border-neutral-800 bg-black px-4 py-3.5 text-neutral-100"
        >
          <Icon d={n.icon} />
          {n.label}
        </Link>
      ))}
    </div>
  );
}
