import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exec } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { Store } from '@everlit/store';
import { Bus } from '../bus.js';
import { silentLogger } from '../logger.js';
import { SessionRunner } from '../runner/runner.js';
import { Scheduler } from '../runner/scheduler.js';
import { Worktrees } from '../runner/worktrees.js';
import { createFixEnvironmentSession, createSession } from './create.js';
import { everlitFirstMessage, parseWrapUp, sessionHooks } from './hooks.js';

const git = (cwd: string, ...a: string[]) =>
  exec(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
    { cwd },
  );

async function until<T>(fn: () => T, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

let tmp: string;
let store: Store;
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-hooks-'));
  const origin = path.join(tmp, 'origin');
  fs.mkdirSync(origin);
  fs.writeFileSync(path.join(origin, 'a.txt'), 'a\n');
  await git(origin, 'init', '--quiet');
  await git(origin, 'add', '.');
  await git(origin, 'commit', '--quiet', '-m', 'init');
  store = Store.open(':memory:');
  store.repos.create({
    id: 'r1',
    full_name: 'me/shop',
    source_url: origin,
    default_branch: 'main',
    clone_path: path.join(tmp, 'data/repos/r1.git'),
  });
});
afterEach(() => store.close());

describe('wrap-up parsing', () => {
  it('reads Summary and Lessons sections', () => {
    const w = parseWrapUp(
      'Done!\n\n## Summary\nAdded a cart.\nTests pass.\n\n## Lessons\n- Run `pnpm db:seed` before e2e\n- none\n* Prices are in cents\n- a\n- b',
    );
    expect(w.summary).toBe('Added a cart.\nTests pass.');
    expect(w.lessons).toEqual(['Run `pnpm db:seed` before e2e', 'Prices are in cents', 'a']);
    expect(parseWrapUp('no sections').lessons).toEqual([]);
  });
});

describe('session hooks', () => {
  it('commits the work, records the summary, and a lesson reaches the next session', async () => {
    const worktrees = new Worktrees(path.join(tmp, 'data'));
    const fake = new FakeAdapter((input) =>
      input.firstMessage.includes('first task')
        ? {
            turns: [
              [
                { wait: 400 },
                { text: '## Summary\nWrote b.txt.\n## Lessons\n- Prices are stored in cents' },
              ],
            ],
          }
        : { turns: [[{ text: '## Summary\nNothing to do.\n## Lessons\n- none' }]] },
    );
    const bus = new Bus();
    const runner = new SessionRunner({
      store,
      bus,
      adapters: { claude: fake },
      worktrees,
      logger: silentLogger(),
      hooks: sessionHooks({ store, worktrees, logger: silentLogger() }),
    });
    const scheduler = new Scheduler(store, runner, bus, silentLogger());
    const first = createSession(
      store,
      { repoId: 'r1', prompt: 'the first task', origin: 'dashboard' },
      'claude',
    );
    expect(first.branch).toBe(`everlit/${first.name}`);
    expect(first.mode).toBe('build');
    await scheduler.tick();
    // The agent "edits" a file while it works.
    const wt = await until(() => store.sessions.get(first.id)?.worktree_path);
    fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n');
    await until(() => store.sessions.require(first.id).state === 'ready_for_review');
    expect(store.sessions.require(first.id).summary).toBe('Wrote b.txt.');
    const log = await exec('git', ['log', '--format=%s%n%b', '-1'], { cwd: wt });
    expect(log.stdout).toContain('Wrote b.txt.');
    expect((await exec('git', ['status', '--porcelain'], { cwd: wt })).stdout).toBe('');
    expect(store.repos.require('r1').memory_md).toBe('- Prices are stored in cents');

    const second = createSession(
      store,
      { repoId: 'r1', prompt: 'the second task', origin: 'cli' },
      'claude',
    );
    expect(second.mode).toBe('plan');
    expect(everlitFirstMessage(second, store.repos.require('r1'), [])).toContain(
      '- Prices are stored in cents',
    );
    await runner.shutdown();
  });

  it('creates a Fix with agent session from a failed check log', () => {
    const logRef = path.join(tmp, 'check.log');
    fs.writeFileSync(logRef, '$ pnpm test\nError: Cannot find module vitest\n');
    store.environments.upsert('r1', {
      env_yaml: 'check: pnpm test\nports: 3\n',
      source: 'detected',
      status: 'failed',
      log_ref: logRef,
    });
    const s = createFixEnvironmentSession(store, 'r1', 'claude');
    expect(s.mode).toBe('build');
    expect(s.prompt).toContain('Cannot find module vitest');
    expect(s.prompt).toContain('check: pnpm test');
    expect(() => createFixEnvironmentSession(store, 'nope', 'claude')).toThrow();
  });
});
