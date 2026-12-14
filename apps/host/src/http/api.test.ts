import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { exec, hostConfigSchema } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import type { HostToClient } from '@everlit/protocol';
import { totpAt } from '../auth/totp.js';
import { buildHost, type Host } from '../host.js';
import { silentLogger } from '../logger.js';

const KEY = 'test-secret-key-0123456789-abcdefghijklmnop';

let tmp: string;
let host: Host;
let base: string;
let origin: string;
let cookie = '';
let token = '';
let deviceId = '';
let totpSecret = '';

const fake = new FakeAdapter((input) =>
  input.firstMessage.includes('approval please')
    ? {
        turns: [
          [
            { tool: 'Bash', input: { command: 'pnpm build' } },
            { text: '## Summary\nBuilt it.\n## Lessons\n- none' },
          ],
        ],
      }
    : { turns: [[{ text: 'ok' }]], afterScript: 'echo' },
);

async function api(
  method: string,
  p: string,
  opts: {
    body?: unknown;
    auth?: 'cookie' | 'token' | 'none';
    origin?: string;
    tokenOverride?: string;
  } = {},
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const a = opts.auth ?? 'token';
  if (a === 'cookie') {
    headers.cookie = cookie;
    headers.origin = opts.origin ?? base;
  }
  if (a === 'token') headers.authorization = `Bearer ${opts.tokenOverride ?? token}`;
  const res = await fetch(base + p, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON access keeps API assertions readable
    json: text ? (JSON.parse(text) as Record<string, any>) : {},
    headers: res.headers,
  };
}

