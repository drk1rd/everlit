import net from 'node:net';
import readline from 'node:readline';
import { formatHandsResult, handsToolDefinitions } from './hands-tools.js';
import type { HandsResult } from './types.js';

/**
 * A minimal MCP server over stdio that exposes the laptop tools and forwards each call to the
 * Everlit host over a local socket (see serveHandsSocket). External agents launch it as a
 * stdio MCP server; it needs EVERLIT_HANDS_SOCKET and EVERLIT_HANDS_TOKEN.
 */
export async function runHandsMcpShim(
  env: NodeJS.ProcessEnv = process.env,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const socketPath = env.EVERLIT_HANDS_SOCKET;
  const token = env.EVERLIT_HANDS_TOKEN;
  if (!socketPath || !token)
    throw new Error('EVERLIT_HANDS_SOCKET and EVERLIT_HANDS_TOKEN are required');

  const conn = net.createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    conn.once('connect', resolve);
    conn.once('error', reject);
  });
  conn.setEncoding('utf8');
  const waiting = new Map<number, (r: HandsResult) => void>();
  let nextId = 1;
  let sockBuf = '';
  conn.on('data', (chunk: string) => {
    sockBuf += chunk;
    let nl: number;
    while ((nl = sockBuf.indexOf('\n')) >= 0) {
      const line = sockBuf.slice(0, nl);
      sockBuf = sockBuf.slice(nl + 1);
      try {
        const msg = JSON.parse(line) as { id: number; result: HandsResult };
        waiting.get(msg.id)?.(msg.result);
        waiting.delete(msg.id);
      } catch {
        // ignore malformed lines
      }
    }
  });
  conn.on('close', () => {
    for (const [, r] of waiting)
      r({ ok: false, status: 'offline', reason: 'lost connection to the Everlit host' });
    waiting.clear();
  });

  const call = (tool: string, args: unknown) =>
    new Promise<HandsResult>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      conn.write(`${JSON.stringify({ token, id, tool, args })}\n`);
    });

  const send = (msg: object) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const rl = readline.createInterface({ input });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let req: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line) as typeof req;
    } catch {
      send({ id: null, error: { code: -32700, message: 'parse error' } });
      continue;
    }
    const isRequest = req.id !== undefined && req.id !== null;
    switch (req.method) {
      case 'initialize':
        send({
          id: req.id,
          result: {
            protocolVersion: (req.params?.protocolVersion as string | undefined) ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'everlit-hands', version: '1' },
          },
        });
        break;
      case 'ping':
        send({ id: req.id, result: {} });
        break;
      case 'tools/list':
        send({ id: req.id, result: { tools: handsToolDefinitions } });
        break;
      case 'tools/call': {
        const name = req.params?.name as string;
        const r = await call(name, req.params?.arguments ?? {});
        send({
          id: req.id,
          result: { content: [{ type: 'text', text: formatHandsResult(r) }], isError: !r.ok },
        });
        break;
      }
      default:
        if (isRequest)
          send({ id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } });
    }
  }
  conn.end();
}
