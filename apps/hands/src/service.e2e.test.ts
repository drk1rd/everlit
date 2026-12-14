/**
 * The hands daemon as a real login service (launchd on macOS, a systemd user unit on Linux),
 * installed by the real `everlit login`. Opt-in, because it changes this machine:
 *
 *   EVERLIT_SERVICE_E2E=1 pnpm vitest run service.e2e
 *
 * It refuses to run if ~/.everlit already exists (it never touches a real pairing), and it
 * uninstalls the service and removes ~/.everlit afterwards.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exec, hostConfigSchema } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import { buildHost, silentLogger, type Host } from '@everlit/host';

const enabled =
  process.env.EVERLIT_SERVICE_E2E === '1' &&
  ['darwin', 'linux', 'win32'].includes(process.platform);
const everlitDir = path.join(os.homedir(), '.everlit');
const here = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(here, '../../cli/dist/main.js');

describe.skipIf(!enabled)('hands daemon as a real login service', () => {
  let host: Host;
  let tmp: string;
  let installed = false;

  async function until<T>(fn: () => T, ms = 30_000): Promise<NonNullable<T>> {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v as NonNullable<T>;
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  beforeAll(async () => {
    if (fs.existsSync(everlitDir))
      throw new Error(`${everlitDir} exists; refusing to touch a real pairing`);
    if (!fs.existsSync(cliEntry)) throw new Error(`build first: ${cliEntry} is missing`);
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-svc-')));

    // A laptop project whose test script needs npm, which a bare service PATH would not find.
    const project = path.join(tmp, 'shop');
    fs.mkdirSync(project);
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({
        name: 'shop',
        private: true,
        scripts: { test: 'node -e "console.log(\'laptop tests pass\')"' },
      }),
    );
    fs.mkdirSync(everlitDir);
    fs.writeFileSync(
      path.join(everlitDir, 'hands.yaml'),
      `folders: [${JSON.stringify(project)}]\ncommands:\n  - match: "npm test"\nread_files: false\ntimeout_seconds: 120\n`,
    );

    const origin = path.join(tmp, 'origin');
    fs.mkdirSync(origin);
    fs.writeFileSync(path.join(origin, 'README.md'), '# shop\n');
    const git = (...a: string[]) =>
      exec(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
        { cwd: origin },
      );
    await git('init', '--quiet');
    await git('add', '.');
    await git('commit', '--quiet', '-m', 'init');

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
          turns: [
            [
              { hands: 'laptop_run', args: { command: 'npm test' } },
              { text: '## Summary\nLaptop tests pass.' },
            ],
          ],
        })),
      ],
      runtimes: new SystemRuntimes(),
      services: {
        available: async () => false,
        up: async () => undefined,
        down: async () => undefined,
      },
      githubPollMs: 0,
    });
    const base = await host.start({ hostname: '127.0.0.1', port });
    host.ctx.store.repos.create({
      id: 'r1',
      full_name: 'me/shop',
      source_url: origin,
      default_branch: 'main',
      clone_path: host.ctx.worktrees.clonePathFor('r1'),
      policy_yaml: 'allow: [laptop_run, laptop_status]\n',
    });
    const owner = host.ctx.store.users.create('Sam');
    const code = host.ctx.auth.createPairingCode(owner.id).code;

    // The real command a person runs, which pairs and installs the login service.
    const env = { ...process.env };
    delete env.EVERLIT_SKIP_DAEMON;
    const login = await exec(process.execPath, [cliEntry, 'login', `${code}@${base}`], {
      check: false,
      env,
      timeoutMs: 60_000,
    });
    installed = true;
    expect(login.code, login.stderr || login.stdout).toBe(0);
  }, 120_000);

  afterAll(async () => {
    if (installed)
      await exec(process.execPath, [cliEntry, 'hands', 'uninstall'], {
        check: false,
        timeoutMs: 30_000,
      });
    await host?.stop();
    fs.rmSync(everlitDir, { recursive: true, force: true });
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('starts with the login service, runs npm test for a session, and comes back after a restart', async () => {
    const deviceId = JSON.parse(fs.readFileSync(path.join(everlitDir, 'device.json'), 'utf8'))
      .device_id as string;
    await until(() => host.ctx.hands?.isOnline(deviceId));

    const run = async () => {
      const s = host.ctx.store.sessions.create({
        repo_id: 'r1',
        name: `s${Math.random().toString(36).slice(2, 7)}`,
        origin: 'dashboard',
        mode: 'build',
        prompt: 'run the tests on my laptop',
        branch: `everlit/${Math.random().toString(36).slice(2, 9)}`,
        budget_usd: 1,
        max_turns: 10,
        agent: 'fake',
      });
      host.ctx.scheduler.kick();
      await until(() => host.ctx.store.sessions.require(s.id).state === 'ready_for_review');
      return host.ctx.store.events.since(s.id).find((e) => e.type === 'tool_result')!.payload;
    };
    expect(await run()).toMatchObject({ ok: true, summary: 'exit 0' });

    // The service manager restarts the daemon if it dies: KeepAlive (launchd), Restart=always
    // (systemd), or on Windows the supervisor the logon task runs.
    const pid =
      process.platform === 'win32'
        ? (
            await exec(
              'powershell',
              [
                '-NoProfile',
                '-Command',
                "(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*main.js*hands*run*' -and $_.CommandLine -notlike '*--supervise*' } | Select-Object -First 1).ProcessId",
              ],
              { check: false },
            )
          ).stdout.trim()
        : (await exec('pgrep', ['-f', `${cliEntry} hands run`], { check: false })).stdout
            .trim()
            .split('\n')[0];
    expect(pid).toMatch(/^\d+$/);
    if (process.platform === 'win32')
      await exec('taskkill', ['/F', '/PID', pid!], { check: false });
    else process.kill(Number(pid), 'SIGKILL');
    await until(() => !host.ctx.hands?.isOnline(deviceId), 60_000);
    await until(() => host.ctx.hands?.isOnline(deviceId), 150_000);
    expect(await run()).toMatchObject({ ok: true, summary: 'exit 0' });
  }, 360_000);
});
