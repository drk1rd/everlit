import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deriveKey, exec } from '@everlit/core';
import { claudeCodeRuntimeDirs, spawnInSandbox } from '@everlit/adapter-claude';
import { SystemRuntimes } from '@everlit/env';
import { Store } from '@everlit/store';
import { silentLogger } from '../logger.js';
import { Worktrees } from '../runner/worktrees.js';
import { SessionContainers } from './containers.js';
import { DockerCompose } from './docker.js';
import { EnvironmentManager } from './manager.js';

/*
 * v0.2 session containers, against a real Docker daemon. Skipped where Docker is not running;
 * CI runs them.
 */
const docker = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 15_000 }).status === 0;
const IMAGE = 'debian:bookworm-slim';
const SECRET = 'sk_test_container_0123456789';

function run(
  sandbox: ReturnType<SessionContainers['sandbox']>,
  script: string,
  cwd: string,
  env: Record<string, string> = {},
) {
  const w = sandbox.wrap('/bin/sh', ['-c', script], { cwd, env });
  const r = spawnSync(w.command, w.args, { env: w.env, encoding: 'utf8', timeout: 60_000 });
  return { ...r, argv: w.args };
}

describe.skipIf(!docker)('session containers', () => {
  let tmp: string;
  const containers = new SessionContainers();
  const ids: string[] = [];

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-ctr-')));
    await exec('docker', ['pull', '--quiet', IMAGE], { timeoutMs: 300_000 });
  }, 320_000);

  afterAll(async () => {
    for (const id of ids) await containers.remove(id);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('runs commands at the same paths, as the host user, with values kept off the command line', async () => {
    const id = `01TESTCTR${Date.now()}`;
    ids.push(id);
    const work = path.join(tmp, 's1', 'work');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'hello.txt'), 'from the host\n');
    const c = await containers.start(
      id,
      IMAGE,
      { readWrite: [work], readOnly: [] },
      {
        home: path.join(tmp, 's1', 'home'),
        env: {},
        workdir: work,
      },
    );
    const r = run(
      c.sandbox,
      'pwd; cat hello.txt; echo made-inside > made.txt; id -u; head -1 /etc/os-release; printf %s "$TOKEN"',
      work,
      { TOKEN: SECRET, PATH: '/host/only' },
    );
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines[0]).toBe(work);
    expect(lines[1]).toBe('from the host');
    expect(lines[2]).toBe(String(process.getuid?.() ?? 0));
    expect(lines[3]).toMatch(/Debian/);
    expect(lines[4]).toBe(SECRET);
    // The value reached the container through the environment, never through argv.
    expect(r.argv.join(' ')).not.toContain(SECRET);
    expect(r.argv.join(' ')).not.toContain('/host/only');
    // What the agent writes inside lands in the worktree on the host.
    expect(fs.readFileSync(path.join(work, 'made.txt'), 'utf8')).toBe('made-inside\n');

    // Starting again reuses the running container.
    const again = await containers.start(
      id,
      IMAGE,
      { readWrite: [work], readOnly: [] },
      {
        home: path.join(tmp, 's1', 'home'),
        env: {},
        workdir: work,
      },
    );
    expect(again.name).toBe(c.name);
    await containers.remove(id);
    const gone = await exec('docker', ['inspect', c.name], { check: false });
    expect(gone.code).not.toBe(0);
  }, 120_000);

  it('refuses Alpine images, whose libc cannot run the agent', async () => {
    await exec('docker', ['pull', '--quiet', 'alpine:3.20'], { timeoutMs: 300_000 });
    const id = `01TESTALP${Date.now()}`;
    ids.push(id);
    const work = path.join(tmp, 's2');
    fs.mkdirSync(work, { recursive: true });
    await expect(
      containers.start(
        id,
        'alpine:3.20',
        { readWrite: [work], readOnly: [] },
        {
          home: path.join(work, 'home'),
          env: {},
          workdir: work,
        },
      ),
    ).rejects.toThrow(/glibc/);
    const left = await exec('docker', ['inspect', SessionContainers.nameFor(id)], { check: false });
    expect(left.code).not.toBe(0);
  }, 320_000);

  it('runs setup inside the container for a repo with a devcontainer.json, and removes it at the end', async () => {
    const store = Store.open(':memory:');
    const data = path.join(tmp, 'data');
    const worktrees = new Worktrees(data);
    const env = new EnvironmentManager({
      store,
      worktrees,
      logger: silentLogger(),
      dataDir: data,
      secretKey: deriveKey('k'.repeat(40)),
      runtimes: new SystemRuntimes(),
      services: new DockerCompose(),
      commandTimeoutMs: 120_000,
      containers,
      containerMounts: { readOnly: [], readWrite: [] },
    });
    const repo = store.repos.create({
      id: 'r1',
      full_name: 'me/shop',
      source_url: tmp,
      default_branch: 'main',
      clone_path: worktrees.clonePathFor('r1'),
    });
    const session = store.sessions.create({
      repo_id: repo.id,
      name: 'boxed-otter',
      origin: 'dashboard',
      mode: 'build',
      prompt: 'x',
      branch: 'everlit/boxed-otter',
      budget_usd: 1,
      max_turns: 5,
    });
    ids.push(session.id);
    const work = worktrees.worktreePathFor(session.id);
    fs.mkdirSync(path.join(work, '.devcontainer'), { recursive: true });
    fs.mkdirSync(path.join(work, '.everlit'), { recursive: true });
    fs.writeFileSync(
      path.join(work, '.devcontainer', 'devcontainer.json'),
      `// A devcontainer with comments and a trailing comma\n{ "image": "${IMAGE}", "containerEnv": { "SHOP_MODE": "dev" }, }\n`,
    );
    fs.writeFileSync(
      path.join(work, '.everlit', 'env.yaml'),
      'setup: cat /etc/debian_version > where.txt && printf %s "$SHOP_MODE" > mode.txt\n',
    );

    const prepared = await env.prepareSession(session, repo, work);
    expect(prepared.warnings ?? []).not.toContainEqual(
      expect.stringMatching(/running on the host/i),
    );
    expect(prepared.sandbox?.describe).toContain(SessionContainers.nameFor(session.id));
    // The host is not Debian (or not this one): the file proves setup ran in the container.
    expect(fs.readFileSync(path.join(work, 'where.txt'), 'utf8').trim()).toMatch(/^12\./);
    expect(fs.readFileSync(path.join(work, 'mode.txt'), 'utf8')).toBe('dev');
    expect(prepared.runDir && fs.existsSync(prepared.runDir)).toBe(true);

    await env.endSession(session.id);
    const gone = await exec('docker', ['inspect', SessionContainers.nameFor(session.id)], {
      check: false,
    });
    expect(gone.code).not.toBe(0);
    store.close();
  }, 320_000);

  // The real Claude Code binary, mounted from the host, runs inside the container. It is a
  // Linux binary, so this runs on Linux hosts (CI) only.
  const runtime = claudeCodeRuntimeDirs();
  const binary = runtime
    .map((d) => path.join(d, 'claude'))
    .find((p) => process.platform === 'linux' && fs.existsSync(p));
  it.skipIf(!binary)(
    'runs the Claude Code binary inside the container',
    async () => {
      const id = `01TESTBIN${Date.now()}`;
      ids.push(id);
      const work = path.join(tmp, 's4');
      fs.mkdirSync(work, { recursive: true });
      const c = await containers.start(
        id,
        IMAGE,
        { readWrite: [work], readOnly: runtime },
        {
          home: path.join(work, 'home'),
          env: {},
          workdir: work,
        },
      );
      const child = spawnInSandbox(c.sandbox, {
        command: binary!,
        args: ['--version'],
        cwd: work,
        env: {},
        signal: new AbortController().signal,
      });
      const out = await new Promise<string>((resolve) => {
        let s = '';
        child.stdout.on('data', (d: Buffer) => (s += d.toString()));
        child.on('exit', () => resolve(s));
      });
      expect(out).toMatch(/\d+\.\d+\.\d+/);
    },
    120_000,
  );
});