/** A client WebSocket that collects messages and can wait for one. */
function connect(headers: Record<string, string>) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/v1/clients', { headers });
  const msgs: HostToClient[] = [];
  let closeCode: number | undefined;
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as HostToClient));
  ws.on('close', (code) => (closeCode = code));
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
  const waitFor = async <T extends HostToClient>(
    pred: (m: HostToClient) => m is T,
    ms = 10_000,
  ): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const m = msgs.find(pred);
      if (m) return m;
      if (Date.now() > end) throw new Error(`timed out; got ${msgs.map((x) => x.type).join(',')}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return { ws, msgs, opened, waitFor, closed: () => closeCode };
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-api-'));
  origin = path.join(tmp, 'shop');
  fs.mkdirSync(origin);
  fs.writeFileSync(path.join(origin, 'README.md'), '# shop\n');
  const g = (...a: string[]) =>
    exec(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
      { cwd: origin },
    );
  await g('init', '--quiet');
  await g('add', '.');
  await g('commit', '--quiet', '-m', 'init');

  // public_url must match the address we listen on, so start on a fixed free port.
  const port = 20000 + Math.floor(Math.random() * 20000);
  const config = hostConfigSchema.parse({
    data_dir: path.join(tmp, 'data'),
    listen: 'localhost',
    port,
    public_url: `http://127.0.0.1:${port}`,
  });
  host = await buildHost({
    config,
    secrets: { EVERLIT_SECRET_KEY: KEY },
    logger: silentLogger(),
    configDir: tmp,
    builtins: [fake],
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

describe('host API', () => {
  it('refuses unauthenticated requests and sockets', async () => {
    expect((await api('GET', '/v1/health', { auth: 'none' })).status).toBe(200);
    expect((await api('GET', '/v1/sessions', { auth: 'none' })).status).toBe(401);
    expect((await api('GET', '/v1/sessions', { tokenOverride: 'not-a-token' })).status).toBe(401);
    await expect(connect({}).opened).rejects.toThrow(/401/);
    expect((await api('GET', '/v1/auth/status', { auth: 'none' })).json).toMatchObject({
      setup_required: true,
      signed_in: false,
    });
  });

  it('sets up the owner with a password and TOTP, and signs in again', async () => {
    const begin = await api('POST', '/v1/auth/setup/password/begin', {
      auth: 'none',
      body: { name: 'Sam', password: 'correct horse battery' },
    });
    expect(begin.status).toBe(200);
    totpSecret = begin.json.totp_secret;
    expect(begin.json.otpauth_uri).toMatch(/^otpauth:\/\/totp\/Everlit/);
    const bad = await api('POST', '/v1/auth/setup/password/finish', {
      auth: 'none',
      body: { state: begin.json.state, code: '000000' },
    });
    expect(bad.status).toBe(401);
    const fin = await api('POST', '/v1/auth/setup/password/finish', {
      auth: 'none',
      body: { state: begin.json.state, code: totpAt(totpSecret) },
    });
    expect(fin.status).toBe(200);
    const setCookie = fin.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    cookie = setCookie.split(';')[0]!;

    // A second owner cannot be created.
    expect(
      (
        await api('POST', '/v1/auth/setup/password/begin', {
          auth: 'none',
          body: { name: 'X', password: 'another long password' },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api('POST', '/v1/auth/login', {
          auth: 'none',
          body: { password: 'wrong password!', code: totpAt(totpSecret) },
        })
      ).status,
    ).toBe(401);
    const login = await api('POST', '/v1/auth/login', {
      auth: 'none',
      body: { password: 'correct horse battery', code: totpAt(totpSecret) },
    });
    expect(login.status).toBe(200);
    expect((await api('GET', '/v1/me', { auth: 'cookie' })).json.user).toMatchObject({
      name: 'Sam',
    });
  });

  it('refuses cookie writes from another origin', async () => {
    const r = await api('POST', '/v1/devices/pairing-codes', {
      auth: 'cookie',
      origin: 'https://evil.example',
      body: {},
    });
    expect(r.status).toBe(403);
  });

  it('pairs a laptop with a one-time code', async () => {
    const code = await api('POST', '/v1/devices/pairing-codes', {
      auth: 'cookie',
      body: { kind: 'laptop' },
    });
    expect(code.json.code).toMatch(/^[A-Z2-9]{8}$/);
    const pair = await api('POST', '/v1/devices/pair', {
      auth: 'none',
      body: { code: code.json.code, name: 'mbp' },
    });
    expect(pair.status).toBe(200);
    token = pair.json.token;
    deviceId = pair.json.device.id;
    expect(pair.json.host_url).toBe(base);
    // One-time: the same code fails the second time.
    expect(
      (
        await api('POST', '/v1/devices/pair', {
          auth: 'none',
          body: { code: code.json.code, name: 'again' },
        })
      ).status,
    ).toBe(401);
    expect(
      (await api('GET', '/v1/devices')).json.devices.map((d: { name: string }) => d.name),
    ).toContain('mbp');
  });

  it('drives a session from creation to done over HTTP and the WebSocket', async () => {
    const imported = await api('POST', '/v1/repos', { body: { source: origin } });
    expect(imported.status).toBe(201);
    const repoId = imported.json.repo.id;
    expect(imported.json.repo).toMatchObject({ full_name: 'shop', default_branch: 'main' });

    const client = connect({ authorization: `Bearer ${token}` });
    await client.opened;
    const created = await api('POST', '/v1/sessions', {
      body: { repo_id: repoId, prompt: 'approval please', origin: 'cli', mode: 'build' },
    });
    expect(created.status).toBe(201);
    const id = created.json.session.id;
    client.ws.send(JSON.stringify({ type: 'subscribe', session_id: id, from_seq: 0 }));
    await client.waitFor(
      (m): m is Extract<HostToClient, { type: 'subscribed' }> => m.type === 'subscribed',
    );

    // The agent asks to run a command; we approve over the socket.
    const req = await client.waitFor(
      (m): m is Extract<HostToClient, { type: 'approval_request' }> =>
        m.type === 'approval_request',
    );
    expect(req.approval).toMatchObject({ tool_name: 'Bash', input: { command: 'pnpm build' } });
    expect((await api('GET', '/v1/approvals')).json.approvals).toHaveLength(1);
    client.ws.send(
      JSON.stringify({ type: 'approve', approval_id: req.approval.id, decision: 'approved' }),
    );

    await client.waitFor(
      (m): m is Extract<HostToClient, { type: 'session_update' }> =>
        m.type === 'session_update' &&
        m.session.id === id &&
        m.session.state === 'ready_for_review',
    );
    const detail = await api('GET', `/v1/sessions/${id}`);
    expect(detail.json.session).toMatchObject({
      state: 'ready_for_review',
      summary: 'Built it.',
      watchers: 1,
    });
    expect(detail.json.session.worktree_path).toBeUndefined();

    // Every stored event reached the client once, in order, with no gaps.
    const seqs = client.msgs
      .filter((m) => m.type === 'event' && !m.live)
      .map((m) => (m as { seq: number }).seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(seqs.length).toBe(detail.json.last_seq);

    // A second client replays the full history from any seq.
    const late = connect({ authorization: `Bearer ${token}` });
    await late.opened;
    late.ws.send(JSON.stringify({ type: 'subscribe', session_id: id, from_seq: 3 }));
    const sub = await late.waitFor(
      (m): m is Extract<HostToClient, { type: 'subscribed' }> => m.type === 'subscribed',
    );
    expect(sub.last_seq).toBe(detail.json.last_seq);
    const replayed = late.msgs
      .filter((m) => m.type === 'event')
      .map((m) => (m as { seq: number }).seq);
    expect(replayed[0]).toBe(4);
    late.ws.close();

    // Messages over REST work too, and the diff endpoint answers.
    expect(
      (await api('POST', `/v1/sessions/${id}/messages`, { body: { text: 'one more thing' } }))
        .status,
    ).toBe(200);
    expect((await api('GET', `/v1/sessions/${id}/diff`)).status).toBe(200);
    expect(
      (await api('GET', `/v1/sessions/${id}/events?from_seq=0`)).json.events.length,
    ).toBeGreaterThan(3);
    expect(
      (await api('POST', '/v1/sessions', { body: { repo_id: repoId, prompt: 'x', agent: 'nope' } }))
        .status,
    ).toBe(400);
    client.ws.close();
  });

  it('edits a queued session, and refuses once it has started', async () => {
    const repos = (await api('GET', '/v1/repos')).json.repos as { id: string }[];
    const created = await api('POST', '/v1/sessions', {
      body: { repo_id: repos[0]!.id, prompt: 'later', tonight: true },
    });
    const id = created.json.session.id as string;
    expect(created.json.session).toMatchObject({ state: 'queued' });
    const edited = await api('PATCH', `/v1/sessions/${id}`, {
      body: { prompt: 'later, but better', budget_usd: 1.5, max_turns: 30, mode: 'build' },
    });
    expect(edited.status).toBe(200);
    expect(edited.json.session).toMatchObject({
      prompt: 'later, but better',
      budget_usd: 1.5,
      max_turns: 30,
      mode: 'build',
      state: 'queued',
    });
    expect(edited.json.session.start_after).toBeTruthy();
    expect((await api('PATCH', `/v1/sessions/${id}`, { body: { budget_usd: -1 } })).status).toBe(
      400,
    );
    // Start it now: it leaves the queue and can no longer be edited.
    expect((await api('PATCH', `/v1/sessions/${id}`, { body: { start: 'now' } })).status).toBe(200);
    for (let i = 0; i < 100; i++) {
      const st = (await api('GET', `/v1/sessions/${id}`)).json.session.state as string;
      if (st !== 'queued') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(
      (await api('PATCH', `/v1/sessions/${id}`, { body: { prompt: 'too late' } })).status,
    ).toBe(409);
    await api('POST', `/v1/sessions/${id}/cancel`);
  });

  it('stops a revoked device token at once, including its open socket', async () => {
    const client = connect({ authorization: `Bearer ${token}` });
    await client.opened;
    expect((await api('GET', '/v1/sessions')).status).toBe(200);
    expect((await api('DELETE', `/v1/devices/${deviceId}`, { auth: 'cookie' })).status).toBe(200);
    expect((await api('GET', '/v1/sessions')).status).toBe(401);
    const end = Date.now() + 3000;
    while (client.closed() === undefined && Date.now() < end)
      await new Promise((r) => setTimeout(r, 10));
    expect(client.closed()).toBe(4401);
  });

  it('signs out a browser and ends its cookie', async () => {
    expect((await api('POST', '/v1/auth/logout', { auth: 'cookie' })).status).toBe(200);
    expect((await api('GET', '/v1/me', { auth: 'cookie' })).status).toBe(401);
  });
});
