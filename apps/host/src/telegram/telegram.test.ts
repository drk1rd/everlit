import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exec, hostConfigSchema } from '@everlit/core';
import { FakeAdapter, type FakeScript } from '@everlit/agent';
import { SystemRuntimes } from '@everlit/env';
import { buildHost, type Host } from '../host.js';
import { silentLogger } from '../logger.js';

const TOKEN = '123456:TEST';
const OWNER_CHAT = 555;
const STRANGER = 777;

interface Sent {
  message_id: number;
  chat_id: number;
  text: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
}

/** A stand-in for the Telegram Bot API: long polling, messages, buttons and edits. */
class FakeTelegram {
  server = http.createServer((q, r) => void this.handle(q, r));
  url = '';
  sent: Sent[] = [];
  edits: { message_id: number; text: string }[] = [];
  answered: string[] = [];
  private updates: Record<string, unknown>[] = [];
  private nextUpdate = 1;
  private nextMessage = 1000;
  private waiting: (() => void)[] = [];

  async start() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  push(update: Record<string, unknown>) {
    this.updates.push({ update_id: this.nextUpdate++, ...update });
    this.waiting.splice(0).forEach((w) => w());
  }

  /** A text message from a chat (commands get the entity grammY matches on). */
  say(chat: number, text: string, replyTo?: number) {
    const cmd = /^\/\w+/.exec(text);
    this.push({
      message: {
        message_id: this.nextMessage++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chat, type: 'private' },
        from: { id: chat, is_bot: false, first_name: 'Sam' },
        text,
        ...(cmd ? { entities: [{ type: 'bot_command', offset: 0, length: cmd[0].length }] } : {}),
        ...(replyTo
          ? {
              reply_to_message: {
                message_id: replyTo,
                date: 0,
                chat: { id: chat, type: 'private' },
                text: '',
              },
            }
          : {}),
      },
    });
  }

  tap(chat: number, messageId: number, data: string) {
    this.push({
      callback_query: {
        id: `cq${this.nextUpdate}`,
        from: { id: chat, is_bot: false, first_name: 'Sam' },
        chat_instance: 'x',
        data,
        message: {
          message_id: messageId,
          date: 0,
          chat: { id: chat, type: 'private' },
          text: 'approval',
        },
      },
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const p = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const method = (req.url ?? '').split('/').pop()!;
    const ok = (result: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    };
    switch (method) {
      case 'getMe':
        return ok({ id: 1, is_bot: true, first_name: 'Everlit', username: 'everlit_test_bot' });
      case 'deleteWebhook':
      case 'setMyCommands':
        return ok(true);
      case 'getUpdates': {
        const offset = Number(p.offset ?? 0);
        const pending = () => this.updates.filter((u) => (u.update_id as number) >= offset);
        if (!pending().length) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, Math.min(Number(p.timeout ?? 0), 2) * 1000);
            this.waiting.push(() => {
              clearTimeout(t);
              r();
            });
          });
        }
        return ok(pending());
      }
      case 'sendMessage': {
        const m: Sent = {
          message_id: this.nextMessage++,
          chat_id: Number(p.chat_id),
          text: String(p.text),
          ...(p.reply_markup ? { reply_markup: p.reply_markup as Sent['reply_markup'] } : {}),
        };
        this.sent.push(m);
        return ok({
          message_id: m.message_id,
          date: 0,
          chat: { id: m.chat_id, type: 'private' },
          text: m.text,
        });
      }
      case 'editMessageText':
        this.edits.push({ message_id: Number(p.message_id), text: String(p.text) });
        return ok(true);
      case 'answerCallbackQuery':
        this.answered.push(String(p.text ?? ''));
        return ok(true);
      default:
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 404, description: `no ${method}` }));
    }
  }
}

async function until<T>(fn: () => T, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

let tmp: string;
let tg: FakeTelegram;
let host: Host;
let base: string;
let token = '';
const scripts: Record<string, FakeScript> = {
  approval: {
    turns: [
      [
        { tool: 'Bash', input: { command: 'pnpm deploy-preview' } },
        { text: '## Summary\nDeployed the preview.' },
      ],
    ],
  },
  question: {
    turns: [[{ question: 'Postgres or SQLite?' }], [{ text: '## Summary\nUsed what you chose.' }]],
  },
};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-tg-'));
  tg = new FakeTelegram();
  await tg.start();
  const origin = path.join(tmp, 'shop');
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

  const port = 20000 + Math.floor(Math.random() * 20000);
  host = await buildHost({
    config: hostConfigSchema.parse({
      data_dir: path.join(tmp, 'data'),
      listen: 'localhost',
      port,
      public_url: `http://127.0.0.1:${port}`,
    }),
    secrets: { EVERLIT_SECRET_KEY: 'k'.repeat(40), TELEGRAM_BOT_TOKEN: TOKEN },
    logger: silentLogger(),
    configDir: tmp,
    builtins: [
      new FakeAdapter(
        (i) =>
          scripts[Object.keys(scripts).find((k) => i.firstMessage.includes(`[${k}]`)) ?? ''] ?? {
            turns: [[{ text: 'ok' }]],
            afterScript: 'echo',
          },
      ),
    ],
    runtimes: new SystemRuntimes(),
    services: {
      available: async () => false,
      up: async () => undefined,
      down: async () => undefined,
    },
    githubPollMs: 0,
    telegramApiRoot: tg.url,
  });
  base = await host.start({ hostname: '127.0.0.1', port });
  host.ctx.store.repos.create({
    id: 'r1',
    full_name: 'me/shop',
    source_url: origin,
    default_branch: 'main',
    clone_path: host.ctx.worktrees.clonePathFor('r1'),
  });
  const owner = host.ctx.store.users.create('Sam');
  token = host.ctx.auth.pair(host.ctx.auth.createPairingCode(owner.id).code, 'mbp').token;
}, 60_000);

