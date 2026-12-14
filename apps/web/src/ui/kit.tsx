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

/*
 * Grayscale only. Weight and contrast carry meaning: anything that needs the owner is solid
 * white; work in progress is outlined in light gray; finished work is quieter; the rest recedes.
 */
const tone: Record<string, string> = {
  needs: 'border-white bg-white text-black',
  running: 'border-neutral-400 text-neutral-100',
  starting: 'border-neutral-400 text-neutral-100',
  ready_for_review: 'border-neutral-600 text-neutral-200',
  failed: 'border-neutral-300 border-dashed text-neutral-100',
  queued: 'border-neutral-800 text-neutral-400',
};

export function StateBadge({ s }: { s: Pick<SessionView, 'state' | 'wait_reason'> }) {
  const key = s.state === 'waiting' || (s.state === 'running' && s.wait_reason) ? 'needs' : s.state;
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center gap-1.5 border px-1.5 py-px font-mono text-[11px] tracking-wide uppercase',
        tone[key] ?? 'border-neutral-800 text-neutral-500',
      )}
    >
      {key === 'running' || key === 'starting' ? (
        <span className="size-1.5 animate-pulse bg-neutral-100" />
      ) : null}
      {stateLabel(s)}
    </span>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('rounded-sm border border-neutral-800 bg-black', className)}>{children}</div>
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
        <h2 className="font-mono text-[11px] tracking-[0.14em] text-neutral-500 uppercase">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function PageTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-6 flex items-end justify-between gap-3 border-b border-neutral-800 pb-4">
      <h1 className="min-w-0 truncate text-2xl font-semibold tracking-tight text-white">
        {children}
      </h1>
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
        'inline-flex items-center justify-center gap-1.5 rounded-sm border font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2 text-sm',
        variant === 'primary' && 'border-white bg-white text-black hover:bg-neutral-200',
        variant === 'secondary' &&
          'border-neutral-700 bg-black text-neutral-100 hover:border-neutral-400',
        // Destructive actions read as such by their label and an underline on hover, not by colour.
        variant === 'danger' &&
          'border-neutral-800 bg-black text-neutral-400 hover:border-neutral-500 hover:text-white hover:underline',
        variant === 'ghost' && 'border-transparent text-neutral-400 hover:text-white',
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
      <span className="text-xs font-medium tracking-wide text-neutral-400 uppercase">{label}</span>
      {children}
      {hint ? <span className="block text-xs text-neutral-500">{hint}</span> : null}
    </label>
  );
}

const inputCls =
  'w-full min-w-0 rounded-sm border border-neutral-800 bg-black px-3 py-2 text-sm text-neutral-100 placeholder:text-neutral-600 focus:border-neutral-300 focus:outline-none';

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
    <div className="border border-dashed border-neutral-800 px-4 py-8 text-center text-sm text-neutral-500">
      {children}
    </div>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="border-l-2 border-white bg-neutral-950 px-3 py-2 text-sm text-neutral-100">
      <span className="font-semibold">Error. </span>
      {(error as Error).message}
    </p>
  );
}

export function Spinner() {
  return (
    <span className="inline-block size-4 animate-spin rounded-full border-2 border-neutral-700 border-t-white" />
  );
}

/** One session as a row (lists, home). */
export function SessionRow({ s }: { s: SessionView }) {
  return (
    <Link
      to="/sessions/$id"
      params={{ id: s.id }}
      className="flex items-start gap-3 border-b border-neutral-900 px-3 py-3 last:border-0 hover:bg-neutral-950"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate font-mono text-sm text-white">{s.name}</span>
          <span className="truncate font-mono text-xs text-neutral-600">{s.repo_full_name}</span>
        </div>
        <p className="mt-1 line-clamp-1 text-sm text-neutral-400">{s.prompt}</p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <StateBadge s={s} />
        <span className="font-mono text-[11px] text-neutral-600 tabular-nums">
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
          <code key={i} className="bg-neutral-900 px-1 py-0.5 font-mono text-[0.88em] text-white">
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
        <div
          key={out.length}
          className="pt-1 font-mono text-[11px] tracking-[0.14em] text-neutral-400 uppercase"
        >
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
            className="overflow-x-auto border border-neutral-900 bg-neutral-950 p-3 text-[13px] text-neutral-200"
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
