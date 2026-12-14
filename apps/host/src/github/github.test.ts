import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exec, hostConfigSchema } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import { buildHost, type Host } from '../host.js';
import { silentLogger } from '../logger.js';

/**
 * A small stand-in for GitHub: the endpoints Everlit calls, with app JWTs verified against the
 * app's public key. Pushes go to a local bare repository playing the remote.
 */
class FakeGithub {
  server = http.createServer((req, res) => void this.handle(req, res));
  url = '';
  keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  pem = this.keys.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  pulls: {
    number: number;
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
    state: 'open' | 'closed';
    merged: boolean;
    labels: string[];
  }[] = [];
  issues = [
    { number: 7, title: 'Add a wishlist', body: 'Users want to save items.', labels: ['everlit'] },
  ];
  comments: { issue: number; body: string }[] = [];
  checkRuns: { name: string; status: string; conclusion: string | null }[] = [];
  tokensIssued = 0;
  jwtsVerified = 0;

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  private verifyJwt(authz: string | undefined): boolean {
    const m = /^bearer (.+)\.(.+)\.(.+)$/i.exec(authz ?? '');
    if (!m) return false;
    const ok = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${m[1]}.${m[2]}`),
      this.keys.publicKey,
      Buffer.from(m[3]!, 'base64url'),
    );
    const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString()) as {
      iss: string | number;
    };
    if (ok && String(claims.iss) === '1234') this.jwtsVerified++;
    return ok;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length
      ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
      : {};
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const authed = () =>
      /^(token|bearer) (ghs_|github_pat_)/i.test(req.headers.authorization ?? '');
    let m: RegExpExecArray | null;

    if (req.method === 'POST' && (m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(p))) {
      if (m[1] !== 'good-code') return send(404, { message: 'Not Found' });
      return send(201, {
        id: 1234,
        slug: 'everlit-test',
        html_url: `${this.url}/apps/everlit-test`,
        owner: { login: 'me' },
        pem: this.pem,
        client_id: 'Iv1.x',
        client_secret: 'cs',
        webhook_secret: null,
      });
    }
    if (req.method === 'GET' && (m = /^\/app\/installations\/(\d+)$/.exec(p))) {
      if (!this.verifyJwt(req.headers.authorization)) return send(401, { message: 'bad jwt' });
      return send(200, { id: Number(m[1]), account: { login: 'me' } });
    }
    if (req.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(p)) {
      if (!this.verifyJwt(req.headers.authorization)) return send(401, { message: 'bad jwt' });
      this.tokensIssued++;
      return send(201, {
        token: `ghs_test${this.tokensIssued}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        permissions: {},
        repository_selection: 'all',
      });
    }
    if (req.method === 'GET' && p === '/user') {
      if (!authed()) return send(401, { message: 'Bad credentials' });
      return send(200, { login: 'me' });
    }
    if (!authed()) return send(401, { message: 'Bad credentials' });
    if (req.method === 'GET' && p === '/installation/repositories') {
      return send(200, {
        total_count: 1,
        repositories: [{ full_name: 'me/shop', default_branch: 'main', private: true }],
      });
    }
    if (req.method === 'GET' && p === '/repos/me/shop')
      return send(200, { full_name: 'me/shop', default_branch: 'main' });
    if (req.method === 'GET' && p === '/repos/me/shop/pulls') {
      const head = url.searchParams.get('head')?.split(':')[1];
      return send(
        200,
        this.pulls.filter((x) => !head || x.head === head).map((x) => this.pullView(x)),
      );
    }
    if (req.method === 'POST' && p === '/repos/me/shop/pulls') {
      const pr = {
        number: 100 + this.pulls.length,
        head: String(body.head),
        base: String(body.base),
        title: String(body.title),
        body: String(body.body),
        draft: !!body.draft,
        state: 'open' as const,
        merged: false,
        labels: [] as string[],
      };
      this.pulls.push(pr);
      return send(201, this.pullView(pr));
    }
    if ((m = /^\/repos\/me\/shop\/pulls\/(\d+)$/.exec(p))) {
      const pr = this.pulls.find((x) => x.number === Number(m![1]));
      if (!pr) return send(404, { message: 'Not Found' });
      if (req.method === 'PATCH') pr.body = String(body.body ?? pr.body);
      return send(200, this.pullView(pr));
    }
    if (req.method === 'POST' && p === '/repos/me/shop/labels')
      return send(201, { name: body.name });
    if (req.method === 'POST' && (m = /^\/repos\/me\/shop\/issues\/(\d+)\/labels$/.exec(p))) {
      this.pulls.find((x) => x.number === Number(m![1]))?.labels.push(...(body.labels as string[]));
      return send(200, []);
    }
    if (req.method === 'GET' && /^\/repos\/me\/shop\/commits\/[^/]+\/check-runs$/.test(p)) {
      return send(200, { total_count: this.checkRuns.length, check_runs: this.checkRuns });
    }
    if (req.method === 'GET' && p === '/repos/me/shop/issues') {
      const label = url.searchParams.get('labels');
      return send(
        200,
        this.issues
          .filter((i) => !label || i.labels.includes(label))
          .map((i) => ({ ...i, labels: i.labels.map((name) => ({ name })) })),
      );
    }
    if (req.method === 'POST' && (m = /^\/repos\/me\/shop\/issues\/(\d+)\/comments$/.exec(p))) {
      this.comments.push({ issue: Number(m[1]), body: String(body.body) });
      return send(201, { id: 1 });
    }
    send(404, { message: `fake GitHub has no ${req.method} ${p}` });
  }

  private pullView(x: FakeGithub['pulls'][number]) {
    return {
      number: x.number,
      html_url: `${this.url}/me/shop/pull/${x.number}`,
      state: x.state,
      merged: x.merged,
      merged_at: x.merged ? new Date().toISOString() : null,
      draft: x.draft,
      title: x.title,
      body: x.body,
      head: { sha: 'abc123', ref: x.head },
      base: { ref: x.base },
    };
  }
}

