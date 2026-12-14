import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { deviceFileSchema, EVERLIT_VERSION, parseConfig, type DeviceFile } from '@everlit/core';
import { hostToLaptopSchema, PING_INTERVAL_MS, type LaptopToHost } from '@everlit/protocol';
import { handsFile, loadAllowlist, resolveAllowlist, type Allowlist } from './allowlist.js';
import { runTool } from './tools.js';
import { Mutagen, type MirrorSession } from './mirror.js';

export interface DaemonOptions {
  /** ~/.everlit */
  everlitDir: string;
  home?: string;
  /** Lines for the daemon's own log (stdout when run as a service). */
  log?: (line: string) => void;
  /** How often to report mirror state to the host (ms). 0 turns it off. Default 10 s. */
  mirrorIntervalMs?: number;
  mutagen?: Mutagen;
}

export interface AuditEntry {
  at: string;
  call_id: string;
  session_id: string;
  tool: string;
  args: unknown;
  outcome: 'ok' | 'failed' | 'refused';
  exit_code?: number | null;
  reason?: string;
}

/**
 * The laptop side of hands: keeps /v1/hands open while the laptop is awake, says hello with the
 * allowlist it will honour, runs calls only within that allowlist, and logs every call to
 * ~/.everlit/hands.log. Reconnects with backoff (sleep, network changes) and re-reads
 * hands.yaml when it changes.
 */
export class HandsDaemon {
  private ws: WebSocket | undefined;
  private stopped = false;
  private attempt = 0;
  private list: Allowlist;
  private device: DeviceFile;
  private watcher: fs.FSWatcher | undefined;
  private beat: NodeJS.Timeout | undefined;
  private mirrorTimer: NodeJS.Timeout | undefined;
  private lastReported = new Map<string, string>();
  private missed = 0;
  readonly auditFile: string;
  /** Resolves on the first successful hello (tests). */
  connected: Promise<void>;
  private markConnected!: () => void;

