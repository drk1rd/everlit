import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deriveKey, exec } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import { Store, type Repo } from '@everlit/store';
import { Bus } from '../bus.js';
import { silentLogger } from '../logger.js';
import { SessionRunner, type PreparedSession } from '../runner/runner.js';
import { Scheduler } from '../runner/scheduler.js';
import { Worktrees } from '../runner/worktrees.js';
import { DockerCompose } from './docker.js';
import { EnvironmentManager } from './manager.js';

const SECRET = 'sk_test_everlit_0123456789';

const git = (cwd: string, ...args: string[]) =>
  exec(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args],
    { cwd },
  );

async function makeOrigin(
  dir: string,
  files: Record<string, string>,
  install: boolean,
): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  // A real lockfile, so setup runs `pnpm install --frozen-lockfile` against the shared store.
  if (install)
    await exec('pnpm', ['install', '--lockfile-only', '--silent'], {
      cwd: dir,
      timeoutMs: 120_000,
    });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n');
  await git(dir, 'init', '--quiet');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '--quiet', '-m', 'init');
}

async function waitFor<T>(fn: () => T, ms = 60_000): Promise<NonNullable<T>> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

let tmp: string;
let store: Store;
let worktrees: Worktrees;
let env: EnvironmentManager;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-envmgr-'));
  store = Store.open(':memory:');
  worktrees = new Worktrees(path.join(tmp, 'data'));
  env = new EnvironmentManager({
    store,
    worktrees,
    logger: silentLogger(),
    dataDir: path.join(tmp, 'data'),
    secretKey: deriveKey('k'.repeat(40)),
    runtimes: new SystemRuntimes(),
    services: new DockerCompose(),
    commandTimeoutMs: 120_000,
  });
});