const git = (cwd: string, ...a: string[]) =>
  exec(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
    { cwd },
  );

let tmp: string;
let gh: FakeGithub;
let host: Host;
let base: string;
let token = '';
let remote: string;

async function api(method: string, p: string, body?: unknown) {
  const res = await fetch(base + p, {
    method,
    redirect: 'manual',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { html: text };
  }
  return { status: res.status, json, location: res.headers.get('location') };
}

async function until<T>(fn: () => T, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-gh-'));
  gh = new FakeGithub();
  await gh.start();

  // The "GitHub" remote: a bare repo at <remotes>/me/shop.git with one commit on main.
  const remotes = path.join(tmp, 'remotes');
  remote = path.join(remotes, 'me', 'shop.git');
  fs.mkdirSync(remote, { recursive: true });
  await git(remote, 'init', '--bare', '--quiet');
  const seed = path.join(tmp, 'seed');
  await exec('git', ['clone', '--quiet', remote, seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), '# shop\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '--quiet', '-m', 'init');
  await git(seed, 'push', '--quiet', 'origin', 'HEAD:main');
  await git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');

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
        turns: [[{ wait: 400 }, { text: '## Summary\nAdded a cart page.\n## Lessons\n- none' }]],
        afterScript: 'echo',
      })),
    ],
    runtimes: new SystemRuntimes(),
    services: {
      available: async () => false,
      up: async () => undefined,
      down: async () => undefined,
    },
    github: { api: gh.url, web: gh.url, git: remotes },
    githubPollMs: 0,
  });
  base = await host.start({ hostname: '127.0.0.1', port });
  const owner = host.ctx.store.users.create('Sam');
  token = host.ctx.auth.pair(host.ctx.auth.createPairingCode(owner.id).code, 'mbp').token;
}, 60_000);

