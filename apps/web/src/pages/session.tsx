import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { get, post, type ApprovalView, type SessionView } from '../lib/api';
import { useLive } from '../lib/context';
import type { LiveEvent } from '../lib/live';
import { Button, Card, cx, Empty, ErrorNote, money, Prose, StateBadge, Textarea } from '../ui/kit';
import { DiffView } from '../ui/diff';

interface Detail {
  session: SessionView;
  approvals: ApprovalView[];
  last_seq: number;
  ports: { port_base: number; size: number } | null;
  mirror: {
    status: string;
    conflicts: { path: string; laptop: string; host: string }[];
    updated_at: string;
  } | null;
}

function describeTool(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const arg = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.title;
  // Laptop tools read as "laptop: npm test" (run), "laptop: read <file>", "laptop: status".
  const bare = name
    .replace(/^mcp__hands__laptop_run$/, 'laptop:')
    .replace(/^mcp__hands__laptop_read_file$/, 'laptop: read')
    .replace(/^mcp__hands__laptop_status$/, 'laptop: status')
    .replace(/^mcp__\w+__/, '');
  return arg !== undefined
    ? `${bare} ${String(typeof arg === 'string' ? arg : JSON.stringify(arg))}`
    : bare;
}

/** The session's events (history then live) and the text being written right now. */
function useSessionEvents(id: string) {
  const live = useLive();
  const qc = useQueryClient();
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [streaming, setStreaming] = useState('');
  useEffect(() => {
    setEvents([]);
    setStreaming('');
    const seen = new Set<number>();
    return live.subscribe(id, 0, (e) => {
      if (e.live) {
        if (e.type === 'text_delta') setStreaming((s) => s + String(e.payload.text ?? ''));
        return;
      }
      if (seen.has(e.seq)) return;
      seen.add(e.seq);
      if (e.type === 'text' || e.type === 'turn_end' || e.type === 'tool_call') setStreaming('');
      if (e.type === 'turn_end' || e.type === 'state_changed')
        void qc.invalidateQueries({ queryKey: ['diff', id] });
      setEvents((prev) => [...prev, e]);
    });
  }, [id, live, qc]);
  return { events, streaming };
}

function EventItem({ e, results }: { e: LiveEvent; results: Map<string, LiveEvent> }) {
  const p = e.payload;
  switch (e.type) {
    case 'user_message':
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] border border-neutral-700 bg-neutral-900 px-3.5 py-2 text-[15px] break-words whitespace-pre-wrap text-white">
            {String(p.text ?? '')}
            {p.via && p.via !== 'dashboard' ? (
              <div className="mt-1 font-mono text-[11px] text-neutral-500">
                from {String(p.via)}
              </div>
            ) : null}
          </div>
        </div>
      );
    case 'text':
      return <Prose text={String(p.text ?? '')} />;
    case 'question':
      return (
        <div className="border border-white bg-black px-3.5 py-3">
          <div className="mb-1.5 font-mono text-[11px] font-semibold tracking-[0.14em] text-white uppercase">
            Question for you
          </div>
          <Prose text={String(p.text ?? '')} />
        </div>
      );
    case 'tool_call': {
      const r = results.get(String(p.id));
      const failed = r && r.payload.ok === false;
      return (
        <div
          className={cx(
            'flex items-start gap-2 font-mono text-[12.5px]',
            failed ? 'text-neutral-100' : 'text-neutral-500',
          )}
        >
          <span
            className={cx(
              'mt-1.5 size-1.5 shrink-0 rounded-full',
              !r ? 'animate-pulse bg-white' : failed ? 'bg-white' : 'bg-neutral-700',
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate">
              {describeTool(String(p.name ?? ''), p.input)}
              {r &&
                !failed &&
                typeof r.payload.summary === 'string' &&
                r.payload.summary &&
                r.payload.summary !== 'done' && (
                  <span className="text-neutral-600"> → {String(r.payload.summary)}</span>
                )}
            </div>
            {failed && (
              <div className="mt-0.5 break-words whitespace-pre-wrap text-neutral-400">
                {String(r.payload.summary ?? '')}
              </div>
            )}
          </div>
        </div>
      );
    }
    case 'notice':
      return (
        <p
          className={cx('text-sm', p.level === 'warning' ? 'text-neutral-200' : 'text-neutral-500')}
        >
          {String(p.text ?? '')}
        </p>
      );
    case 'error':
      return (
        <p className="border-l-2 border-white bg-neutral-950 px-3 py-2 text-sm text-white">
          {String(p.message ?? 'error')}
        </p>
      );
    case 'interrupted':
      return <Divider text={`Stopped from ${String(p.via ?? '')}`} />;
    case 'mode_changed':
      return <Divider text={p.mode === 'build' ? 'Build mode' : 'Plan mode'} />;
    case 'approval_decided':
      return (
        <p className="text-xs text-neutral-500">
          {p.decision === 'approved' ? 'Approved' : p.decision === 'denied' ? 'Denied' : 'Expired'}{' '}
          from {String(p.via ?? '')}
        </p>
      );
    case 'state_changed': {
      const st = String(p.state);
      if (st === 'ready_for_review')
        return <Divider text="Ready for review" tone="text-neutral-300" />;
      if (st === 'failed') return <Divider text="Failed" tone="text-white" />;
      if (st === 'waiting' && p.wait_reason === 'laptop')
        return <Divider text="Waiting on your laptop" tone="text-neutral-300" />;
      return null;
    }
    default:
      return null;
  }
}

