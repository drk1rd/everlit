import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAdapter, type FakeScript, type HandsResult } from '@everlit/agent';
import { Store, type Session } from '@everlit/store';
import { Bus } from '../bus.js';
import { silentLogger } from '../logger.js';
import { exec } from './exec.js';
import { SessionRunner, type HandsBridge } from './runner.js';
import { Scheduler } from './scheduler.js';
import { Worktrees } from './worktrees.js';

const git = (cwd: string, ...args: string[]) =>
  exec(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args],
    { cwd },
  );

type Truthy<T> = Exclude<T, false | '' | 0 | null | undefined>;

async function waitFor<T>(fn: () => T, ms = 5000): Promise<Truthy<T>> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as Truthy<T>;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A controllable laptop: calls wait while offline and complete when it comes back. */
class FakeHands implements HandsBridge {
  online = true;
  private waiting: { resolve: (r: HandsResult) => void; hooks: { onResumed(): void } }[] = [];
  async call(_s: string, _t: string, _a: unknown, hooks: { onWaiting(): void; onResumed(): void }) {
    if (this.online) return { ok: true, exit_code: 0, stdout_tail: 'ok' };
    hooks.onWaiting();
    return new Promise<HandsResult>((resolve) => this.waiting.push({ resolve, hooks }));
  }
  wake() {
    this.online = true;
    for (const w of this.waiting.splice(0)) {
      w.hooks.onResumed();
      w.resolve({ ok: true, exit_code: 0, stdout_tail: 'ok' });
    }
  }
  cancelSession() {}
}

let tmp: string;
let origin: string;
let store: Store;
let bus: Bus;
let runner: SessionRunner;
let scheduler: Scheduler;
let fake: FakeAdapter;
let hands: FakeHands;
let scripts: Record<string, FakeScript>;
let timeoutMs: number;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-runner-'));
  origin = path.join(tmp, 'origin');
  fs.mkdirSync(origin);
  await git(origin, 'init', '--quiet');
  fs.writeFileSync(path.join(origin, 'README.md'), '# shop\n');
  await git(origin, 'add', '.');
  await git(origin, 'commit', '--quiet', '-m', 'init');

  store = Store.open(':memory:');
  bus = new Bus();
  scripts = {};
  timeoutMs = 60_000;
  fake = new FakeAdapter(
    (input) => scripts[input.sessionId] ?? scripts.default ?? { turns: [[{ done: 'ok' }]] },
  );
  hands = new FakeHands();
  const worktrees = new Worktrees(path.join(tmp, 'data'));
  runner = new SessionRunner({
    store,
    bus,
    adapters: { claude: fake },
    worktrees,
    logger: silentLogger(),
    hands,
    timeoutMs: () => timeoutMs,
  });
  scheduler = new Scheduler(store, runner, bus, silentLogger());
});

