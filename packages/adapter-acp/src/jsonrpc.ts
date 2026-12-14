import type { Readable, Writable } from 'node:stream';

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

type Handler = (params: unknown) => Promise<unknown> | unknown;

interface Pending {
  resolve(v: unknown): void;
  reject(e: unknown): void;
  timer?: NodeJS.Timeout;
}

/**
 * JSON-RPC 2.0 over newline-delimited JSON, both directions (ACP's stdio transport):
 * we send requests and notifications, and answer the peer's requests.
 */
export class JsonRpcConnection {
  private nextId = 1;
  private pending = new Map<number | string, Pending>();
  private requestHandlers = new Map<string, Handler>();
  private notificationHandlers = new Map<string, (params: unknown) => void>();
  private buf = '';
  private closed = false;
  private closeError: Error | undefined;

  constructor(
    private input: Readable,
    private output: Writable,
    private onProtocolError: (msg: string) => void = () => {},
  ) {
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => this.onData(chunk));
    input.on('end', () => this.close(new Error('the agent closed its output')));
    input.on('error', (e) => this.close(e));
    output.on('error', (e) => this.close(e));
  }

  onRequest(method: string, handler: Handler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: (params: unknown) => void): void {
    this.notificationHandlers.set(method, handler);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(this.closeError ?? new Error('connection closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
      }
      this.pending.set(id, p);
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
  }

  close(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err ?? new Error('connection closed'));
    }
    this.pending.clear();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private write(msg: object): void {
    try {
      this.output.write(`${JSON.stringify(msg)}\n`);
    } catch (e) {
      this.close(e as Error);
    }
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: {
      id?: number | string | null;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      this.onProtocolError(`not JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (msg.method !== undefined) {
      if (msg.id !== undefined && msg.id !== null) void this.answer(msg.id, msg.method, msg.params);
      else this.notificationHandlers.get(msg.method)?.(msg.params);
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      });
      return;
    }
    try {
      const result = await handler(params);
      this.write({ jsonrpc: '2.0', id, result: result ?? {} });
    } catch (e) {
      const err = e instanceof RpcError ? e : new RpcError(-32603, (e as Error).message);
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: err.code, message: err.message, data: err.data },
      });
    }
  }
}
