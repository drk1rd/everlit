import { nextTimeInZone } from '@everlit/core';
import type { Report, Session, Store } from '@everlit/store';
import type { Bus } from '../bus.js';
import type { Logger } from '../logger.js';

const money = (n: number) => `$${n.toFixed(2)}`;

/** Shorten at a word boundary with an ellipsis, never mid-word. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

function line(s: Session, publicUrl: string, extra = ''): string {
  const pr = s.pr_url ? ` · [PR #${s.pr_number}](${s.pr_url})` : '';
  const link = `${publicUrl.replace(/\/+$/, '')}/sessions/${s.id}`;
  const what = clip(
    (s.summary?.split('\n').find((l) => l.trim()) ?? s.prompt).replace(/\s+/g, ' ').trim(),
    160,
  );
  return `- [${s.name}](${link}) (${money(s.cost_usd)})${pr}: ${what}${extra}`;
}

/**
 * The morning report: what finished, which PRs are ready, what needs a decision, what waited
 * on the laptop, what failed, and what it cost, for the sessions active in the period.
 */
export function buildReport(store: Store, publicUrl: string, from: string, to: string): string {
  const active = new Map<string, Session>();
  for (const s of store.sessions.endedBetween(from, to)) active.set(s.id, s);
  // Sessions still open belong in the report even if they began earlier.
  for (const s of store.sessions.list({
    states: ['starting', 'running', 'waiting', 'ready_for_review', 'queued', 'failed'],
    limit: 500,
  })) {
    active.set(s.id, s);
  }
  const all = [...active.values()];
  const by = (pred: (s: Session) => boolean) => all.filter(pred);
  const waitedIds = new Set(
    all
      .filter((s) =>
        store.handsCalls
          .forSession(s.id)
          .some((c) => c.status === 'offline' || (c.reason ?? '').includes('offline')),
      )
      .map((s) => s.id),
  );

  const finished = by((s) => s.state === 'ready_for_review' || s.state === 'merged');
  // Blocked on the owner: parked, or still holding its slot while it waits for an answer.
  const needs = by(
    (s) =>
      (s.state === 'waiting' && s.wait_reason !== 'laptop') ||
      (s.state === 'running' && (s.wait_reason === 'approval' || s.wait_reason === 'question')),
  );
  const approvals = store.approvals.pending();
  const waitedOnLaptop = by(
    (s) => waitedIds.has(s.id) || (s.state === 'waiting' && s.wait_reason === 'laptop'),
  );
  const failed = by((s) => s.state === 'failed');
  const running = by((s) => (s.state === 'running' && !s.wait_reason) || s.state === 'starting');
  const queued = by((s) => s.state === 'queued');
  const cost = all
    .filter((s) => s.started_at && s.started_at >= from)
    .reduce((n, s) => n + s.cost_usd, 0);

  const out: string[] = [];
  const day = new Date(to).toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  out.push(`# Everlit report, ${day}`);
  out.push('');
  out.push(
    `${finished.length} finished · ${needs.length + approvals.filter((a) => !needs.some((s) => s.id === a.session_id)).length} need you · ${failed.length} failed · ${running.length} running · ${queued.length} queued · ${money(cost)} spent`,
  );
  const section = (title: string, rows: string[]) => {
    if (rows.length) out.push('', `## ${title}`, ...rows);
  };
  section(
    'Finished',
    finished.map((s) =>
      line(
        s,
        publicUrl,
        s.state === 'merged' ? ' (merged)' : s.pr_url ? ' (PR ready for review)' : '',
      ),
    ),
  );
  section('Needs your call', [
    ...needs.map((s) =>
      line(s, publicUrl, s.wait_reason === 'approval' ? ' (approval)' : ' (question)'),
    ),
    ...approvals
      .filter((a) => !needs.some((s) => s.id === a.session_id))
      .map((a) => {
        const s = store.sessions.get(a.session_id);
        return s
          ? line(s, publicUrl, ` (wants to run ${a.tool_name})`)
          : `- approval for ${a.tool_name}`;
      }),
  ]);
  section(
    'Waited on the laptop',
    waitedOnLaptop.map((s) => line(s, publicUrl, s.state === 'waiting' ? ' (still waiting)' : '')),
  );
  section(
    'Failed',
    failed.map((s) => line(s, publicUrl, s.error ? `. ${clip(s.error, 160)}` : '')),
  );
  section(
    'Still running',
    running.map((s) => line(s, publicUrl)),
  );
  section(
    'Queued',
    queued.map((s) =>
      line(
        s,
        publicUrl,
        s.start_after ? ` (starts ${new Date(s.start_after).toLocaleString('en-GB')})` : '',
      ),
    ),
  );
  if (all.length === 0) out.push('', 'Nothing ran in this period.');
  return out.join('\n');
}

export type ReportSender = (report: Report) => Promise<void>;

/** Generates and sends the report at `report.send_at` in `report.timezone`, every day. */
export class ReportScheduler {
  private timer: NodeJS.Timeout | undefined;
  private senders: ReportSender[] = [];

  constructor(
    private store: Store,
    private bus: Bus,
    private publicUrl: string,
    private logger: Logger,
    private now: () => Date = () => new Date(),
  ) {}

  /** Also send each report through this channel (Telegram). */
  addSender(s: ReportSender): void {
    this.senders.push(s);
  }

  /** When the next report is due. */
  nextAt(): Date {
    const s = this.store.settings.get().report;
    return nextTimeInZone(s.send_at, s.timezone, this.now());
  }

  start(): void {
    this.schedule();
  }

  /** Plan the next report (again after the report time or time zone changes). */
  schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(1000, this.nextAt().getTime() - this.now().getTime());
    this.timer = setTimeout(() => {
      void this.sendNow().finally(() => this.schedule());
    }, delay);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Build the report for the time since the last one (or a day), store it and send it. */
  async sendNow(): Promise<Report> {
    const to = this.now().toISOString();
    const last = this.store.reports.latest();
    const from = last?.period_end ?? new Date(this.now().getTime() - 24 * 3_600_000).toISOString();
    const report = this.store.reports.create(
      from,
      to,
      buildReport(this.store, this.publicUrl, from, to),
    );
    this.bus.emit('notify', {
      kind: 'report',
      title: 'Your Everlit report is ready',
      body: report.body_md.split('\n')[2] ?? '',
      url: '/',
    });
    for (const send of this.senders) {
      try {
        await send(report);
      } catch (err) {
        this.logger.warn({ err: (err as Error).message }, 'sending the report failed');
      }
    }
    this.store.reports.markSent(report.id);
    return this.store.reports.latest()!;
  }
}
