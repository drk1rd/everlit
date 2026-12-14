import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '@everlit/store';
import { Bus, type Notification } from '../bus.js';
import { silentLogger } from '../logger.js';
import { buildReport, clip, ReportScheduler } from './report.js';

let store: Store;
beforeEach(() => {
  store = Store.open(':memory:');
  store.repos.create({
    id: 'r1',
    full_name: 'me/shop',
    source_url: '/x',
    default_branch: 'main',
    clone_path: '/x.git',
  });
});
afterEach(() => {
  store.close();
  vi.useRealTimers();
});

function session(
  name: string,
  to: Parameters<Store['sessions']['transition']>[1][],
  cost: number,
  extra: Record<string, unknown> = {},
) {
  const s = store.sessions.create({
    repo_id: 'r1',
    name,
    origin: 'dashboard',
    mode: 'build',
    prompt: `do ${name}`,
    branch: `everlit/${name}`,
    budget_usd: 5,
    max_turns: 50,
  });
  for (const st of to)
    store.sessions.transition(
      s.id,
      st,
      st === 'waiting'
        ? { wait_reason: (extra.wait as never) ?? 'question' }
        : st === 'failed'
          ? { error: 'tests kept failing' }
          : {},
    );
  store.sessions.setUsage(s.id, cost);
  if (extra.pr)
    store.sessions.update(s.id, {
      pr_number: 12,
      pr_url: 'https://github.com/me/shop/pull/12',
      summary: 'Added a cart page.',
    });
  return s;
}

describe('buildReport', () => {
  it("lists the night's sessions by outcome with their costs", () => {
    const from = new Date(Date.now() - 3600_000).toISOString();
    session('cart', ['starting', 'running', 'ready_for_review'], 1.25, { pr: true });
    session('asker', ['starting', 'running', 'waiting'], 0.5);
    session('laptop', ['starting', 'running', 'waiting'], 0.1, { wait: 'laptop' });
    session('broken', ['starting', 'running', 'failed'], 0.75);
    session('later', [], 0);
    const body = buildReport(
      store,
      'https://everlit.example.ts.net',
      from,
      new Date().toISOString(),
    );
    expect(body).toMatch(/^# Everlit report, /);
    expect(body).toContain(
      '1 finished · 1 need you · 1 failed · 0 running · 1 queued · $2.60 spent',
    );
    expect(body).toMatch(
      /## Finished\n- \[cart\]\(https:\/\/everlit\.example\.ts\.net\/sessions\/\w+\) \(\$1\.25\) · \[PR #12\]\(https:\/\/github\.com\/me\/shop\/pull\/12\): Added a cart page\. \(PR ready for review\)/,
    );
    expect(body).toMatch(/## Needs your call\n- \[asker\].*\(\$0\.50\).*\(question\)/);
    expect(body).toMatch(/## Waited on the laptop\n- \[laptop\].*\(still waiting\)/);
    expect(body).toMatch(/## Failed\n- \[broken\].*tests kept failing/);
    expect(body).toMatch(/## Queued\n- \[later\]/);
  });

  it('counts a running session blocked on the owner as needing you, not as running', () => {
    const from = new Date(Date.now() - 3600_000).toISOString();
    const asking = session('asking', ['starting', 'running'], 0.2);
    store.sessions.markAwaitingOwner(asking.id, 'question');
    session('busy', ['starting', 'running'], 0.1);
    const body = buildReport(store, 'https://x', from, new Date().toISOString());
    expect(body).toContain('0 finished · 1 need you · 0 failed · 1 running');
    expect(body).toMatch(/## Needs your call\n- \[asking\]/);
    expect(body).toMatch(/## Still running\n- \[busy\]/);
  });

  it('counts a session with a pending approval once', () => {
    const from = new Date(Date.now() - 3600_000).toISOString();
    const s = session('migrate', ['starting', 'running'], 0);
    store.approvals.create(s.id, 'Bash', { command: 'npm run db:migrate' });
    store.sessions.markAwaitingOwner(s.id, 'approval');
    const body = buildReport(store, 'https://x', from, new Date().toISOString());
    expect(body).toContain('1 need you');
    expect(body.match(/\[migrate\]/g)).toHaveLength(1);
  });

  it('shortens long summaries at a word, with an ellipsis', () => {
    expect(clip('short', 20)).toBe('short');
    const long = 'The suite passes on your laptop and every page works at phone width too.';
    const c = clip(long, 40);
    expect(c.length).toBeLessThanOrEqual(40);
    expect(c.endsWith('…')).toBe(true);
    expect(long.startsWith(c.slice(0, -1))).toBe(true);
    expect(c).not.toMatch(/\s…$/);
    expect(long.charAt(c.length - 1)).toBe(' ');
  });

  it('says so when nothing ran', () => {
    expect(
      buildReport(store, 'https://x', new Date().toISOString(), new Date().toISOString()),
    ).toContain('Nothing ran in this period.');
  });
});

describe('ReportScheduler', () => {
  it('sends at the configured time in the configured time zone, then plans the next day', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-07-01T05:00:00.000Z')); // 06:00 in London (summer time)
    store.settings.patch({ report: { send_at: '07:30', timezone: 'Europe/London' } });
    session('cart', ['starting', 'running', 'ready_for_review'], 1.25, { pr: true });
    const bus = new Bus();
    const notes: Notification[] = [];
    bus.on('notify', (n) => notes.push(n));
    const sent: string[] = [];
    const sched = new ReportScheduler(store, bus, 'https://x', silentLogger());
    sched.addSender(async (r) => void sent.push(r.body_md));
    expect(sched.nextAt().toISOString()).toBe('2026-07-01T06:30:00.000Z');
    sched.start();

    await vi.advanceTimersByTimeAsync(89 * 60_000);
    expect(store.reports.list()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(store.reports.list()).toHaveLength(1);
    const report = store.reports.latest()!;
    expect(report.sent_at).toBeTruthy();
    expect(report.body_md).toContain('cart');
    expect(report.body_md).toContain('$1.25');
    expect(sent).toHaveLength(1);
    expect(notes.find((n) => n.kind === 'report')).toBeTruthy();
    // The next one is tomorrow at 07:30 London.
    expect(sched.nextAt().toISOString()).toBe('2026-07-02T06:30:00.000Z');
    sched.stop();
  });
});
