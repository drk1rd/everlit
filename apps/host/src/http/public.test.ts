import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { hostConfigSchema } from '@everlit/core';
import { FakeAdapter } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import { totpAt } from '../auth/totp.js';
import { buildHost, type Host } from '../host.js';
import { silentLogger } from '../logger.js';

/*
 * v0.2: the dashboard on the public internet (through Tailscale Funnel). The public listener is
 * a restricted copy of the app: a signed-in browser can use the dashboard; nothing for laptops,
 * devices, setup, GitHub's redirects or previews; no device tokens.
 */
const KEY = 'test-secret-key-0123456789-abcdefghijklmnop';
let tmp: string;
let host: Host;
let tailnet: string;
let pub: string;
let pubOrigin: string;

async function call(
  baseUrl: string,
  method: string,
  p: string,
  opts: { body?: unknown; cookie?: string; bearer?: string; origin?: string } = {},
) {
  const r = await fetch(baseUrl + p, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let json: { error?: { code?: string } } & Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON (the dashboard's HTML).
  }
  return { status: r.status, json, text, setCookie: r.headers.get('set-cookie') ?? '' };
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-public-'));
  const web = path.join(tmp, 'web');
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>Everlit</title>');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const publicPort = port + 1;
  const config = hostConfigSchema.parse({
    data_dir: path.join(tmp, 'data'),
    listen: 'localhost',
    port,
    public_url: `http://127.0.0.1:${port}`,
    public: { enabled: true, port: publicPort, url: `http://127.0.0.1:${publicPort}` },
  });
  host = await buildHost({
    config,
    secrets: { EVERLIT_SECRET_KEY: KEY },
    logger: silentLogger(),
    configDir: tmp,
    builtins: [new FakeAdapter()],
    runtimes: new SystemRuntimes(),
    services: {
      available: async () => false,
      up: async () => undefined,
      down: async () => undefined,
    },
    containers: false,
    webDir: web,
  });
  tailnet = await host.start({ hostname: '127.0.0.1', port });
  pub = `http://127.0.0.1:${publicPort}`;
  pubOrigin = pub;
}, 60_000);

afterAll(async () => {
  await host?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('the public dashboard (v0.2)', () => {
  let secret = '';
  let cookie = '';
  let token = '';

  it('serves the dashboard, but refuses first-run owner setup', async () => {
    expect((await call(pub, 'GET', '/v1/health')).status).toBe(200);
    expect((await call(pub, 'GET', '/')).text).toContain('<title>Everlit</title>');
    // Nobody on the internet can claim an unclaimed host.
    const setup = await call(pub, 'POST', '/v1/auth/setup/password/begin', {
      body: { name: 'Mallory', password: 'correct horse battery' },
    });
    expect(setup.status).toBe(403);
    expect(setup.json.error?.code).toBe('tailnet_only');
  });

  it('lets the owner, set up on the tailnet, sign in from the internet', async () => {
    const begin = await call(tailnet, 'POST', '/v1/auth/setup/password/begin', {
      body: { name: 'Sam', password: 'correct horse battery' },
    });
    secret = begin.json.totp_secret as string;
    await call(tailnet, 'POST', '/v1/auth/setup/password/finish', {
      body: { state: begin.json.state, code: totpAt(secret) },
    });
    const wrong = await call(pub, 'POST', '/v1/auth/login', {
      body: { password: 'not the password!', code: totpAt(secret) },
    });
    expect(wrong.status).toBe(401);
    const login = await call(pub, 'POST', '/v1/auth/login', {
      body: { password: 'correct horse battery', code: totpAt(secret) },
      origin: pubOrigin,
    });
    expect(login.status).toBe(200);
    cookie = login.setCookie.split(';')[0]!;
    expect((await call(pub, 'GET', '/v1/sessions', { cookie })).status).toBe(200);
  });

  it('accepts writes from its own origin and refuses others', async () => {
    const settings = (await call(pub, 'GET', '/v1/settings', { cookie })).json.settings as {
      runner: Record<string, unknown>;
    };
    const ok = await call(pub, 'PATCH', '/v1/settings', {
      cookie,
      origin: pubOrigin,
      body: { runner: { ...settings.runner, max_parallel_sessions: 3 } },
    });
    expect(ok.status).toBe(200);
    const cross = await call(pub, 'PATCH', '/v1/settings', {
      cookie,
      origin: 'https://evil.example',
      body: { runner: settings.runner },
    });
    expect(cross.status).toBe(403);
  });

  it('refuses device tokens, pairing and laptop routes', async () => {
    const code = (
      await call(tailnet, 'POST', '/v1/devices/pairing-codes', {
        cookie,
        origin: tailnet,
        body: { kind: 'laptop' },
      })
    ).json.code as string;
    // Pairing works on the tailnet…
    const paired = await call(tailnet, 'POST', '/v1/devices/pair', { body: { code, name: 'mbp' } });
    token = paired.json.token as string;
    expect((await call(tailnet, 'GET', '/v1/sessions', { bearer: token })).status).toBe(200);
    // …but on the internet a device token is worth nothing, and device routes are closed.
    expect((await call(pub, 'GET', '/v1/sessions', { bearer: token })).status).toBe(401);
    expect(
      (
        await call(pub, 'POST', '/v1/devices/pairing-codes', {
          cookie,
          origin: pubOrigin,
          body: { kind: 'laptop' },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(pub, 'POST', '/v1/devices/pair', { body: { code: 'x', name: 'y' } })).status,
    ).toBe(403);
    expect((await call(pub, 'GET', '/v1/github/manifest-callback?code=x&state=y')).status).toBe(
      403,
    );
  });

  it('carries live updates to a signed-in browser, and nothing for laptops', async () => {
    const wsBase = pub.replace('http', 'ws');
    const open = (p: string, headers: Record<string, string>) =>
      new Promise<number | 'open'>((resolve) => {
        const ws = new WebSocket(wsBase + p, { headers });
        ws.on('open', () => {
          ws.close();
          resolve('open');
        });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => undefined);
      });
    expect(await open('/v1/clients', { cookie, origin: pubOrigin })).toBe('open');
    expect(await open('/v1/clients', { authorization: `Bearer ${token}` })).toBe(401);
    expect(await open('/v1/hands', { authorization: `Bearer ${token}` })).toBe(403);
    expect(await open('/v1/clients', { cookie, origin: 'https://evil.example' })).toBe(403);
  });
});