afterAll(() => {
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function importRepo(name: string, origin: string): Repo {
  return store.repos.create({
    full_name: `me/${name}`,
    source_url: origin,
    default_branch: 'main',
    clone_path: worktrees.clonePathFor(name),
  });
}

describe('project environment (Node)', () => {
  let repo: Repo;

  beforeAll(async () => {
    const origin = path.join(tmp, 'shop');
    await makeOrigin(
      origin,
      {
        'package.json': JSON.stringify({
          name: 'shop',
          private: true,
          scripts: { test: 'node test.mjs' },
          dependencies: { 'is-number': '7.0.0' },
        }),
        '.nvmrc': '22\n',
        'test.mjs': [
          "import isNumber from 'is-number';",
          'if (!isNumber(5)) process.exit(1);',
          "if (!process.env.STRIPE_TEST_KEY) { console.error('no secret'); process.exit(2); }",
          "console.log('secret is', process.env.STRIPE_TEST_KEY);",
          "console.log('anthropic key visible:', !!process.env.ANTHROPIC_API_KEY);",
        ].join('\n'),
      },
      true,
    );
    repo = importRepo('shop', origin);
  }, 180_000);

  it('detects the environment and passes check with a secret that never reaches the log', async () => {
    const { row, notes } = await env.refreshDefinition(repo);
    expect(row.source).toBe('detected');
    expect(notes.join(' ')).toMatch(/pnpm/);
    // Declare the secret the tests need, as the owner would on the Repo page.
    env.setFromDashboard(repo.id, row.env_yaml + 'secrets: [STRIPE_TEST_KEY]\n');
    env.setSecret(repo.id, 'STRIPE_TEST_KEY', SECRET);
    expect(() => env.setSecret(repo.id, 'bad-name', 'x')).toThrow(/UPPER_SNAKE_CASE/);

    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-leak';
    const result = await env.prepareRepo(repo);
    delete process.env.ANTHROPIC_API_KEY;
    const log = fs.readFileSync(result.logRef, 'utf8');
    expect(result, log).toMatchObject({ status: 'ready' });
    expect(store.environments.get(repo.id)!.status).toBe('ready');
    expect(log).toContain('secret is [redacted:STRIPE_TEST_KEY]');
    expect(log).not.toContain(SECRET);
    expect(log).toContain('anthropic key visible: false');
    expect(store.secrets.names(repo.id).map((s) => s.name)).toEqual(['STRIPE_TEST_KEY']);
  }, 180_000);

  it('prepares two sessions at once: fast setup, separate ports, secrets only in tool env', async () => {
    const bus = new Bus();
    const prepared = new Map<string, PreparedSession & { ms: number }>();
    const fake = new FakeAdapter((input) => ({
      turns: [[{ text: `the key is ${input.toolEnv?.STRIPE_TEST_KEY}` }, { wait: 60_000 }]],
    }));
    const runner = new SessionRunner({
      store,
      bus,
      adapters: { claude: fake },
      worktrees,
      logger: silentLogger(),
      hooks: {
        prepare: async (s, r, wt) => {
          const t = Date.now();
          const p = await env.prepareSession(s, r, wt);
          prepared.set(s.id, { ...p, ms: Date.now() - t });
          return p;
        },
      },
    });
    store.settings.patch({ runner: { max_parallel_sessions: 2 } });
    const mk = (name: string) =>
      store.sessions.create({
        repo_id: repo.id,
        name,
        origin: 'dashboard',
        mode: 'build',
        prompt: 'start the dev server',
        branch: `everlit/${name}`,
        budget_usd: 1,
        max_turns: 5,
      });
    const a = mk('dev-a');
    const b = mk('dev-b');
    await new Scheduler(store, runner, bus, silentLogger()).tick();
    await waitFor(() => prepared.size === 2 && runner.isLive(a.id) && runner.isLive(b.id), 120_000);

    const pa = prepared.get(a.id)!;
    const pb = prepared.get(b.id)!;
    expect(pa.warnings ?? [], (pa.warnings ?? []).join('\n')).toEqual([]);
    // Setup reuses the repo's package cache, so each worktree is ready in seconds.
    expect(Math.max(pa.ms, pb.ms)).toBeLessThan(10_000);
    const wtA = store.sessions.require(a.id).worktree_path!;
    expect(fs.existsSync(path.join(wtA, 'node_modules', 'is-number'))).toBe(true);

    // Each session has its own port block; both dev servers listen at once.
    const portA = Number(pa.toolEnv!.PORT);
    const portB = Number(pb.toolEnv!.PORT);
    expect(portA).not.toBe(portB);
    expect(Math.abs(portA - portB)).toBeGreaterThanOrEqual(3);
    const servers = [pa, pb].map((p, i) =>
      spawn(
        process.execPath,
        [
          '-e',
          "require('http').createServer((q,r)=>r.end(process.env.WHO)).listen(process.env.PORT)",
        ],
        {
          env: { ...p.toolEnv, WHO: i === 0 ? 'a' : 'b' },
        },
      ),
    );
    try {
      const get = (port: number) =>
        new Promise<string>((resolve, reject) => {
          const tryOnce = (left: number) =>
            http
              .get(`http://127.0.0.1:${port}`, (res) => {
                let body = '';
                res.on('data', (d: Buffer) => (body += d.toString()));
                res.on('end', () => resolve(body));
              })
              .on('error', (e) =>
                left > 0 ? setTimeout(() => tryOnce(left - 1), 100) : reject(e),
              );
          tryOnce(50);
        });
      expect(await get(portA)).toBe('a');
      expect(await get(portB)).toBe('b');
    } finally {
      servers.forEach((s) => s.kill());
    }

    // The secret is in the tool env, but scrubbed from every event.
    expect(pa.toolEnv!.STRIPE_TEST_KEY).toBe(SECRET);
    expect(pa.toolEnv!.ANTHROPIC_API_KEY).toBeUndefined();
    await waitFor(() => store.events.since(a.id).some((e) => e.type === 'text'));
    const all = JSON.stringify([...store.events.since(a.id), ...store.events.since(b.id)]);
    expect(all).not.toContain(SECRET);
    expect(all).toContain('[redacted:STRIPE_TEST_KEY]');

    await runner.cancel(a.id, 'test');
    await runner.cancel(b.id, 'test');
    expect(store.ports.get('session', a.id)).toBeUndefined();
    await runner.shutdown();
  }, 180_000);

  it('marks a failing check as failed with the log, and sessions start with a warning', async () => {
    env.setFromDashboard(repo.id, 'setup: "true"\ncheck: "echo broken && exit 4"\nports: 1\n');
    const r = await env.prepareRepo(repo);
    expect(r).toMatchObject({ status: 'failed', reason: 'check failed (exit 4)' });
    expect(fs.readFileSync(r.logRef, 'utf8')).toContain('broken');
    const s = store.sessions.create({
      repo_id: repo.id,
      name: 'warned',
      origin: 'dashboard',
      mode: 'plan',
      prompt: 'x',
      branch: 'everlit/warned',
      budget_usd: 1,
      max_turns: 5,
    });
    const wt = path.join(tmp, 'data', 'sessions', s.id, 'work');
    fs.mkdirSync(wt, { recursive: true });
    const p = await env.prepareSession(s, repo, wt);
    expect((p.warnings ?? []).join('\n')).toMatch(/not ready \(failed\)/);
  }, 60_000);
});

// Postgres needs Docker; runs where the daemon is up (CI and the server), skipped otherwise.
const docker = await new DockerCompose().available();
describe.skipIf(!docker)('project environment (Node + Postgres, Docker)', () => {
  it('detects the database, starts it on its own port and passes check', async () => {
    const origin = path.join(tmp, 'pgshop');
    await makeOrigin(
      origin,
      {
        'package.json': JSON.stringify({
          name: 'pgshop',
          private: true,
          scripts: { test: 'node test.mjs' },
        }),
        'docker-compose.yml': [
          'services:',
          '  db:',
          '    image: postgres:16-alpine',
          '    environment: { POSTGRES_USER: shop, POSTGRES_PASSWORD: shop, POSTGRES_DB: shop_test }',
          '    ports: ["5432:5432"]',
          '    healthcheck: { test: ["CMD", "pg_isready", "-U", "shop"], interval: 1s, retries: 30 }',
        ].join('\n'),
        'test.mjs': [
          "import net from 'node:net';",
          'const u = new URL(process.env.DATABASE_URL);',
          "const s = net.connect(Number(u.port), '127.0.0.1', () => { console.log('db reachable on', u.port); s.end(); });",
          "s.on('error', (e) => { console.error(e.message); process.exit(1); });",
        ].join('\n'),
      },
      false,
    );
    const repo = importRepo('pgshop', origin);
    const { row } = await env.refreshDefinition(repo);
    expect(row.env_yaml).toContain('DATABASE_URL');
    expect(row.env_yaml).toContain('services: docker-compose.yml');
    try {
      const r = await env.prepareRepo(repo);
      expect(r.status, fs.readFileSync(r.logRef, 'utf8')).toBe('ready');
      expect(fs.readFileSync(r.logRef, 'utf8')).not.toMatch(/db reachable on 5432\b/);
    } finally {
      await env.servicesDown(repo.id);
    }
  }, 300_000);
});
