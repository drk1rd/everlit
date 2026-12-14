// A self-contained Everlit agent plugin for demos and screenshots: realistic sessions with no
// model behind them. Behaviour is picked from the prompt:
//   "discount"  writes a migration and asks to run it (waits for the owner's approval)
//   "vat"       asks the owner a question (waits for an answer)
//   "sdk"       hits an error
//   "search"    keeps working (stays running)
//   anything else: reads code, edits files, runs the laptop's tests, summarises.
import fs from 'node:fs';
import path from 'node:path';

class Queue {
  items = [];
  waiters = [];
  ended = false;
  push(v) {
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.items.push(v);
  }
  end() {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () =>
        this.items.length
          ? Promise.resolve({ value: this.items.shift(), done: false })
          : this.ended
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise((r) => this.waiters.push(r)),
      return: async () => ({ value: undefined, done: true }),
    };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ids = 0;

class Session {
  events = new Queue();
  inbox = [];
  busy = false;
  closed = false;
  turns = 0;
  cost = 0;
  constructor(input, ctx, pace) {
    this.input = input;
    this.ctx = ctx;
    // Milliseconds between steps, so a recorded demo reads at a human pace (0: as fast as possible).
    this.pace = pace;
    this.prompt = input.firstMessage;
    this.emit({ type: 'agent_session', id: `demo-${input.sessionId}` });
    this.inbox.push(input.firstMessage);
    void this.pump();
  }
  emit(e) {
    if (!this.closed) this.events.push(e);
  }
  async send(text) {
    this.inbox.push(text);
    void this.pump();
  }
  async interrupt() {}
  async setMode() {}
  async close() {
    this.closed = true;
    this.events.end();
  }
  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.inbox.length && !this.closed) await this.turn(this.inbox.shift());
    } finally {
      this.busy = false;
    }
  }
  say(text) {
    this.emit({ type: 'text', text });
  }
  async tool(name, input, run) {
    const id = `t${++ids}`;
    if (this.pace) await sleep(this.pace);
    this.emit({ type: 'tool_call', id, name, input });
    const d = await this.ctx.requestPermission({ toolName: name, input, toolUseId: id });
    if (this.closed) return false;
    if (d !== 'allow') {
      this.emit({ type: 'tool_result', id, ok: false, summary: `denied (${d})` });
      return false;
    }
    const summary = run ? await run() : 'done';
    if (this.pace) await sleep(this.pace / 2);
    this.emit({ type: 'tool_result', id, ok: true, summary });
    if (this.pace) await sleep(this.pace / 2);
    return true;
  }
  file(rel, content) {
    const p = path.join(this.input.cwd, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  read(rel) {
    try {
      return fs.readFileSync(path.join(this.input.cwd, rel), 'utf8');
    } catch {
      return '';
    }
  }
  async laptopTests() {
    const id = `h${++ids}`;
    this.emit({
      type: 'tool_call',
      id,
      name: 'mcp__hands__laptop_run',
      input: { command: 'npm test' },
    });
    const d = await this.ctx.requestPermission({
      toolName: 'mcp__hands__laptop_run',
      input: { command: 'npm test' },
      toolUseId: id,
    });
    if (d !== 'allow')
      return this.emit({ type: 'tool_result', id, ok: false, summary: `denied (${d})` });
    const r = await this.ctx.hands.call('laptop_run', { command: 'npm test' });
    const last = (r.stdout_tail ?? '').trim().split('\n').pop() ?? '';
    this.emit({
      type: 'tool_result',
      id,
      ok: r.ok,
      summary: r.ok ? `exit 0 · ${last}` : (r.reason ?? r.status ?? 'failed'),
    });
  }
  end() {
    this.turns++;
    this.cost += 0.04 + Math.random() * 0.05;
    this.emit({ type: 'cost', usd: Number(this.cost.toFixed(4)), turns: this.turns });
    this.emit({ type: 'turn_end' });
  }
  async turn(msg) {
    const p = this.prompt.toLowerCase();
    if (this.turns > 0) {
      this.say(`Got it: ${msg.trim().slice(0, 120)}. Updating the change now.`);
      await this.tool('Edit', { file_path: 'src/cart.ts' }, async () => 'edited src/cart.ts');
      this.say(
        '## Summary\nApplied your follow-up to the cart.\n\n## Lessons\n- Follow-ups go in the same branch.',
      );
      return this.end();
    }
    if (p.includes('search')) {
      this.say("I'll start by mapping how search works today.");
      await this.tool(
        'Grep',
        { pattern: 'search', path: 'src' },
        async () => '4 matches in 2 files',
      );
      await this.tool(
        'Read',
        { file_path: 'src/catalog.ts' },
        async () => `${this.read('src/catalog.ts').split('\n').length} lines`,
      );
      this.say(
        "Search is a linear scan over the catalog. I'm adding an index keyed by lowercase tokens, then I'll benchmark it against the 10k-product fixture.",
      );
      await this.tool('Write', { file_path: 'src/search-index.ts' }, async () => {
        this.file(
          'src/search-index.ts',
          'export function buildIndex(names: string[]): Map<string, number[]> {\n  const index = new Map<string, number[]>();\n  names.forEach((name, i) => {\n    for (const token of name.toLowerCase().split(/\\s+/)) {\n      index.set(token, [...(index.get(token) ?? []), i]);\n    }\n  });\n  return index;\n}\n',
        );
        return 'wrote src/search-index.ts';
      });
      this.say('Running the benchmark (this takes a while)…');
      await sleep(3_600_000);
      return;
    }
    if (p.includes('discount')) {
      this.say(
        'The orders table needs a `discount_cents` column before the API can store discounts. I wrote the migration; running it needs your OK.',
      );
      await this.tool('Write', { file_path: 'migrations/0007_discounts.sql' }, async () => {
        this.file(
          'migrations/0007_discounts.sql',
          'ALTER TABLE orders ADD COLUMN discount_cents integer NOT NULL DEFAULT 0;\n',
        );
        return 'wrote migrations/0007_discounts.sql';
      });
      await this.tool(
        'Bash',
        { command: 'npm run db:migrate' },
        async () => 'exit 0 · 1 migration applied',
      );
      this.say(
        '## Summary\nAdded discount_cents to orders.\n\n## Lessons\n- Migrations run with npm run db:migrate.',
      );
      return this.end();
    }
    if (p.includes('vat')) {
      this.say('I found two ways to show prices for the EU storefront.');
      this.emit({
        type: 'question',
        text: 'Should EU prices include VAT on the product page (shown as "incl. VAT"), or add it at checkout like the US store?',
      });
      return this.end();
    }
    if (p.includes('sdk')) {
      this.say('Upgrading the payments SDK from v3 to v4.');
      await this.tool('Bash', { command: 'npm install @payments/sdk@4' }, async () => 'exit 1');
      this.emit({
        type: 'error',
        message:
          'npm install failed: @payments/sdk@4 needs Node 24 (the repo pins Node 22 in .nvmrc)',
      });
      await this.close();
      return;
    }
    // The default: a complete, realistic change.
    this.say(
      "Here's the plan:\n1. Add a `CheckoutButton` that's disabled while the cart is empty.\n2. Show the cart total on it.\n3. Cover both cases with tests, and run the suite on your laptop.",
    );
    await this.tool(
      'Read',
      { file_path: 'src/cart.ts' },
      async () => `${this.read('src/cart.ts').split('\n').length} lines`,
    );
    await this.tool('Edit', { file_path: 'src/cart.ts' }, async () => {
      this.file(
        'src/cart.ts',
        `${this.read('src/cart.ts')}\nexport function cartTotal(items: CartItem[]): number {\n  return items.reduce((sum, i) => sum + i.priceCents * i.quantity, 0);\n}\n`,
      );
      return 'added cartTotal()';
    });
    await this.tool('Write', { file_path: 'src/checkout-button.tsx' }, async () => {
      this.file(
        'src/checkout-button.tsx',
        "import { cartTotal, type CartItem } from './cart';\n\nexport function CheckoutButton({ items }: { items: CartItem[] }) {\n  const total = cartTotal(items);\n  return (\n    <button disabled={items.length === 0} className=\"checkout\">\n      Checkout · ${'{'}(total / 100).toFixed(2){'}'}\n    </button>\n  );\n}\n",
      );
      return 'wrote src/checkout-button.tsx';
    });
    await this.tool('Write', { file_path: 'test/checkout-button.test.ts' }, async () => {
      this.file(
        'test/checkout-button.test.ts',
        "import { cartTotal } from '../src/cart';\n\ntest('totals the cart', () => {\n  expect(cartTotal([{ id: 'a', priceCents: 250, quantity: 2 }])).toBe(500);\n});\n\ntest('an empty cart totals zero', () => {\n  expect(cartTotal([])).toBe(0);\n});\n",
      );
      return 'wrote test/checkout-button.test.ts';
    });
    await this.laptopTests();
    this.say(
      '## Summary\nAdded a checkout button with the cart total, disabled while the cart is empty, with tests. The suite passes on your laptop.\n\n## Lessons\n- Prices are stored in cents; format them only in components.\n- The test suite runs on the laptop with npm test.',
    );
    this.end();
  }
}

export default {
  create(_ctx, options = {}) {
    const pace = Number(options.pace ?? 0);
    return {
      id: 'demo',
      displayName: 'Demo agent',
      capabilities: {
        modes: 'emulated',
        interrupt: false,
        resume: false,
        permissions: 'per_tool',
        cost: true,
        hands: 'mcp',
        toolEnv: 'tools_only',
        streaming: false,
      },
      start: (input, ctx) => new Session(input, ctx, pace),
    };
  },
};
