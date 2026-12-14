import { formatLoginCode } from '@everlit/protocol';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exec, hostConfigSchema } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import { buildHost, silentLogger, type Host } from '@everlit/host';
import { runCli } from './cli.js';
import { normalizeRemote } from './git.js';
import type { Io } from './io.js';

const git = (cwd: string, ...a: string[]) =>
  exec(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
    { cwd },
  );

let tmp: string;
let host: Host;
let base: string;
let originDir: string;
let laptop: string;
let everlitHome: string;

/** A terminal for one CLI run: piped stdin, captured stdout, and a way to "kill" it. */
function terminal(cwd: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let text = '';
  stdout.on('data', (d: Buffer) => (text += d.toString()));
  stderr.on('data', (d: Buffer) => (text += d.toString()));
  const abort = new AbortController();
  const io: Io = {
    stdin,
    stdout,
    stderr,
    env: { EVERLIT_HOME: everlitHome, NO_COLOR: '1', EVERLIT_SKIP_DAEMON: '1' },
    cwd,
    home: tmp,
    signal: abort.signal,
  };
  const waitFor = async (needle: string | RegExp, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!(typeof needle === 'string' ? text.includes(needle) : needle.test(text))) {
      if (Date.now() > end)
        throw new Error(`timed out waiting for ${String(needle)}; output so far:\n${text}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { io, stdin, kill: () => abort.abort(), output: () => text, waitFor };
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-cli-'));
  everlitHome = path.join(tmp, '.everlit');
  originDir = path.join(tmp, 'shop');
  fs.mkdirSync(originDir);
  fs.writeFileSync(path.join(originDir, 'README.md'), '# shop\n');
  await git(originDir, 'init', '--quiet');
  await git(originDir, 'add', '.');
  await git(originDir, 'commit', '--quiet', '-m', 'init');
  laptop = path.join(tmp, 'laptop-shop');
  await exec('git', ['clone', '--quiet', originDir, laptop]);

  const port = 20000 + Math.floor(Math.random() * 20000);
  host = await buildHost({
    config: hostConfigSchema.parse({
      data_dir: path.join(tmp, 'data'),
      listen: 'localhost',
      port,
      public_url: `http://127.0.0.1:${port}`,
    }),
    secrets: { EVERLIT_SECRET_KEY: 'k'.repeat(40) },
    logger: silentLogger(),
    configDir: tmp,
    builtins: [
      new FakeAdapter(() => ({
        turns: [[{ text: 'Here is my plan: add a cart module.' }]],
        afterScript: 'echo',
      })),
    ],
    runtimes: new SystemRuntimes(),
    services: {
      available: async () => false,
      up: async () => undefined,
      down: async () => undefined,
    },
  });
  base = await host.start({ hostname: '127.0.0.1', port });
}, 60_000);