afterAll(async () => {
  await host?.stop();
  gh?.server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('GitHub integration', () => {
  it('connects through the manifest flow and installation', async () => {
    const start = await api('POST', '/v1/github/manifest', {});
    const action = String(start.json.action);
    expect(action).toMatch(new RegExp(`^${gh.url}/settings/apps/new\\?state=`));
    const manifest = JSON.parse(String(start.json.manifest)) as {
      redirect_url: string;
      setup_url: string;
      hook_attributes: { active: boolean };
      default_permissions: Record<string, string>;
    };
    expect(manifest.redirect_url).toBe(`${base}/github/manifest-callback`);
    expect(manifest.setup_url).toBe(`${base}/github/installed`);
    expect(manifest.hook_attributes.active).toBe(false);
    expect(manifest.default_permissions).toEqual({
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      checks: 'read',
      metadata: 'read',
    });
    const state = new URL(action).searchParams.get('state')!;

    // A wrong state is refused (without signing in: GitHub's redirect carries no cookie).
    const bad = await fetch(`${base}/github/manifest-callback?code=good-code&state=forged`);
    expect(await bad.text()).toContain('expired or was already used');

    const cb = await fetch(`${base}/github/manifest-callback?code=good-code&state=${state}`, {
      redirect: 'manual',
    });
    expect(cb.status).toBe(302);
    const install = new URL(cb.headers.get('location')!);
    expect(install.pathname).toBe('/apps/everlit-test/installations/new');
    // The state is single-use.
    expect(
      await (await fetch(`${base}/github/manifest-callback?code=good-code&state=${state}`)).text(),
    ).toContain('expired');

    const done = await fetch(
      `${base}/github/installed?installation_id=42&setup_action=install&state=${install.searchParams.get('state')}`,
    );
    const html = await done.text();
    expect(html).toContain('GitHub connected for me');
    expect(html).toContain('location.replace("/repos?github=1")');
    expect(gh.jwtsVerified).toBeGreaterThan(0);

    const status = await api('GET', '/v1/github');
    expect(status.json).toMatchObject({
      connected: true,
      kind: 'github_app',
      installations: [{ account: 'me' }],
    });
    // The private key is stored encrypted.
    const app = host.ctx.store.github.app()!;
    expect(app.private_key_enc).not.toContain('PRIVATE KEY');
  });

  it('lists repos and imports one with an installation token for git', async () => {
    const repos = await api('GET', '/v1/github/repos');
    expect(repos.json.repos).toMatchObject([{ full_name: 'me/shop', imported_repo_id: null }]);
    const imp = await api('POST', '/v1/repos', { source: 'me/shop' });
    expect(imp.status).toBe(201);
    expect(imp.json.repo).toMatchObject({
      full_name: 'me/shop',
      default_branch: 'main',
      github: true,
    });
    expect(gh.tokensIssued).toBeGreaterThan(0);
    // The token never lands in the clone's git config.
    const repo = host.ctx.store.repos.byFullName('me/shop')!;
    expect(fs.readFileSync(path.join(repo.clone_path, 'config'), 'utf8')).not.toContain('ghs_');
  });

  it('ends a session with a pushed branch and a labelled draft PR', async () => {
    const repo = host.ctx.store.repos.byFullName('me/shop')!;
    const created = await api('POST', '/v1/sessions', {
      repo_id: repo.id,
      prompt: 'Add a cart page',
      mode: 'build',
    });
    const id = String((created.json.session as { id: string }).id);
    const wt = await until(() => host.ctx.store.sessions.get(id)?.worktree_path);
    fs.writeFileSync(path.join(wt, 'cart.ts'), 'export const cart = [];\n');
    const s = await until(() => {
      const x = host.ctx.store.sessions.require(id);
      return x.state === 'ready_for_review' && x.pr_number ? x : undefined;
    });

    // The branch is on the remote, with the agent's commit.
    const branch = await git(remote, 'log', '--format=%s', '-1', s.branch);
    expect(branch.stdout.trim()).toBe('Added a cart page.');
    const pr = gh.pulls.find((p) => p.number === s.pr_number)!;
    expect(pr).toMatchObject({
      head: s.branch,
      base: 'main',
      draft: true,
      title: 'Added a cart page.',
      labels: ['everlit'],
    });
    expect(pr.body).toContain('Added a cart page.');
    expect(pr.body).toContain(`/sessions/${id}`);
    expect(pr.body).toMatch(/cost \$\d+\.\d\d/);
    expect(s.pr_url).toContain('/me/shop/pull/');

    // A follow-up message updates the same PR instead of opening another.
    await api('POST', `/v1/sessions/${id}/messages`, { text: 'rename it to basket' });
    await until(() =>
      host.ctx.store.events
        .since(id)
        .some(
          (e) =>
            e.type === 'notice' && String((e.payload as { text: string }).text).includes('updated'),
        ),
    );
    expect(gh.pulls).toHaveLength(1);
  });

  it('reports failing checks, and ends the session when the PR is merged', async () => {
    const s = host.ctx.store.sessions.list().find((x) => x.pr_number)!;
    gh.checkRuns = [{ name: 'test', status: 'completed', conclusion: 'failure' }];
    await host.poller.pollPulls();
    expect(
      host.ctx.store.events
        .since(s.id)
        .some((e) => String((e.payload as { text?: string }).text).includes('Checks failed on PR')),
    ).toBe(true);

    gh.pulls[0]!.state = 'closed';
    gh.pulls[0]!.merged = true;
    await host.poller.pollPulls();
    const after = host.ctx.store.sessions.require(s.id);
    expect(after.state).toBe('merged');
    expect(fs.existsSync(path.join(tmp, 'data', 'sessions', s.id, 'work'))).toBe(false);
  });

  it('turns an issue labelled everlit into a session once, and its PR closes the issue', async () => {
    await host.poller.pollIssues();
    await host.poller.pollIssues();
    const fromIssue = host.ctx.store.sessions.list().filter((x) => x.issue_number === 7);
    expect(fromIssue).toHaveLength(1);
    expect(fromIssue[0]).toMatchObject({ origin: 'issue', mode: 'build' });
    expect(fromIssue[0]!.prompt).toContain('Add a wishlist');
    expect(gh.comments).toEqual([{ issue: 7, body: expect.stringContaining(fromIssue[0]!.name) }]);
    expect(host.ctx.github.prBody(fromIssue[0]!)).toContain('Closes #7');
  });

  it('refuses to push anything but its own branch', async () => {
    const repo = host.ctx.store.repos.byFullName('me/shop')!;
    await expect(host.ctx.worktrees.push(repo, tmp, 'main')).rejects.toThrow(/only pushes its own/);
  });

  it('connects with a fine-grained token instead', async () => {
    expect(
      (await api('POST', '/v1/github/token', { token: 'github_pat_' + 'x'.repeat(30) })).status,
    ).toBe(200);
    expect((await api('GET', '/v1/github')).json).toMatchObject({
      connected: true,
      kind: 'pat',
      installations: [{ account: 'me' }],
    });
    expect((await api('POST', '/v1/github/token', { token: 'nope'.repeat(10) })).status).toBe(400);
  });
});