function Divider({ text, tone = 'text-neutral-500' }: { text: string; tone?: string }) {
  return (
    <div
      className={cx(
        'flex items-center gap-3 font-mono text-[11px] tracking-[0.14em] uppercase',
        tone,
      )}
    >
      <span className="h-px flex-1 bg-neutral-800" />
      {text}
      <span className="h-px flex-1 bg-neutral-800" />
    </div>
  );
}

function ApprovalCard({ a }: { a: ApprovalView }) {
  const qc = useQueryClient();
  const decide = useMutation({
    mutationFn: (decision: 'approved' | 'denied') => post(`/v1/approvals/${a.id}`, { decision }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['session', a.session_id] }),
  });
  return (
    <Card className="border-white p-3.5">
      <div className="mb-1.5 font-mono text-[11px] font-semibold tracking-[0.14em] text-white uppercase">
        Approval needed
      </div>
      <pre className="mb-3 overflow-x-auto rounded-sm bg-neutral-950 p-2.5 font-mono text-[13px] whitespace-pre-wrap text-neutral-200">
        {describeTool(a.tool_name, a.input)}
      </pre>
      <div className="flex gap-2">
        <Button
          variant="primary"
          onClick={() => decide.mutate('approved')}
          disabled={decide.isPending}
        >
          Approve
        </Button>
        <Button
          variant="danger"
          onClick={() => decide.mutate('denied')}
          disabled={decide.isPending}
        >
          Deny
        </Button>
      </div>
      <ErrorNote error={decide.error} />
    </Card>
  );
}

function Composer({ s }: { s: SessionView }) {
  const live = useLive();
  const [text, setText] = useState('');
  const ended = ['merged', 'closed', 'cancelled'].includes(s.state);
  const send = () => {
    const t = text.trim();
    if (!t) return;
    live.sendMessage(s.id, t);
    setText('');
  };
  if (ended) return null;
  return (
    <div className="sticky bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-10 -mx-4 border-t border-neutral-800 bg-neutral-950/95 px-4 pt-3 pb-3 backdrop-blur md:bottom-0 md:mx-0 md:px-0">
      <div className="flex items-end gap-2">
        <Textarea
          aria-label="Message"
          rows={1}
          value={text}
          placeholder={s.state === 'ready_for_review' ? 'Ask for changes…' : 'Message the agent…'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) {
              e.preventDefault();
              send();
            }
          }}
          className="max-h-40 min-h-10 resize-none"
        />
        <Button variant="primary" onClick={send} disabled={!text.trim()}>
          Send
        </Button>
      </div>
    </div>
  );
}

function Previews({ id, ports }: { id: string; ports: NonNullable<Detail['ports']> }) {
  const open = useMutation({
    mutationFn: (port: number) => post<{ url: string }>(`/v1/sessions/${id}/preview/${port}`),
    onSuccess: (r) => window.open(r.url, '_blank', 'noopener'),
  });
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-neutral-500">Preview</span>
      {Array.from({ length: ports.size }, (_, i) => ports.port_base + i).map((port) => (
        <Button key={port} size="sm" onClick={() => open.mutate(port)}>
          :{port}
        </Button>
      ))}
      <ErrorNote error={open.error} />
    </div>
  );
}