afterAll(async () => {
  await host?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('everlit CLI', () => {
  it('normalizes remotes so ssh and https forms match', () => {
    expect(normalizeRemote('git@github.com:Me/Shop.git')).toBe('github.com/me/shop');
    expect(normalizeRemote('https://github.com/me/shop')).toBe('github.com/me/shop');
    expect(normalizeRemote('ssh://git@github.com/me/shop.git')).toBe('github.com/me/shop');
  });

  it('pairs with everlit login and refuses a used code', async () => {
    const owner = host.ctx.store.users.create('Sam');
    const { code } = host.ctx.auth.createPairingCode(owner.id, 'laptop');
    const t = terminal(laptop);
    // The one-line form the dashboard shows: the code carries the host.
    expect(await runCli(['login', formatLoginCode(code, base), '--name', 'test-mbp'], t.io)).toBe(
      0,
    );
    expect(t.output()).toContain('Paired "test-mbp"');
    const device = JSON.parse(fs.readFileSync(path.join(everlitHome, 'device.json'), 'utf8'));
    expect(device).toMatchObject({ host_url: base });
    expect(fs.statSync(path.join(everlitHome, 'device.json')).mode & 0o777).toBe(0o600);
    const again = terminal(laptop);
    expect(await runCli(['login', code, '--host', base], again.io)).toBe(1);
    const bare = terminal(laptop);
    expect(await runCli(['login', 'NOHOST12'], bare.io)).toBe(1);
    expect(bare.output()).toContain('everlit login CODE@your-host');
  });

  it('starts from the laptop state, survives the terminal closing, and reattaches with history', async () => {
    // Where the owner is: one unpushed commit, an edited file and a new file.
    fs.writeFileSync(path.join(laptop, 'cart.ts'), 'export const cart: string[] = [];\n');
    await git(laptop, 'add', 'cart.ts');
    await git(laptop, 'commit', '--quiet', '-m', 'wip: cart');
    fs.appendFileSync(path.join(laptop, 'README.md'), 'Edited on the laptop.\n');
    fs.writeFileSync(path.join(laptop, 'notes.txt'), 'scratch notes\n');

    // The repo is not imported yet: the CLI offers to import it (answer yes).
    const first = terminal(path.join(laptop));
    first.stdin.write('y\n');
    const run1 = runCli(['--prompt', 'add a shopping cart', '--plain'], first.io);
    await first.waitFor('Here is my plan: add a cart module.');
    expect(first.output()).toContain('Imported');
    expect(first.output()).toMatch(
      /Carrying in: on main, 1 unpushed commit, 1 changed file, 1 new file/,
    );

    const [session] = host.ctx.store.sessions.list();
    expect(session).toBeTruthy();
    expect(session!.mode).toBe('plan');
    const wt = session!.worktree_path!;
    expect(fs.readFileSync(path.join(wt, 'cart.ts'), 'utf8')).toContain('cart');
    expect(fs.readFileSync(path.join(wt, 'README.md'), 'utf8')).toContain('Edited on the laptop.');
    expect(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8')).toBe('scratch notes\n');

    // Close the terminal: the session keeps running on the host.
    first.kill();
    expect(await run1).toBe(0);
    expect(first.output()).toContain('keeps running on the host');
    await new Promise((r) => setTimeout(r, 200));
    const after = host.ctx.store.sessions.require(session!.id);
    expect(after.state).toBe('running');
    expect(host.ctx.runner.isLive(session!.id)).toBe(true);
    expect(after.watchers).toBe(0);

    // `everlit` again lists the open session; choose it and the full history replays.
    const second = terminal(laptop);
    second.stdin.write('1\n');
    const run2 = runCli(['--plain'], second.io);
    await second.waitFor(`1) ${session!.name}`);
    await second.waitFor('Here is my plan: add a cart module.');
    await second.waitFor('· live');
    second.stdin.write('what about tests?\n');
    await second.waitFor('ack: what about tests?');
    second.stdin.write('/go\n');
    await second.waitFor('build mode');
    second.stdin.write('/detach\n');
    expect(await run2).toBe(0);
  }, 60_000);

  it('pulls the session branch with every change into another clone', async () => {
    const name = host.ctx.store.sessions.list().find((x) => x.carry_in_json)!.name;
    // The working clone has local edits: pull refuses rather than clobber them.
    const dirty = terminal(laptop);
    expect(await runCli(['pull', name], dirty.io)).toBe(1);
    expect(dirty.output()).toMatch(/uncommitted changes/);

    // Work the agent has not committed yet (it finished its turn earlier, so this is new).
    const hostWt = host.ctx.store.sessions.find(name)!.worktree_path!;
    fs.writeFileSync(path.join(hostWt, 'checkout.ts'), 'export const checkout = true;\n');

    const other = path.join(tmp, 'other-clone');
    await exec('git', ['clone', '--quiet', originDir, other]);
    const t = terminal(other);
    expect(await runCli(['pull', name], t.io)).toBe(0);
    expect(t.output()).toMatch(new RegExp(`On everlit/${name} at [0-9a-f]{10}`));
    // The agent has not committed: the newest commit is a snapshot of its work.
    expect(t.output()).toMatch(/snapshot/);
    expect((await git(other, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim()).toBe(
      `everlit/${name}`,
    );
    expect(fs.readFileSync(path.join(other, 'cart.ts'), 'utf8')).toContain('cart');
    expect(fs.readFileSync(path.join(other, 'README.md'), 'utf8')).toContain(
      'Edited on the laptop.',
    );
    expect(fs.readFileSync(path.join(other, 'notes.txt'), 'utf8')).toBe('scratch notes\n');
    expect(fs.readFileSync(path.join(other, 'checkout.ts'), 'utf8')).toContain('checkout');
    // The session's own branch and index on the host are untouched by the snapshot.
    expect((await git(hostWt, 'status', '--porcelain')).stdout).toContain('?? checkout.ts');
  });

  it('lists, shows status, prints logs, queues and cancels sessions', async () => {
    const t = terminal(laptop);
    expect(await runCli(['ls'], t.io)).toBe(0);
    expect(t.output()).toMatch(/running|waiting|ready for review/);
    const s = terminal(laptop);
    expect(await runCli(['status'], s.io)).toBe(0);
    // No hands daemon is connected in this test, so the host reports the laptop offline.
    expect(s.output()).toContain('laptop test-mbp (this one): offline');
    const name = host.ctx.store.sessions.list()[0]!.name;
    const l = terminal(laptop);
    expect(await runCli(['logs', name], l.io)).toBe(0);
    expect(l.output()).toContain('Here is my plan');
    const n = terminal(laptop);
    expect(await runCli(['new', 'tidy the README', '--tonight', '--clean'], n.io)).toBe(0);
    expect(n.output()).toMatch(/queued for/);
    const queued = host.ctx.store.sessions.list().find((x) => x.prompt === 'tidy the README')!;
    expect(queued.start_after).toBeTruthy();
    const c = terminal(laptop);
    expect(await runCli(['cancel', queued.name], c.io)).toBe(0);
    expect(host.ctx.store.sessions.require(queued.id).state).toBe('cancelled');
    // `--clean` after the subcommand applies to it: nothing was carried in.
    expect(queued.carry_in_json).toBeNull();
    const d = terminal(laptop);
    expect(await runCli(['doctor'], d.io)).toBe(0);
    expect(d.output()).toContain('this laptop is authorized');
  }, 60_000);

  it('explains what to do when the laptop is not paired', async () => {
    const t = terminal(laptop);
    t.io.env = { EVERLIT_HOME: path.join(tmp, 'nobody'), NO_COLOR: '1' };
    expect(await runCli(['ls'], t.io)).toBe(1);
    expect(t.output()).toMatch(/not paired yet/);
  });
});

// `everlit open` with real Mutagen (runs where Mutagen is installed). On a loopback host the
// mirror's far side is the worktree path itself; production adds Tailscale SSH.
const { Mutagen, HandsDaemon } = await import('@everlit/hands');
const mutagenAvailable = !!(await new Mutagen().version());
describe.skipIf(!mutagenAvailable)('everlit open (real Mutagen)', () => {
  it('mirrors a live session both ways, reports conflicts, and is removed when the session ends', async () => {
    const mut = new Mutagen();
    const s = host.ctx.store.sessions.list().find((x) => x.carry_in_json && x.worktree_path)!;
    const mirrorHome = path.join(tmp, 'mirror-home');
    const t = terminal(laptop);
    t.io.env = { ...t.io.env, EVERLIT_MIRROR_HOME: mirrorHome };
    const code = await runCli(['open', s.name, '--no-open'], t.io);
    expect(code, t.output()).toBe(0);
    const repoName = host.ctx.store.repos.require(s.repo_id).full_name.split('/').pop()!;
    const folder = path.join(mirrorHome, 'everlit', repoName, s.name);
    expect(t.output()).toContain(`mirrored at ${folder}`);
    const wt = s.worktree_path!;

    // The first sync brought the session's files, and not .git.
    expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toContain(
      'Edited on the laptop.',
    );
    expect(fs.existsSync(path.join(folder, '.git'))).toBe(false);

    const within = async (file: string, text: string, ms = 3000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    // An agent edit appears in the mirror within 3 seconds, and the other way round.
    fs.writeFileSync(path.join(wt, 'agent.ts'), 'from the agent\n');
    expect(await within(path.join(folder, 'agent.ts'), 'from the agent\n')).toBe(true);
    fs.writeFileSync(path.join(folder, 'mine.ts'), 'from my editor\n');
    expect(await within(path.join(wt, 'mine.ts'), 'from my editor\n')).toBe(true);

    // Running open again reuses the same mirror.
    const again = terminal(laptop);
    again.io.env = { ...again.io.env, EVERLIT_MIRROR_HOME: mirrorHome };
    expect(await runCli(['open', s.name, '--no-open'], again.io)).toBe(0);
    expect((await mut.list()).filter((m) => m.sessionId === s.id)).toHaveLength(1);

    // A real conflict: both sides change the same file while the sync is paused.
    const name = `everlit-${s.name}`;
    await exec('mutagen', ['sync', 'pause', name]);
    fs.writeFileSync(path.join(folder, 'agent.ts'), 'laptop version\n');
    fs.writeFileSync(path.join(wt, 'agent.ts'), 'host version\n');
    await exec('mutagen', ['sync', 'resume', name]);
    await exec('mutagen', ['sync', 'flush', name], { check: false });
    const daemon = new HandsDaemon({
      everlitDir: everlitHome,
      home: tmp,
      log: () => undefined,
      mirrorIntervalMs: 0,
    });
    const end = Date.now() + 10_000;
    while (!host.ctx.mirrors.get(s.id)?.conflicts.length && Date.now() < end) {
      await daemon.syncMirrors();
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(host.ctx.mirrors.get(s.id)).toMatchObject({
      conflicts: [{ path: 'agent.ts', laptop: 'changed', host: 'changed' }],
    });
    expect(
      host.ctx.store.events
        .since(s.id)
        .some((e) =>
          String((e.payload as { text?: string }).text).includes('Mirror conflict: agent.ts'),
        ),
    ).toBe(true);

    // The session ends: the daemon removes the mirror and its folder.
    await host.ctx.runner.cancel(s.id, 'test');
    await daemon.syncMirrors();
    expect((await mut.list()).some((m) => m.sessionId === s.id)).toBe(false);
    expect(fs.existsSync(folder)).toBe(false);
  }, 60_000);
});