afterAll(async () => {
  await host?.stop();
  tg?.server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const api = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(base + p, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return (await r.json()) as Record<string, unknown>;
};
const toOwner = () => tg.sent.filter((m) => m.chat_id === OWNER_CHAT);

describe('Telegram bot', () => {
  it('links one chat with a one-time code and ignores every other chat', async () => {
    expect(await api('GET', '/v1/telegram')).toMatchObject({
      configured: true,
      linked: false,
      bot: 'everlit_test_bot',
    });
    const link = await api('POST', '/v1/telegram/link');
    expect(link.url).toBe(`https://t.me/everlit_test_bot?start=${link.code}`);
    tg.say(OWNER_CHAT, `/start ${link.code}`);
    await until(() => toOwner().find((m) => m.text.startsWith('Linked.')));
    expect(host.ctx.store.settings.get().telegram.chat_id).toBe(OWNER_CHAT);
    // The code was single-use, and strangers get nothing.
    tg.say(STRANGER, `/start ${link.code}`);
    tg.say(STRANGER, '/status');
    await new Promise((r) => setTimeout(r, 300));
    expect(tg.sent.filter((m) => m.chat_id === STRANGER).map((m) => m.text)).toEqual([
      'To use this bot, open Everlit Settings, choose Link Telegram, and follow the link.',
    ]);
    expect(host.ctx.store.settings.get().telegram.chat_id).toBe(OWNER_CHAT);
  });

  it('unblocks a session when its approval is answered in Telegram', async () => {
    const s = (
      await api('POST', '/v1/sessions', {
        repo_id: 'r1',
        prompt: '[approval] deploy a preview',
        mode: 'build',
      })
    ).session as { id: string; name: string };
    const alert = await until(() => toOwner().find((m) => m.reply_markup));
    expect(alert.text).toContain(`${s.name} wants to run Bash`);
    expect(alert.text).toContain('pnpm deploy-preview');
    const approve = alert.reply_markup!.inline_keyboard[0]!.find((b) => b.text === 'Approve')!;
    tg.tap(OWNER_CHAT, alert.message_id, approve.callback_data);
    await until(() => host.ctx.store.sessions.require(s.id).state === 'ready_for_review');
    expect(
      host.ctx.store.events.since(s.id).find((e) => e.type === 'approval_decided')!.payload,
    ).toMatchObject({ decision: 'approved', via: 'telegram' });
    expect(tg.answered).toContain('Approved');
    expect(tg.edits.find((e) => e.message_id === alert.message_id)?.text).toContain('Approved.');
    // Pressing again is harmless.
    tg.tap(OWNER_CHAT, alert.message_id, approve.callback_data);
    await until(() => tg.answered.includes('Already answered'));
  });

  it('answers a question by replying to its message', async () => {
    const s = (
      await api('POST', '/v1/sessions', {
        repo_id: 'r1',
        prompt: '[question] set up the database',
        mode: 'build',
      })
    ).session as { id: string };
    const q = await until(() => toOwner().find((m) => m.text.includes('needs your reply')));
    expect(q.text).toContain('Reply to this message to answer.');
    tg.say(OWNER_CHAT, 'SQLite please', q.message_id);
    await until(() => host.ctx.store.sessions.require(s.id).state === 'ready_for_review');
    expect(
      host.ctx.store.events.since(s.id).find((e) => e.type === 'user_message')!.payload,
    ).toMatchObject({ text: 'SQLite please', via: 'telegram' });
  });

  it('starts sessions, shows status and sends the report on command', async () => {
    tg.say(OWNER_CHAT, '/new shop tidy the README');
    const queued = await until(() => toOwner().find((m) => m.text.startsWith('Queued ')));
    expect(queued.text).toContain('on me/shop');
    expect(
      host.ctx.store.sessions
        .list()
        .some((s) => s.origin === 'telegram' && s.prompt === 'tidy the README'),
    ).toBe(true);

    tg.say(OWNER_CHAT, '/new nowhere do it');
    await until(() => toOwner().find((m) => m.text.startsWith('No imported repo called nowhere')));

    tg.say(OWNER_CHAT, '/status');
    await until(() => toOwner().find((m) => m.text.startsWith('Running ')));

    tg.say(OWNER_CHAT, '/report');
    const report = await until(() => toOwner().find((m) => m.text.startsWith('Everlit report, ')));
    expect(report.text).toContain('finished');
    expect(report.text).not.toContain('](');
    // The report is marked sent after every sender returns, which can be just after the
    // message reaches Telegram, so wait for it rather than assume it is instant.
    await until(() => host.ctx.store.reports.latest()?.sent_at);
  });
});
