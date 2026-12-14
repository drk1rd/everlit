import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveKey, envYamlSchema, exec, parseYamlText } from '@everlit/core';
import { ClaudeAdapter } from '@everlit/adapter-claude';
import { runShell, SystemRuntimes } from '@everlit/env';
import { Store } from '@everlit/store';
import { Bus } from '../bus.js';
import { DockerCompose } from '../env/docker.js';
import { EnvironmentManager } from '../env/manager.js';
import { silentLogger } from '../logger.js';
import { SessionRunner } from '../runner/runner.js';
import { Scheduler } from '../runner/scheduler.js';
import { Worktrees } from '../runner/worktrees.js';
import { createFixEnvironmentSession } from './create.js';
import { sessionHooks } from './hooks.js';

/*
 * P4 done-when: "Fix with agent turns a broken sample environment into a passing check."
 * Real model; runs only with EVERLIT_E2E=1 and ANTHROPIC_API_KEY.
 */
const enabled = process.env.EVERLIT_E2E === '1' && !!process.env.ANTHROPIC_API_KEY;

describe.skipIf(!enabled)('Fix with agent (real model)', () => {
  it(
    'repairs a broken env.yaml so setup and check pass',
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-fixenv-'));
      const origin = path.join(tmp, 'origin');
      fs.mkdirSync(path.join(origin, '.everlit'), { recursive: true });
      fs.mkdirSync(path.join(origin, 'test'));
      fs.writeFileSync(
        path.join(origin, 'package.json'),
        JSON.stringify({ name: 'broken', private: true }),
      );
      fs.writeFileSync(
        path.join(origin, 'test', 'basic.test.mjs'),
        "import test from 'node:test';\ntest('ok', () => {});\n",
      );
      // Broken on purpose: `npm ci` needs a package-lock.json, which the repo does not have.
      fs.writeFileSync(
        path.join(origin, '.everlit', 'env.yaml'),
        'setup: npm ci\ncheck: node --test\nports: 1\n',
      );
      const git = (...a: string[]) =>
        exec(
          'git',
          ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
          { cwd: origin },
        );
      await git('init', '--quiet');
      await git('add', '.');
      await git('commit', '--quiet', '-m', 'init');

      const store = Store.open(':memory:');
      const dataDir = path.join(tmp, 'data');
      const worktrees = new Worktrees(dataDir);
      const env = new EnvironmentManager({
        store,
        worktrees,
        logger: silentLogger(),
        dataDir,
        secretKey: deriveKey('k'.repeat(40)),
        runtimes: new SystemRuntimes(),
        services: new DockerCompose(),
      });
      const repo = store.repos.create({
        full_name: 'me/broken',
        source_url: origin,
        default_branch: 'main',
        clone_path: worktrees.clonePathFor('broken'),
      });
      expect((await env.prepareRepo(repo)).status).toBe('failed');

      const bus = new Bus();
      const claude = new ClaudeAdapter({
        apiKey: process.env.ANTHROPIC_API_KEY!,
        configDir: path.join(dataDir, 'claude'),
        model: process.env.EVERLIT_E2E_MODEL ?? 'claude-opus-5-5',
        effort: 'low',
      });
      const runner = new SessionRunner({
        store,
        bus,
        adapters: { claude },
        worktrees,
        logger: silentLogger(),
        hooks: {
          ...sessionHooks({
            store,
            worktrees,
            logger: silentLogger(),
            prepare: (s, r, wt) => env.prepareSession(s, r, wt),
          }),
          policy: () => 'allow',
        },
      });
      const session = createFixEnvironmentSession(store, repo.id, 'claude');
      await new Scheduler(store, runner, bus, silentLogger()).tick();
      const deadline = Date.now() + 8 * 60_000;
      while (!['ready_for_review', 'failed'].includes(store.sessions.require(session.id).state)) {
        if (Date.now() > deadline) throw new Error('the fix session did not finish');
        await new Promise((r) => setTimeout(r, 1000));
      }
      expect(store.sessions.require(session.id).state).toBe('ready_for_review');

      // The session's branch now has an env.yaml whose setup and check pass.
      const wt = store.sessions.require(session.id).worktree_path!;
      const fixed = parseYamlText(
        envYamlSchema,
        fs.readFileSync(path.join(wt, '.everlit', 'env.yaml'), 'utf8'),
        'env.yaml',
      );
      const shellEnv = { PATH: process.env.PATH!, HOME: os.homedir() };
      if (fixed.setup)
        expect((await runShell(fixed.setup, { cwd: wt, env: shellEnv })).code).toBe(0);
      expect((await runShell(fixed.check!, { cwd: wt, env: shellEnv })).code).toBe(0);
      expect(store.sessions.require(session.id).cost_usd).toBeLessThan(
        store.sessions.require(session.id).budget_usd,
      );
      await runner.shutdown();
      store.close();
    },
    10 * 60_000,
  );
});
