import http from 'node:http';
import net from 'node:net';
import { hashToken, randomToken } from '@everlit/core';
import type { Store } from '@everlit/store';
import type { Logger } from '../logger.js';

interface Grant {
  sessionId: string;
  port: number;
  expiresAt: number;
}

const GRANT_HOURS = 12;

/**
 * Preview links for dev servers a session runs. The host listens on the same port number on
 * its own (Tailscale) address and forwards to the dev server on 127.0.0.1, so apps that load
 * assets from absolute paths work unchanged. Access needs a token from the dashboard, which
 * becomes a cookie for that origin on first visit. HTTP and WebSocket (hot reload) both pass.
 */
export class PreviewProxy {
  private servers = new Map<number, http.Server>();
  private grants = new Map<string, Grant>();

  constructor(
    private store: Store,
    private logger: Logger,
    /** Address the preview listeners bind (the host's Tailscale IP). */
    private bindAddress: string,
    /** Host name browsers use to reach it (the public_url hostname). */
    private publicHost: string,
    /** Where dev servers listen. */
    private targetHost = '127.0.0.1',
  ) {}

  /** A link to a session's port, starting its listener if needed. Throws if the port is not the session's. */
  async link(sessionId: string, port: number): Promise<string> {
    const lease = this.store.ports.get('session', sessionId);
    if (!lease || port < lease.port_base || port >= lease.port_base + lease.size) {
      throw new Error(`port ${port} does not belong to this session`);
    }
    await this.listen(port);
    const token = randomToken(24);
    this.grants.set(hashToken(token), {
      sessionId,
      port,
      expiresAt: Date.now() + GRANT_HOURS * 3_600_000,
    });
    return `http://${this.publicHost}:${port}/?everlit_preview=${token}`;
  }

  /** Does the grant's session still hold this port? */
  private owns(g: Grant): boolean {
    const lease = this.store.ports.get('session', g.sessionId);
    return !!lease && g.port >= lease.port_base && g.port < lease.port_base + lease.size;
  }

  private valid(token: string | undefined, port: number): boolean {
    if (!token) return false;
    const g = this.grants.get(hashToken(token));
    return !!g && g.port === port && g.expiresAt >= Date.now() && this.owns(g);
  }

  private cookieName(port: number): string {
    return `everlit_preview_${port}`;
  }

  private tokenFrom(req: http.IncomingMessage, port: number): string | undefined {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === this.cookieName(port)) return decodeURIComponent(v.join('='));
    }
    return undefined;
  }

  private listen(port: number): Promise<void> {
    if (this.servers.has(port)) return Promise.resolve();
    const server = http.createServer((req, res) => this.onRequest(port, req, res));
    server.on('upgrade', (req, socket, head) =>
      this.onUpgrade(port, req, socket as net.Socket, head),
    );
    this.servers.set(port, server);
    return new Promise((resolve, reject) => {
      server.once('error', (err) => {
        this.servers.delete(port);
        reject(err);
      });
      server.listen(port, this.bindAddress, () => resolve());
    });
  }

  private onRequest(port: number, req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://x');
    const fromQuery = url.searchParams.get('everlit_preview') ?? undefined;
    if (fromQuery && this.valid(fromQuery, port)) {
      url.searchParams.delete('everlit_preview');
      res.writeHead(302, {
        location: url.pathname + url.search,
        'set-cookie': `${this.cookieName(port)}=${fromQuery}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${GRANT_HOURS * 3600}`,
      });
      res.end();
      return;
    }
    if (!this.valid(this.tokenFrom(req, port), port)) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('Open this preview from the Everlit dashboard.');
      return;
    }
    const headers = { ...req.headers, host: `${this.targetHost}:${port}` };
    const upstream = http.request(
      { host: this.targetHost, port, method: req.method, path: req.url, headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`Nothing is listening on port ${port} in this session yet.`);
    });
    req.pipe(upstream);
  }

  private onUpgrade(
    port: number,
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
  ): void {
    if (!this.valid(this.tokenFrom(req, port), port)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    const up = net.connect(port, this.targetHost, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  }

  /** Stop listeners for ports no session holds any more, and forget expired grants. */
  sweep(): void {
    for (const [k, g] of this.grants)
      if (g.expiresAt < Date.now() || !this.owns(g)) this.grants.delete(k);
    for (const [port, server] of this.servers) {
      if (![...this.grants.values()].some((g) => g.port === port)) {
        server.close();
        this.servers.delete(port);
        this.logger.debug({ port }, 'closed preview listener');
      }
    }
  }

  get listening(): number[] {
    return [...this.servers.keys()];
  }

  close(): void {
    for (const s of this.servers.values()) s.close();
    this.servers.clear();
  }
}
