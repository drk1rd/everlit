import { Bot, InlineKeyboard, type Context } from 'grammy';
import { humanCode, isTerminal } from '@everlit/core';
import type { Report, Session } from '@everlit/store';
import type { Notification } from '../bus.js';
import type { HostContext } from '../http/context.js';
import { createSession } from '../sessions/create.js';

const LINK_MINUTES = 15;
const MAX_MESSAGE = 4000;

const HELP = [
  'Everlit commands:',
  '/status – what is running, queued and waiting',
  '/sessions – recent sessions',
  '/new <repo> <prompt> – start a session',
  '/cancel <session> – end a session',
  '/report – send the report now',
  'Reply to any session message to send that session a message.',
].join('\n');

/** Markdown links become plain text: Telegram messages here are sent without parse modes. */
function plain(md: string): string {
  return md.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1').replace(/^#+\s*/gm, '');
}

function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_MESSAGE) {
    const cut = rest.lastIndexOf('\n', MAX_MESSAGE);
    const at = cut > 1000 ? cut : MAX_MESSAGE;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, '');
  }
  out.push(rest);
  return out;
}

/**
 * The optional Telegram bot: alerts, approve and deny buttons, replies that steer a session,
 * quick commands and the morning report. Long polling, so nothing needs to reach the host.
 * Only the chat linked from Settings is obeyed.
 */
export class TelegramBot {
  readonly bot: Bot;
  /** Telegram message id → the session it is about, so replies go to that session. */
  private about = new Map<number, string>();
  private username = '';
  private running = false;

  constructor(
    token: string,
    private ctx: HostContext,
    private sendReportNow: () => Promise<Report>,
    apiRoot?: string,
  ) {
    this.bot = new Bot(token, apiRoot ? { client: { apiRoot } } : {});
    this.routes();
    ctx.bus.on(
      'notify',
      (n) =>
        void this.notify(n).catch((err) =>
          ctx.logger.warn({ err: (err as Error).message }, 'Telegram alert failed'),
        ),
    );
  }

  private chatId(): number | null {
    return this.ctx.store.settings.get().telegram.chat_id;
  }

  async start(): Promise<void> {
    const me = await this.bot.api.getMe();
    this.username = me.username ?? '';
    this.running = true;
    void this.bot
      .start({ drop_pending_updates: false, allowed_updates: ['message', 'callback_query'] })
      .catch((err: unknown) => {
        this.running = false;
        this.ctx.logger.warn({ err: (err as Error).message }, 'Telegram polling stopped');
      });
  }

  async stop(): Promise<void> {
    if (this.running) await this.bot.stop();
    this.running = false;
  }

  status() {
    return { configured: true, linked: this.chatId() !== null, bot: this.username || null };
  }

  /** A one-time code and the t.me link that sends it to the bot. */
  createLinkCode(): { code: string; url: string; bot: string } {
    const code = humanCode(10);
    this.ctx.store.flowStates.put(
      code,
      'telegram_link',
      {},
      new Date(Date.now() + LINK_MINUTES * 60_000).toISOString(),
    );
    return { code, url: `https://t.me/${this.username}?start=${code}`, bot: this.username };
  }

  unlink(): void {
    this.ctx.store.settings.patch({ telegram: { chat_id: null } });
  }

  // ---------------------------------------------------------------------------

  private async send(text: string, sessionId?: string, keyboard?: InlineKeyboard): Promise<void> {
    const chat = this.chatId();
    if (chat === null) return;
    const parts = chunks(text);
    for (const [i, part] of parts.entries()) {
      const msg = await this.bot.api.sendMessage(
        chat,
        part,
        i === parts.length - 1 && keyboard ? { reply_markup: keyboard } : {},
      );
      if (sessionId) this.about.set(msg.message_id, sessionId);
    }
    if (this.about.size > 2000) {
      const oldest = [...this.about.keys()].slice(0, 500);
      for (const k of oldest) this.about.delete(k);
    }
  }

  private sessionLink(id: string): string {
    return `${this.ctx.config.public_url.replace(/\/+$/, '')}/sessions/${id}`;
  }

  /** Alerts: approvals get buttons; every alert about a session can be replied to. */
  async notify(n: Notification): Promise<void> {
    if (this.chatId() === null || n.kind === 'report') return;
    const session = n.session_id ? this.ctx.store.sessions.get(n.session_id) : undefined;
    const link = session ? `\n${this.sessionLink(session.id)}` : '';
    if (n.kind === 'approval' && session) {
      const pending = this.ctx.store.approvals.pending(session.id).at(-1);
      if (pending) {
        const input = (() => {
          try {
            const i = JSON.parse(pending.input_json) as Record<string, unknown>;
            return String(i.command ?? i.file_path ?? i.path ?? JSON.stringify(i)).slice(0, 500);
          } catch {
            return '';
          }
        })();
        const kb = new InlineKeyboard()
          .text('Approve', `ap:${pending.id}:y`)
          .text('Deny', `ap:${pending.id}:n`);
        await this.send(
          `${session.name} wants to run ${pending.tool_name}:\n${input}${link}`,
          session.id,
          kb,
        );
        return;
      }
    }
    const hint = n.kind === 'question' ? '\nReply to this message to answer.' : '';
    await this.send(`${n.title}\n${n.body}${hint}${link}`, session?.id);
  }

  async sendReport(report: Report): Promise<void> {
    await this.send(`${plain(report.body_md)}\n\n${this.ctx.config.public_url}`);
  }

  // ---------------------------------------------------------------------------

