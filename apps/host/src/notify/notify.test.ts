import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { WebPushError } from 'web-push';
import { Store } from '@everlit/store';
import { Bus } from '../bus.js';
import { silentLogger } from '../logger.js';
import { PreviewProxy } from './preview.js';
import { PushNotifier } from './push.js';

let store: Store;
beforeEach(() => {
  store = Store.open(':memory:');
});
afterEach(() => store.close());

describe('PushNotifier', () => {
  it('pushes to every subscription and drops ones the push service has expired', async () => {
    const user = store.users.create('o');
    const d = store.devices.create({
      user_id: user.id,
      name: 'phone',
      kind: 'browser',
      token_hash: null,
    });
    const sent: { endpoint: string; payload: string }[] = [];
    const send = (async (sub: { endpoint: string }, payload: string) => {
      if (sub.endpoint.includes('gone')) throw new WebPushError('gone', 410, {}, '', sub.endpoint);
      sent.push({ endpoint: sub.endpoint, payload });
      return { statusCode: 201, body: '', headers: {} };
    }) as unknown as ConstructorParameters<typeof PushNotifier>[3];
    const push = new PushNotifier(store, silentLogger(), 'https://everlit.example.ts.net', send);
    expect(push.publicKey.length).toBeGreaterThan(40);
    // Keys persist across restarts.
    expect(new PushNotifier(store, silentLogger(), 'https://x', send).publicKey).toBe(
      push.publicKey,
    );

    push.subscribe(d.id, { endpoint: 'https://push.example/ok', keys: { p256dh: 'p', auth: 'a' } });
    push.subscribe(d.id, {
      endpoint: 'https://push.example/gone',
      keys: { p256dh: 'p', auth: 'a' },
    });
    const bus = new Bus();
    push.attach(bus);
    bus.emit('notify', {
      kind: 'approval',
      session_id: 's1',
      title: 'brave-otter wants to run Bash',
      body: 'pnpm build',
      url: '/sessions/s1',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.payload)).toMatchObject({
      title: 'brave-otter wants to run Bash',
      url: '/sessions/s1',
      kind: 'approval',
    });
    expect(store.push.active().map((s) => s.endpoint)).toEqual(['https://push.example/ok']);
  });
});

describe('PreviewProxy', () => {
  let dev: http.Server;
  let devWs: WebSocketServer;
  let proxy: PreviewProxy;
  let port: number;
  let sessionId: string;

  beforeEach(async () => {
    const repo = store.repos.create({
      full_name: 'me/x',
      source_url: '/x',
      default_branch: 'main',
      clone_path: '/x.git',
    });
    sessionId = store.sessions.create({
      repo_id: repo.id,
      name: 'dev',
      origin: 'dashboard',
      mode: 'build',
      prompt: 'p',
      branch: 'everlit/dev',
      budget_usd: 1,
      max_turns: 1,
    }).id;
    port = store.ports.lease(
      'session',
      sessionId,
      2,
      40000 + Math.floor(Math.random() * 5000),
      50000,
    );
    // The session's dev server, on loopback, serving an absolute-path asset.
    dev = http.createServer((req, res) =>
      res.end(
        req.url === '/assets/app.js' ? 'console.log(1)' : '<script src="/assets/app.js"></script>',
      ),
    );
    devWs = new WebSocketServer({ server: dev });
    devWs.on('connection', (ws) => ws.on('message', (m) => ws.send(`echo:${m.toString()}`)));
    await new Promise<void>((r) => dev.listen(port, '127.0.0.1', () => r()));
    // The proxy binds another address on the same port (the Tailscale IP in production).
    proxy = new PreviewProxy(store, silentLogger(), '::1', '[::1]');
  });
  afterEach(() => {
    proxy.close();
    devWs.close();
    dev.close();
  });

  it('opens with a dashboard token, then serves the app (absolute paths too) by cookie', async () => {
    const url = await proxy.link(sessionId, port);
    expect(url).toMatch(new RegExp(`^http://\\[::1\\]:${port}/\\?everlit_preview=`));
    const first = await fetch(url, { redirect: 'manual' });
    expect(first.status).toBe(302);
    const cookie = first.headers.get('set-cookie')!.split(';')[0]!;
    const page = await fetch(`http://[::1]:${port}/`, { headers: { cookie } });
    expect(await page.text()).toContain('/assets/app.js');
    const asset = await fetch(`http://[::1]:${port}/assets/app.js`, { headers: { cookie } });
    expect(await asset.text()).toBe('console.log(1)');
    expect((await fetch(`http://[::1]:${port}/`)).status).toBe(401);
    expect(
      (await fetch(`http://[::1]:${port}/?everlit_preview=forged`, { redirect: 'manual' })).status,
    ).toBe(401);

    // Hot-reload sockets pass through.
    const ws = new WebSocket(`ws://[::1]:${port}/`, { headers: { cookie } });
    const reply = await new Promise<string>((resolve, reject) => {
      ws.on('open', () => ws.send('hi'));
      ws.on('message', (m) => resolve(m.toString()));
      ws.on('error', reject);
    });
    expect(reply).toBe('echo:hi');
    ws.close();
  });

  it("refuses ports that are not the session's, and stops when the session lets go", async () => {
    await expect(proxy.link(sessionId, port + 5)).rejects.toThrow(/does not belong/);
    const url = await proxy.link(sessionId, port);
    const cookie = (await fetch(url, { redirect: 'manual' })).headers
      .get('set-cookie')!
      .split(';')[0]!;
    store.ports.release('session', sessionId);
    expect((await fetch(`http://[::1]:${port}/`, { headers: { cookie } })).status).toBe(401);
    proxy.sweep();
    expect(proxy.listening).toEqual([]);
  });
});
