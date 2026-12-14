import { Link } from '@tanstack/react-router';
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';
import type { SessionView } from '../lib/api';

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export const money = (n: number) => `$${n.toFixed(2)}`;

export function ago(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) {
    const f = -s;
    if (f < 3600) return `in ${Math.max(1, Math.round(f / 60))} min`;
    if (f < 86_400) return `in ${Math.round(f / 3600)} h`;
    return new Date(iso).toLocaleString();
  }
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

export function stateLabel(s: Pick<SessionView, 'state' | 'wait_reason'>): string {
  // Running (still holding its slot), but blocked on the owner.
  if (s.state === 'running' && s.wait_reason === 'question') return 'Needs your reply';
  if (s.state === 'running' && s.wait_reason === 'approval') return 'Needs approval';
  if (s.state === 'waiting') {
    return (
      (
        {
          approval: 'Needs approval',
          question: 'Waiting for you',
          laptop: 'Waiting on laptop',
        } as Record<string, string>
      )[s.wait_reason ?? ''] ?? 'Waiting'
    );
  }
  return (
    (
      {
        queued: 'Queued',
        starting: 'Starting',
        running: 'Running',
        ready_for_review: 'Ready for review',
        merged: 'Merged',
        closed: 'Closed',
        failed: 'Failed',
        cancelled: 'Cancelled',
      } as Record<string, string>
    )[s.state] ?? s.state
  );
}

export function needsOwner(s: SessionView): boolean {
  return (
    s.state === 'waiting' ||
    s.state === 'ready_for_review' ||
    s.state === 'failed' ||
    (s.state === 'running' && !!s.wait_reason)
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

const tone: Record<string, string> = {
  running: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
  starting: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
  waiting: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  ready_for_review: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  failed: 'bg-red-500/15 text-red-300 ring-red-500/30',
  queued: 'bg-neutral-500/15 text-neutral-300 ring-neutral-500/30',
};

export function StateBadge({ s }: { s: Pick<SessionView, 'state' | 'wait_reason'> }) {
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset',
        (s.state === 'running' && s.wait_reason ? tone.waiting : tone[s.state]) ??
          'bg-neutral-500/10 text-neutral-400 ring-neutral-500/20',
      )}
    >
      {(s.state === 'running' || s.state === 'starting') && !s.wait_reason && (
        <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
      )}
      {stateLabel(s)}
    </span>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('rounded-xl border border-neutral-800 bg-neutral-900/60', className)}>
      {children}
    </div>
  );
}

export function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-wide text-neutral-400 uppercase">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function PageTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <h1 className="min-w-0 truncate text-xl font-semibold text-neutral-50">{children}</h1>
      {action}
    </div>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  size?: 'sm' | 'md';
};

export function Button({ variant = 'secondary', size = 'md', className, ...rest }: BtnProps) {
  return (
    <button
      {...rest}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2 text-sm',
        variant === 'primary' && 'bg-amber-400 text-neutral-950 hover:bg-amber-300',
        variant === 'secondary' && 'bg-neutral-800 text-neutral-100 hover:bg-neutral-700',
        variant === 'danger' && 'bg-red-500/15 text-red-300 hover:bg-red-500/25',
        variant === 'ghost' && 'text-neutral-300 hover:bg-neutral-800',
        className,
      )}
    />
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-neutral-200">{label}</span>
      {children}
      {hint ? <span className="block text-xs text-neutral-500">{hint}</span> : null}
    </label>
  );
}

const inputCls =
  'w-full min-w-0 rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-amber-400 focus:outline-none';

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(inputCls, props.className)} />;
}

export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cx(inputCls, 'font-[inherit]', props.className)} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx(inputCls, props.className)} />;
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-neutral-800 px-4 py-8 text-center text-sm text-neutral-500">
      {children}
    </div>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-300">
      {(error as Error).message}
    </p>
  );
}

export function Spinner() {
  return (
    <span className="inline-block size-4 animate-spin rounded-full border-2 border-neutral-600 border-t-amber-400" />
  );
}

/** One session as a row (lists, home). */
export function SessionRow({ s }: { s: SessionView }) {
  return (
    <Link
      to="/sessions/$id"
      params={{ id: s.id }}
      className="flex items-start gap-3 border-b border-neutral-800/80 px-3 py-3 last:border-0 hover:bg-neutral-800/40"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-neutral-100">{s.name}</span>
          <span className="truncate text-xs text-neutral-500">{s.repo_full_name}</span>
        </div>
        <p className="mt-0.5 line-clamp-1 text-sm text-neutral-400">{s.prompt}</p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <StateBadge s={s} />
        <span className="text-xs text-neutral-500">
          {money(s.cost_usd)} · {ago(s.ended_at ?? s.started_at ?? s.created_at)}
        </span>
      </div>
    </Link>
  );
}

/** Inline markdown: `code` and **bold**, as React text (never HTML from the agent). */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/);
  return (
    <>
      {parts.map((t, i) =>
        t.startsWith('`') && t.endsWith('`') && t.length > 2 ? (
          <code key={i} className="rounded bg-neutral-800/80 px-1 py-0.5 font-mono text-[0.88em]">
            {t.slice(1, -1)}
          </code>
        ) : t.startsWith('**') && t.endsWith('**') && t.length > 4 ? (
          <strong key={i} className="font-semibold text-neutral-50">
            {t.slice(2, -2)}
          </strong>
        ) : (
          t
        ),
      )}
    </>
  );
}

/** One prose block: headings, bullet and numbered lists, and paragraphs. */
function Blocks({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flushPara = () => {
    if (para.length)
      out.push(
        <p key={out.length} className="break-words whitespace-pre-wrap">
          <Inline text={para.join('\n')} />
        </p>,
      );
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const Tag = list.ordered ? 'ol' : 'ul';
    out.push(
      <Tag
        key={out.length}
        className={cx('space-y-1 pl-5', list.ordered ? 'list-decimal' : 'list-disc')}
      >
        {list.items.map((it, i) => (
          <li key={i} className="break-words">
            <Inline text={it} />
          </li>
        ))}
      </Tag>,
    );
    list = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const num = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (h) {
      flushPara();
      flushList();
      out.push(
        <div key={out.length} className="pt-1 text-sm font-semibold tracking-wide text-neutral-300">
          <Inline text={h[2]!} />
        </div>,
      );
    } else if (bullet || num) {
      flushPara();
      const ordered = !!num;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push((bullet ?? num)![1]!);
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return <>{out}</>;
}

/** Agent text: a safe subset of markdown and fenced code blocks, no HTML from the agent. */
export function Prose({ text }: { text: string }) {
  const parts = text.split(/```[\w-]*\n?/);
  return (
    <div className="space-y-2 text-[15px] leading-relaxed text-neutral-100">
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <pre
            key={i}
            className="overflow-x-auto rounded-lg bg-neutral-950 p-3 text-[13px] text-neutral-200"
          >
            <code>{p.replace(/\n$/, '')}</code>
          </pre>
        ) : (
          p.trim() && <Blocks key={i} text={p.trim()} />
        ),
      )}
    </div>
  );
}