  constructor(private opts: DaemonOptions) {
    this.device = parseConfig(
      deviceFileSchema,
      JSON.parse(fs.readFileSync(path.join(opts.everlitDir, 'device.json'), 'utf8')),
      'device.json',
    );
    this.list = resolveAllowlist(loadAllowlist(opts.everlitDir), opts.home);
    this.auditFile = path.join(opts.everlitDir, 'hands.log');
    this.connected = new Promise((r) => (this.markConnected = r));
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => process.stdout.write(`${new Date().toISOString()} ${l}\n`)))(
      line,
    );
  }

  get allowlist(): Allowlist {
    return this.list;
  }

  start(): void {
    this.stopped = false;
    this.watch();
    this.connect();
    const every = this.opts.mirrorIntervalMs ?? 10_000;
    if (every > 0) {
      this.mirrorTimer = setInterval(() => void this.syncMirrors(), every);
      this.mirrorTimer.unref?.();
    }
  }

  /**
   * Tell the host how each session mirror is doing (conflicts show on the session page), and
   * remove mirrors whose sessions have ended.
   */
  async syncMirrors(): Promise<void> {
    const mutagen = this.opts.mutagen ?? new Mutagen();
    let sessions: MirrorSession[];
    try {
      sessions = await mutagen.list();
    } catch {
      return;
    }
    for (const m of sessions) {
      if (!m.sessionId) continue;
      const report = JSON.stringify({ status: m.status, conflicts: m.conflicts });
      let state: string | undefined;
      try {
        const res = await fetch(
          new URL(`/v1/sessions/${m.sessionId}/mirror/status`, this.device.host_url),
          {
            method: this.lastReported.get(m.name) === report ? 'GET' : 'POST',
            headers: {
              authorization: `Bearer ${this.device.token}`,
              'content-type': 'application/json',
            },
            ...(this.lastReported.get(m.name) === report ? {} : { body: report }),
          },
        );
        if (res.status === 404) state = 'gone';
        else if (res.ok) {
          state = ((await res.json()) as { state?: string }).state;
          this.lastReported.set(m.name, report);
        }
      } catch {
        continue;
      }
      if (state === 'gone' || state === 'merged' || state === 'closed' || state === 'cancelled') {
        await mutagen.terminate(m.name);
        if (m.alphaPath && m.alphaPath.includes(`${path.sep}everlit${path.sep}`))
          fs.rmSync(m.alphaPath, { recursive: true, force: true });
        this.lastReported.delete(m.name);
        this.log(`removed the mirror for ${m.name} (session ${state})`);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    if (this.beat) clearInterval(this.beat);
    if (this.mirrorTimer) clearInterval(this.mirrorTimer);
    this.ws?.close();
  }

  private watch(): void {
    try {
      this.watcher = fs.watch(handsFile(this.opts.everlitDir), () => this.reload());
    } catch {
      // The file is created on first load; watching is best effort.
    }
  }

  /** Re-read hands.yaml and tell the host what is allowed now. */
  reload(): void {
    try {
      this.list = resolveAllowlist(loadAllowlist(this.opts.everlitDir), this.opts.home);
      this.log(
        `allowlist reloaded: ${this.list.commands.length} commands, ${this.list.folders.length} folders`,
      );
      this.sendHello();
    } catch (e) {
      this.log(`hands.yaml is invalid, keeping the previous allowlist: ${(e as Error).message}`);
    }
  }

  private send(msg: LaptopToHost): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendHello(): void {
    this.send({
      type: 'hello',
      device_id: this.device.device_id,
      version: EVERLIT_VERSION,
      tools: {
        folders: this.list.folders,
        commands: this.list.commands,
        read_files: this.list.readFiles,
        timeout_seconds: this.list.timeoutSeconds,
      },
    });
  }

  private connect(): void {
    if (this.stopped) return;
    const url = new URL('/v1/hands', this.device.host_url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.device.token}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.attempt = 0;
      this.missed = 0;
      this.log(`connected to ${this.device.host_url}`);
      this.sendHello();
      this.markConnected();
      if (this.beat) clearInterval(this.beat);
      this.beat = setInterval(() => {
        if (++this.missed > 3) {
          this.log('host stopped answering; reconnecting');
          ws.terminate();
          return;
        }
        this.send({ type: 'ping' });
      }, PING_INTERVAL_MS);
      this.beat.unref?.();
    });
    ws.on('message', (data) => void this.onMessage(data.toString()));
    ws.on('close', (code) => {
      if (this.beat) clearInterval(this.beat);
      if (this.stopped) return;
      if (code === 4401) {
        this.log('this laptop was revoked on the dashboard; pair it again with everlit login');
        this.stop();
        return;
      }
      const delay = Math.min(30_000, 1000 * 2 ** this.attempt++);
      setTimeout(() => this.connect(), delay).unref?.();
    });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.log(
          `the host refused this laptop (HTTP ${res.statusCode}); pair it again with everlit login`,
        );
      }
    });
    ws.on('error', () => undefined);
  }

  private audit(e: AuditEntry): void {
    fs.appendFileSync(this.auditFile, `${JSON.stringify(e)}\n`, { mode: 0o600 });
  }

  private async onMessage(raw: string): Promise<void> {
    this.missed = 0;
    let parsed;
    try {
      parsed = hostToLaptopSchema.safeParse(JSON.parse(raw));
    } catch {
      return;
    }
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.type === 'ping') return this.send({ type: 'pong' });
    if (msg.type === 'pong') return;
    const outcome = await runTool(this.list, msg.tool, msg.args, {
      outputDir: path.join(this.opts.everlitDir, 'hands-output'),
      callId: msg.call_id,
      ...(this.opts.home ? { home: this.opts.home } : {}),
    });
    const base = {
      at: new Date().toISOString(),
      call_id: msg.call_id,
      session_id: msg.session_id,
      tool: msg.tool,
      args: msg.args,
    };
    if (outcome.kind === 'refused') {
      this.audit({ ...base, outcome: 'refused', reason: outcome.reason });
      this.log(`refused ${msg.tool}: ${outcome.reason}`);
      this.send({ type: 'refused', call_id: msg.call_id, reason: outcome.reason });
      return;
    }
    const { kind: _k, ...rest } = outcome;
    this.audit({
      ...base,
      outcome: outcome.ok ? 'ok' : 'failed',
      exit_code: outcome.exit_code ?? null,
    });
    this.send({ type: 'result', call_id: msg.call_id, ...rest });
  }
}
