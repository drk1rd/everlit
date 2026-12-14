import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isHandsTool } from './hands-tools.js';
import type { HandsResult, HandsToolset } from './types.js';

export interface HandsSocket {
  socketPath: string;
  token: string;
  close(): Promise<void>;
}

/**
 * Serve a session's hands toolset on a local socket (a Unix socket, or a named pipe on
 * Windows) so the stdio MCP shim, running inside an external agent, can call it. Each request
 * must carry the per-session token.
 *
 * Wire format, one JSON object per line:
 *   → {"token","id","tool","args"}   ← {"id","result": HandsResult}
 */
export async function serveHandsSocket(toolset: HandsToolset, dir?: string): Promise<HandsSocket> {
  const token = crypto.randomBytes(24).toString('base64url');
  const name = `everlit-hands-${crypto.randomBytes(6).toString('hex')}`;
  // `dir` puts the socket where a session's container can see it (a mounted directory).
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\${name}`
      : path.join(dir ?? os.tmpdir(), `${name}.sock`);

  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        void handle(line).then((reply) => {
          if (reply && !conn.destroyed) conn.write(`${JSON.stringify(reply)}\n`);
        });
      }
    });
    conn.on('error', () => conn.destroy());
  });

  async function handle(line: string): Promise<{ id: unknown; result: HandsResult } | null> {
    let msg: { token?: unknown; id?: unknown; tool?: unknown; args?: unknown };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return null;
    }
    if (
      typeof msg.token !== 'string' ||
      msg.token.length !== token.length ||
      !crypto.timingSafeEqual(Buffer.from(msg.token), Buffer.from(token))
    ) {
      return { id: msg.id, result: { ok: false, status: 'refused', reason: 'bad token' } };
    }
    if (typeof msg.tool !== 'string' || !isHandsTool(msg.tool)) {
      return { id: msg.id, result: { ok: false, status: 'refused', reason: 'unknown tool' } };
    }
    const args =
      msg.args && typeof msg.args === 'object' ? (msg.args as Record<string, unknown>) : {};
    try {
      return { id: msg.id, result: await toolset.call(msg.tool, args) };
    } catch (err) {
      return { id: msg.id, result: { ok: false, reason: (err as Error).message } };
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  if (process.platform !== 'win32') fs.chmodSync(socketPath, 0o600);

  return {
    socketPath,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (process.platform !== 'win32') fs.rmSync(socketPath, { force: true });
      }),
  };
}