  private findRepo(name: string) {
    const all = this.ctx.store.repos.list();
    const lower = name.toLowerCase();
    return (
      all.find((r) => r.full_name.toLowerCase() === lower) ??
      all.find((r) => r.full_name.toLowerCase().split('/').pop() === lower)
    );
  }

  private describe(s: Session): string {
    const state = s.state === 'waiting' ? `waiting (${s.wait_reason})` : s.state.replace(/_/g, ' ');
    return `${s.name} · ${state} · $${s.cost_usd.toFixed(2)}\n  ${s.prompt.replace(/\s+/g, ' ').slice(0, 80)}`;
  }

  private routes(): void {
    const { store, runner } = this.ctx;
    const linked = (c: Context) => c.chat?.id !== undefined && c.chat.id === this.chatId();

    this.bot.command('start', async (c) => {
      const code = (c.match ?? '').trim();
      if (code && store.flowStates.take(code, 'telegram_link')) {
        store.settings.patch({ telegram: { chat_id: c.chat.id } });
        await c.reply(`Linked. Everlit will send alerts and the morning report here.\n\n${HELP}`);
        return;
      }
      await c.reply(
        linked(c)
          ? HELP
          : 'To use this bot, open Everlit Settings, choose Link Telegram, and follow the link.',
      );
    });

    // Everything else only from the linked chat.
    this.bot.use(async (c, next) => {
      if (linked(c)) await next();
    });

    this.bot.command('help', (c) => c.reply(HELP));

    this.bot.command('status', async (c) => {
      const all = store.sessions.list({ limit: 300 });
      const count = (st: string) => all.filter((s) => s.state === st).length;
      const waiting = all.filter((s) => s.state === 'waiting');
      const lines = [
        `Running ${count('running') + count('starting')} · queued ${count('queued')} · waiting ${waiting.length} · ready for review ${count('ready_for_review')}`,
        ...waiting.map((s) => this.describe(s)),
      ];
      const laptops = store.devices.list().filter((d) => d.kind === 'laptop');
      if (laptops.length) {
        lines.push(
          `Laptop: ${laptops.some((d) => this.ctx.hands?.isOnline(d.id)) ? 'online' : 'offline'}`,
        );
      }
      await c.reply(lines.join('\n'));
    });

    this.bot.command('sessions', async (c) => {
      const recent = store.sessions.list({ limit: 10 });
      await c.reply(
        recent.length ? recent.map((s) => this.describe(s)).join('\n') : 'No sessions yet.',
      );
    });

    this.bot.command('new', async (c) => {
      const [repoName, ...rest] = (c.match ?? '').trim().split(/\s+/);
      const prompt = rest.join(' ').trim();
      if (!repoName || !prompt) {
        await c.reply('Usage: /new <repo> <what to do>');
        return;
      }
      const repo = this.findRepo(repoName);
      if (!repo) {
        await c.reply(
          `No imported repo called ${repoName}. Repos: ${
            store.repos
              .list()
              .map((r) => r.full_name)
              .join(', ') || 'none'
          }`,
        );
        return;
      }
      const s = createSession(
        store,
        { repoId: repo.id, prompt, origin: 'telegram', mode: 'build' },
        this.ctx.agents.defaultAgentId ?? 'claude',
      );
      this.ctx.bus.emit('session_update', s);
      this.ctx.scheduler.kick();
      const msg = await c.reply(
        `Queued ${s.name} on ${repo.full_name}. Reply to this message to talk to it.\n${this.sessionLink(s.id)}`,
      );
      this.about.set(msg.message_id, s.id);
    });

    this.bot.command('cancel', async (c) => {
      const name = (c.match ?? '').trim();
      const s = name ? store.sessions.find(name) : undefined;
      if (!s) {
        await c.reply('Usage: /cancel <session name>');
        return;
      }
      await runner.cancel(s.id, 'Telegram');
      await c.reply(`Cancelled ${s.name}.`);
    });

    this.bot.command('report', async (c) => {
      await c.reply('Sending the report…');
      await this.sendReportNow();
    });

    this.bot.on('callback_query:data', async (c) => {
      const m = /^ap:([0-9A-Z]+):(y|n)$/.exec(c.callbackQuery.data);
      if (!m) return c.answerCallbackQuery();
      const decision = m[2] === 'y' ? 'approved' : 'denied';
      const ok = runner.decideApproval(m[1]!, decision, 'telegram');
      await c.answerCallbackQuery({
        text: ok ? (decision === 'approved' ? 'Approved' : 'Denied') : 'Already answered',
      });
      const original =
        c.callbackQuery.message && 'text' in c.callbackQuery.message
          ? (c.callbackQuery.message.text ?? '')
          : '';
      await c
        .editMessageText(
          `${original}\n\n${ok ? (decision === 'approved' ? 'Approved.' : 'Denied.') : 'Already answered elsewhere.'}`,
        )
        .catch(() => undefined);
    });

    this.bot.on('message:text', async (c) => {
      const replyTo = c.message.reply_to_message?.message_id;
      const sessionId = replyTo !== undefined ? this.about.get(replyTo) : undefined;
      if (!sessionId) {
        await c.reply(`Reply to a session's message to talk to it.\n\n${HELP}`);
        return;
      }
      const s = store.sessions.get(sessionId);
      if (!s || isTerminal(s.state)) {
        await c.reply('That session has ended.');
        return;
      }
      await runner.send(s.id, c.message.text, 'telegram');
      const ack = await c.reply(`Sent to ${s.name}.`);
      this.about.set(ack.message_id, s.id);
    });

    this.bot.catch((err) => this.ctx.logger.warn({ err: err.message }, 'Telegram update failed'));
  }
}