afterEach(async () => {
  scheduler.stop();
  await runner.shutdown();
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function repo() {
  return (
    store.repos.byFullName('me/shop') ??
    store.repos.create({
      full_name: 'me/shop',
      source_url: origin,
      default_branch: 'main',
      clone_path: path.join(tmp, 'data', 'repos', 'shop.git'),
    })
  );
}

function newSession(
  name: string,
  extra: Partial<Parameters<Store['sessions']['create']>[0]> = {},
): Session {
  return store.sessions.create({
    repo_id: repo().id,
    name,
    origin: 'dashboard',
    mode: 'build',
    prompt: `do ${name}`,
    branch: `everlit/${name}`,
    budget_usd: 3,
    max_turns: 50,
    ...extra,
  });
}

const state = (id: string) => store.sessions.require(id).state;

describe('runner and scheduler', () => {
  it('runs 3 queued sessions in order under a limit of 2', async () => {
    store.settings.patch({ runner: { max_parallel_sessions: 2 } });
    const order: string[] = [];
    bus.on('session_update', (s) => {
      if (s.state === 'starting') order.push(s.name);
    });
    const a = newSession('a');
    const b = newSession('b');
    const c = newSession('c');
    for (const s of [a, b, c]) scripts[s.id] = { turns: [[{ wait: 150 }, { done: 'ok' }]] };

    let maxBusy = 0;
    bus.on('session_update', () => {
      maxBusy = Math.max(maxBusy, store.sessions.countInStates(['starting', 'running']));
    });
    scheduler.start(20);
    await waitFor(() => [a, b, c].every((s) => state(s.id) === 'ready_for_review'));
    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxBusy).toBeLessThanOrEqual(2);
    // Each ran in its own worktree on its own branch.
    const wt = store.sessions.require(a.id).worktree_path!;
    const head = await exec('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: wt });
    expect(head.stdout.trim()).toBe('everlit/a');
  });

  it('a parked session frees its slot and resumes on unpark', async () => {
    store.settings.patch({ runner: { max_parallel_sessions: 1 } });
    hands.online = false;
    const parked = newSession('parked');
    const next = newSession('next');
    scripts[parked.id] = {
      turns: [[{ hands: 'laptop_run', args: { command: 'npm test' } }, { done: 'ok' }]],
    };
    scripts[next.id] = { turns: [[{ wait: 300 }, { done: 'ok' }]] };

    scheduler.start(20);
    await waitFor(() => store.sessions.require(parked.id).wait_reason === 'laptop');
    expect(state(parked.id)).toBe('waiting');
    // The freed slot lets the next session start while the first waits on the laptop.
    await waitFor(() => state(next.id) === 'running');
    hands.wake();
    await waitFor(() => state(parked.id) === 'ready_for_review');
    const types = store.events.since(parked.id).map((e) => e.type);
    expect(types).toContain('tool_result');
    await waitFor(() => state(next.id) === 'ready_for_review');
  });

  it('delivers messages sent mid-turn in order', async () => {
    const s = newSession('chat', { mode: 'plan' });
    scripts[s.id] = { turns: [[{ wait: 200 }, { text: 'here is the plan' }]] };
    await scheduler.tick();
    await waitFor(() => state(s.id) === 'running' && runner.isLive(s.id));
    await runner.send(s.id, 'first', 'cli');
    await runner.send(s.id, 'second', 'cli');
    await runner.send(s.id, 'third', 'dashboard');
    await waitFor(() => fake.recordFor(s.id)?.messages.length === 4);
    expect(fake.recordFor(s.id)!.messages.slice(1)).toEqual(['first', 'second', 'third']);
    await waitFor(() => store.events.since(s.id).filter((e) => e.type === 'turn_end').length === 4);
    const texts = store.events
      .since(s.id)
      .filter((e) => e.type === 'text')
      .map((e) => (e.payload as { text: string }).text);
    expect(texts).toEqual(['here is the plan', 'ack: first', 'ack: second', 'ack: third']);
    // Plan mode waits for the owner instead of finishing.
    expect(state(s.id)).toBe('running');
  });

  it('starts from the carry-in: unpushed commit, edited and untracked files', async () => {
    // A laptop clone with one unpushed commit, an edited file and a new file.
    const laptop = path.join(tmp, 'laptop');
    await exec('git', ['clone', '--quiet', origin, laptop]);
    fs.writeFileSync(path.join(laptop, 'cart.ts'), 'export const cart = [];\n');
    await git(laptop, 'add', '.');
    await git(laptop, 'commit', '--quiet', '-m', 'wip cart');
    fs.appendFileSync(path.join(laptop, 'README.md'), 'edited\n');
    fs.writeFileSync(path.join(laptop, 'notes.txt'), 'untracked\n');

    const carry = path.join(tmp, 'carry');
    fs.mkdirSync(carry);
    const head = (await git(laptop, 'rev-parse', 'HEAD')).stdout.trim();
    await git(laptop, 'bundle', 'create', path.join(carry, 'b.bundle'), 'origin/main..HEAD');
    const patch = await git(laptop, 'diff', '--binary', 'HEAD');
    fs.writeFileSync(path.join(carry, 'p.patch'), patch.stdout);
    await exec('tar', ['-cf', path.join(carry, 'u.tar'), 'notes.txt'], { cwd: laptop });

    const s = newSession('carry', {
      base_sha: head,
      carry_in_json: JSON.stringify({
        branch: 'main',
        head_sha: head,
        bundle_path: path.join(carry, 'b.bundle'),
        patch_path: path.join(carry, 'p.patch'),
        untracked_tar_path: path.join(carry, 'u.tar'),
      }),
    });
    scripts[s.id] = { turns: [[{ text: 'looking' }]], afterScript: 'echo' };
    store.sessions.update(s.id, { mode: 'plan' });
    await scheduler.tick();
    const wt = await waitFor(
      () => runner.isLive(s.id) && store.sessions.require(s.id).worktree_path,
    );
    expect(fs.readFileSync(path.join(wt, 'cart.ts'), 'utf8')).toContain('cart');
    expect(fs.readFileSync(path.join(wt, 'README.md'), 'utf8')).toContain('edited');
    expect(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8')).toBe('untracked\n');
    expect(store.sessions.require(s.id).base_sha).toBe(head);
  });

  it('holds an approval, frees the slot after the timeout, and resumes on approve', async () => {
    timeoutMs = 100;
    store.settings.patch({ runner: { max_parallel_sessions: 1 } });
    const s = newSession('ask');
    scripts[s.id] = {
      turns: [[{ tool: 'Bash', input: { command: 'pnpm build' } }, { done: 'built' }]],
    };
    const requests: string[] = [];
    bus.on('approval_request', (a) => requests.push(a.id));
    await scheduler.tick();
    await waitFor(() => requests.length === 1);
    // Before the timeout: still holding its slot, but marked as needing an approval.
    expect(state(s.id)).toBe('running');
    expect(store.sessions.require(s.id).wait_reason).toBe('approval');
    // After it: parked as waiting, which frees the slot.
    await waitFor(() => state(s.id) === 'waiting');
    expect(store.sessions.require(s.id).wait_reason).toBe('approval');
    expect(runner.decideApproval(requests[0]!, 'approved', 'dashboard')).toBe(true);
    expect(runner.decideApproval(requests[0]!, 'denied', 'cli')).toBe(false);
    await waitFor(() => state(s.id) === 'ready_for_review');
    const result = store.events.since(s.id).find((e) => e.type === 'tool_result');
    expect(result!.payload).toMatchObject({ ok: true });
  });

  it('stores an approval after the text and tool call that led to it', async () => {
    const s = newSession('order');
    scripts[s.id] = {
      turns: [
        [
          { text: 'I wrote the migration.' },
          { tool: 'Bash', input: { command: 'npm run db:migrate' } },
          { done: 'migrated' },
        ],
      ],
    };
    const requests: string[] = [];
    bus.on('approval_request', (a) => requests.push(a.id));
    await scheduler.tick();
    await waitFor(() => requests.length === 1);
    const types = store.events
      .since(s.id)
      .map((e) => e.type)
      .filter((t) => ['text', 'tool_call', 'approval_requested'].includes(t));
    expect(types).toEqual(['text', 'tool_call', 'approval_requested']);
    runner.decideApproval(requests[0]!, 'approved', 'dashboard');
    await waitFor(() => state(s.id) === 'ready_for_review');
  });

  it('denies by policy without asking', async () => {
    const s = newSession('push');
    scripts[s.id] = {
      turns: [[{ tool: 'Bash', input: { command: 'git push origin main' } }, { done: 'x' }]],
    };
    await scheduler.tick();
    await waitFor(() => state(s.id) === 'ready_for_review');
    expect(store.approvals.pending()).toHaveLength(0);
    expect(store.events.since(s.id).find((e) => e.type === 'tool_result')!.payload).toMatchObject({
      ok: false,
    });
  });

  it('stops a session that reaches its budget', async () => {
    const s = newSession('spendy', { budget_usd: 1 });
    scripts[s.id] = { turns: [[{ cost: 0.4 }, { cost: 1.2 }, { wait: 5000 }, { done: 'never' }]] };
    await scheduler.tick();
    await waitFor(() => state(s.id) === 'failed');
    expect(store.sessions.require(s.id).error).toMatch(/budget reached/);
    expect(runner.isLive(s.id)).toBe(false);
  });

  it('parks a question after the timeout and resumes the conversation on reply', async () => {
    timeoutMs = 80;
    const s = newSession('q');
    scripts[s.id] = { turns: [[{ question: 'Postgres or SQLite?' }], [{ done: 'used sqlite' }]] };
    await scheduler.tick();
    await waitFor(() => store.sessions.require(s.id).wait_reason === 'question');
    await waitFor(() => !runner.isLive(s.id));
    await runner.send(s.id, 'SQLite', 'telegram');
    await waitFor(() => state(s.id) === 'ready_for_review');
    const rec = fake.recordFor(s.id)!;
    expect(rec.starts).toHaveLength(2);
    expect(rec.starts[1]!.resumeAgentSessionId).toBe(rec.agentSessionId);
    expect(rec.messages).toEqual(['do q', 'SQLite']);
  });

  it('shows a question as needing the owner while it still holds its slot, until the reply', async () => {
    timeoutMs = 60_000;
    const s = newSession('ask');
    scripts[s.id] = { turns: [[{ question: 'Include VAT?' }], [{ done: 'included VAT' }]] };
    await scheduler.tick();
    // Before the timeout parks it: still running (slot held), but marked as waiting for a reply.
    await waitFor(() => store.sessions.require(s.id).wait_reason === 'question');
    expect(store.sessions.require(s.id).state).toBe('running');
    expect(runner.isLive(s.id)).toBe(true);
    await runner.send(s.id, 'Yes, include it', 'dashboard');
    expect(store.sessions.require(s.id).wait_reason).toBeNull();
    await waitFor(() => state(s.id) === 'ready_for_review');
  });

  it('keeps adding up cost and turns across a resumed conversation', async () => {
    timeoutMs = 50;
    const s = newSession('pricey');
    scripts[s.id] = { turns: [[{ question: 'Which?' }], [{ done: 'ok' }]], costPerTurn: 0.25 };
    await scheduler.tick();
    await waitFor(
      () => store.sessions.require(s.id).wait_reason === 'question' && !runner.isLive(s.id),
    );
    expect(store.sessions.require(s.id)).toMatchObject({ cost_usd: 0.25, turns: 1 });
    await runner.send(s.id, 'that one', 'cli');
    await waitFor(() => state(s.id) === 'ready_for_review');
    expect(store.sessions.require(s.id)).toMatchObject({ cost_usd: 0.5, turns: 2 });
    // The resumed agent was told what is left of the caps.
    expect(fake.recordFor(s.id)!.starts[1]).toMatchObject({ budgetUsd: 2.75, maxTurns: 49 });
  });

  it('interrupts the current step without ending the session', async () => {
    const s = newSession('long');
    scripts[s.id] = { turns: [[{ wait: 10_000 }, { done: 'never' }]] };
    await scheduler.tick();
    await waitFor(() => runner.isLive(s.id) && state(s.id) === 'running');
    await runner.interrupt(s.id, 'cli');
    await waitFor(() => store.events.since(s.id).some((e) => e.type === 'turn_end'));
    expect(state(s.id)).toBe('running');
    await runner.send(s.id, 'carry on', 'cli');
    await waitFor(() => fake.recordFor(s.id)!.messages.includes('carry on'));
  });

  it('retries a finished session in the same conversation', async () => {
    const s = newSession('again');
    scripts[s.id] = { turns: [[{ done: 'first' }], [{ done: 'second' }]] };
    await scheduler.tick();
    await waitFor(() => state(s.id) === 'ready_for_review' && !runner.isLive(s.id));
    await runner.retry(s.id, 'one more thing');
    await waitFor(() => fake.recordFor(s.id)!.messages.includes('one more thing'));
    await waitFor(() => state(s.id) === 'ready_for_review');
  });

  it('honours tonight and the daily spend cap', async () => {
    const later = newSession('tonight', { start_after: scheduler.tonight() });
    expect(await scheduler.tick()).toEqual([]);
    expect(state(later.id)).toBe('queued');

    store.settings.patch({ runner: { daily_spend_cap_usd: 1 } });
    const spent = newSession('spent');
    store.sessions.transition(spent.id, 'starting');
    store.sessions.setUsage(spent.id, 2);
    store.sessions.transition(spent.id, 'cancelled');
    newSession('blocked');
    expect(scheduler.capReached()).toBe(true);
    expect(await scheduler.tick()).toEqual([]);
  });

  it('cancels from any state and removes the worktree', async () => {
    const s = newSession('bye', { mode: 'plan' });
    scripts[s.id] = { turns: [[{ text: 'thinking' }]] };
    await scheduler.tick();
    const wt = await waitFor(
      () => runner.isLive(s.id) && store.sessions.require(s.id).worktree_path,
    );
    await runner.cancel(s.id, 'cli');
    expect(state(s.id)).toBe('cancelled');
    expect(fs.existsSync(wt)).toBe(false);
    expect(fake.recordFor(s.id)!.closed).toBe(true);
  });

  it('recovers after a host restart by resuming the conversation', async () => {
    const s = newSession('crash');
    scripts[s.id] = { turns: [[{ wait: 10_000 }]], afterScript: 'done' };
    await scheduler.tick();
    await waitFor(() => runner.isLive(s.id) && store.sessions.require(s.id).agent_session_id);
    // Simulate the host going away: agent processes die, state stays in the database.
    await runner.shutdown();
    expect(state(s.id)).toBe('running');

    const restarted = new SessionRunner({
      store,
      bus,
      adapters: { claude: fake },
      worktrees: new Worktrees(path.join(tmp, 'data')),
      logger: silentLogger(),
    });
    expect(restarted.recover()).toEqual([s.id]);
    expect(state(s.id)).toBe('queued');
    await new Scheduler(store, restarted, bus, silentLogger()).tick();
    await waitFor(() => state(s.id) === 'ready_for_review');
    const rec = fake.recordFor(s.id)!;
    expect(rec.starts.at(-1)!.resumeAgentSessionId).toBe(rec.agentSessionId);
    expect(rec.messages.at(-1)).toMatch(/host restarted/);
    await restarted.shutdown();
  });
});

describe('agents without optional capabilities', () => {
  const bare = {
    modes: 'emulated',
    interrupt: false,
    resume: false,
    permissions: 'per_tool',
    cost: false,
    hands: 'none',
    toolEnv: 'process',
    streaming: false,
  } as const;
  let limited: FakeAdapter;
  let limitedRunner: SessionRunner;
  let limitedScheduler: Scheduler;

  beforeEach(() => {
    limited = new FakeAdapter(
      (input) => scripts[input.sessionId] ?? { turns: [[{ done: 'ok' }]] },
      bare,
    );
    limitedRunner = new SessionRunner({
      store,
      bus,
      adapters: { claude: limited },
      worktrees: new Worktrees(path.join(tmp, 'data')),
      logger: silentLogger(),
      hands,
      timeoutMs: () => timeoutMs,
    });
    limitedScheduler = new Scheduler(store, limitedRunner, bus, silentLogger());
  });
  afterEach(async () => {
    await limitedRunner.shutdown();
  });

  it('emulates plan mode: tells the agent and blocks edits', async () => {
    const s = newSession('planner', { mode: 'plan' });
    scripts[s.id] = {
      turns: [[{ tool: 'Edit', input: { file_path: 'a.ts' } }, { text: 'plan ready' }]],
    };
    await limitedScheduler.tick();
    await waitFor(() => store.events.since(s.id).some((e) => e.type === 'tool_result'));
    expect(limited.recordFor(s.id)!.messages[0]).toMatch(/PLAN mode/);
    expect(store.events.since(s.id).find((e) => e.type === 'tool_result')!.payload).toMatchObject({
      ok: false,
    });
    const notices = store.events
      .since(s.id)
      .filter((e) => e.type === 'notice')
      .map((e) => (e.payload as { text: string }).text);
    expect(notices.join('\n')).toMatch(/Plan mode: Edit was blocked/);
    expect(notices.join('\n')).toMatch(/budget is enforced by turns only/);
    expect(notices.join('\n')).toMatch(/can't use laptop tools/);

    await limitedRunner.setMode(s.id, 'build', 'cli');
    await waitFor(() => store.events.since(s.id).some((e) => e.type === 'turn_end'));
    await limitedRunner.send(s.id, 'go', 'cli');
    await waitFor(() => limited.recordFor(s.id)!.messages.length === 2);
    expect(limited.recordFor(s.id)!.messages[1]).toMatch(/BUILD mode[\s\S]*go$/);
  });

  it('keeps the process alive when parking a question, since it cannot resume', async () => {
    timeoutMs = 60;
    const s = newSession('asker');
    scripts[s.id] = { turns: [[{ question: 'Which one?' }], [{ done: 'done' }]] };
    await limitedScheduler.tick();
    await waitFor(() => store.sessions.require(s.id).wait_reason === 'question');
    await new Promise((r) => setTimeout(r, 100));
    expect(limitedRunner.isLive(s.id)).toBe(true);
    await limitedRunner.send(s.id, 'the first', 'cli');
    await waitFor(() => state(s.id) === 'ready_for_review');
    expect(limited.recordFor(s.id)!.starts).toHaveLength(1);
  });

  it('stops without interrupt support by closing, then recaps on the next message', async () => {
    const s = newSession('stubborn');
    scripts[s.id] = { turns: [[{ text: 'working on it' }, { wait: 10_000 }]] };
    await limitedScheduler.tick();
    await waitFor(
      () => limitedRunner.isLive(s.id) && store.events.since(s.id).some((e) => e.type === 'text'),
    );
    await limitedRunner.interrupt(s.id, 'dashboard');
    expect(limitedRunner.isLive(s.id)).toBe(false);
    expect(store.sessions.require(s.id)).toMatchObject({
      state: 'waiting',
      wait_reason: 'question',
    });

    const firstConversation = limited.recordFor(s.id)!.agentSessionId;
    await limitedRunner.send(s.id, 'try another way', 'cli');
    // A new conversation (it cannot resume), seeded with a recap of the old one.
    await waitFor(() => limited.recordFor(s.id)!.agentSessionId !== firstConversation);
    const second = limited.recordFor(s.id)!;
    expect(second.starts[0]!.resumeAgentSessionId).toBeUndefined();
    expect(second.messages[0]).toMatch(/continuing an Everlit session/);
    expect(second.messages[0]).toMatch(/You: working on it/);
    expect(second.messages[0]!.match(/try another way/g)).toHaveLength(1);
  });

  it('enforces the turn cap by counting turns itself', async () => {
    const s = newSession('chatty', { max_turns: 2, mode: 'plan' });
    scripts[s.id] = { turns: [[{ text: 'one' }]], afterScript: 'echo' };
    await limitedScheduler.tick();
    await waitFor(() => store.sessions.require(s.id).turns === 1);
    await limitedRunner.send(s.id, 'again', 'cli');
    await waitFor(() => state(s.id) === 'failed');
    expect(store.sessions.require(s.id).error).toMatch(/turn limit reached: 2 of 2/);
  });
});