export function SessionPage() {
  const { id } = useParams({ from: '/shell/sessions/$id' });
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['session', id],
    queryFn: () => get<Detail>(`/v1/sessions/${id}`),
  });
  const { events, streaming } = useSessionEvents(id);
  const [tab, setTab] = useState<'conversation' | 'changes'>('conversation');
  const diff = useQuery({
    queryKey: ['diff', id],
    queryFn: () =>
      get<{ diff: string; files: { path: string; status: string }[] }>(`/v1/sessions/${id}/diff`),
    enabled: tab === 'changes',
  });
  const action = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) =>
      post(`/v1/sessions/${id}/${path}`, body ?? {}),
    onSettled: () => qc.invalidateQueries({ queryKey: ['session', id] }),
  });
  const bottom = useRef<HTMLDivElement>(null);
  const results = useMemo(() => {
    const m = new Map<string, LiveEvent>();
    for (const e of events) if (e.type === 'tool_result') m.set(String(e.payload.id), e);
    return m;
  }, [events]);
  useEffect(() => {
    if (tab === 'conversation') bottom.current?.scrollIntoView({ block: 'end' });
  }, [events.length, streaming, tab]);

  // The summary falls back to the agent's last message; don't show it twice.
  const lastText = String([...events].reverse().find((e) => e.type === 'text')?.payload.text ?? '');
  if (q.error) return <ErrorNote error={q.error} />;
  if (!q.data) return null;
  const { session: s, approvals, ports, mirror } = q.data;
  const live = s.state === 'running' || s.state === 'starting' || s.state === 'waiting';
  const ended = ['merged', 'closed', 'cancelled'].includes(s.state);
  const pct = Math.min(100, (s.cost_usd / Math.max(0.01, s.budget_usd)) * 100);

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="truncate font-mono text-2xl text-white">{s.name}</h1>
            <p className="mt-1 truncate font-mono text-xs text-neutral-500">
              {s.repo_full_name} · {s.branch} · {s.agent}
            </p>
          </div>
          <StateBadge s={s} />
        </div>
        <p className="line-clamp-3 text-sm text-neutral-300">{s.prompt}</p>
        <div className="flex flex-wrap items-center gap-2">
          {!ended && (
            <div
              className="inline-flex border border-neutral-700 text-xs"
              role="group"
              aria-label="Mode"
            >
              {(['plan', 'build'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => action.mutate({ path: 'mode', body: { mode: m } })}
                  className={cx(
                    'px-3 py-1 font-mono tracking-wide uppercase',
                    s.mode === m ? 'bg-white text-black' : 'text-neutral-500 hover:text-white',
                  )}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
          {live && (
            <Button size="sm" onClick={() => action.mutate({ path: 'interrupt' })}>
              Stop
            </Button>
          )}
          {(s.state === 'ready_for_review' || s.state === 'failed') && (
            <Button size="sm" onClick={() => action.mutate({ path: 'retry', body: {} })}>
              Retry
            </Button>
          )}
          {!ended && (
            <Button
              size="sm"
              variant="danger"
              onClick={() =>
                confirm(`Cancel ${s.name}? Its worktree is removed.`) &&
                action.mutate({ path: 'cancel' })
              }
            >
              Cancel
            </Button>
          )}
          {s.pr_url && (
            <a
              href={s.pr_url}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-white underline underline-offset-2 hover:text-neutral-300"
            >
              PR #{s.pr_number}
            </a>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-neutral-500">
          <div className="h-1.5 w-28 overflow-hidden rounded-full bg-neutral-800">
            <div
              className={cx('h-full', pct > 85 ? 'bg-white' : 'bg-neutral-400')}
              style={{ width: `${pct}%` }}
            />
          </div>
          {money(s.cost_usd)} of {money(s.budget_usd)} · {s.turns}/{s.max_turns} turns
        </div>
        {ports && live && <Previews id={s.id} ports={ports} />}
        {mirror && mirror.conflicts.length > 0 && (
          <div className="border border-neutral-600 bg-neutral-950 px-3 py-2 text-sm text-neutral-200">
            <div className="font-medium">Mirror conflicts</div>
            <ul className="mt-1 space-y-0.5 font-mono text-xs">
              {mirror.conflicts.map((c) => (
                <li key={c.path} className="break-all">
                  {c.path}{' '}
                  <span className="text-neutral-500">
                    (laptop {c.laptop}, host {c.host})
                  </span>
                </li>
              ))}
            </ul>
            <div className="mt-1 text-xs text-neutral-400">
              Keep one version in your mirror folder; the sync resumes on its own.
            </div>
          </div>
        )}
        {mirror && mirror.conflicts.length === 0 && (
          <p className="text-xs text-neutral-500">Mirrored to your laptop · {mirror.status}</p>
        )}
        <ErrorNote error={action.error} />
        {s.error && <p className="border-l-2 border-white pl-3 text-sm text-white">{s.error}</p>}
      </div>

      <div className="flex gap-1 border-b border-neutral-800 text-sm">
        {(['conversation', 'changes'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={cx(
              '-mb-px border-b-2 px-3 py-2 capitalize',
              tab === t ? 'border-white text-white' : 'border-transparent text-neutral-400',
            )}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === 'conversation' ? (
        <div className="space-y-4">
          {events.length === 0 && (
            <Empty>{s.state === 'queued' ? 'Waiting for a free slot…' : 'Loading…'}</Empty>
          )}
          {events.map((e) => (
            <EventItem key={e.seq} e={e} results={results} />
          ))}
          {streaming && <Prose text={streaming} />}
          {approvals.map((a) => (
            <ApprovalCard key={a.id} a={a} />
          ))}
          {s.summary && s.state === 'ready_for_review' && s.summary.trim() !== lastText.trim() && (
            <Card className="p-3.5">
              <div className="mb-1.5 font-mono text-[11px] tracking-[0.14em] text-neutral-400 uppercase">
                Summary
              </div>
              <Prose text={s.summary} />
            </Card>
          )}
          <div ref={bottom} />
          <Composer s={s} />
        </div>
      ) : diff.isLoading ? (
        <Empty>Loading changes…</Empty>
      ) : diff.data && diff.data.files.length ? (
        <DiffView diff={diff.data.diff} files={diff.data.files} />
      ) : (
        <Empty>No changes yet.</Empty>
      )}
    </div>
  );
}
