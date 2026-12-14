// Screenshots of every dashboard page (desktop and phone) and of the terminal, from a real
// Everlit host seeded with realistic sessions by the demo agent plugin. No model or API key.
//
//   pnpm screenshots            (build first; writes docs/screenshots/)
//
// The host runs from apps/host/dist with an ordinary config file; a laptop is paired with the
// real `everlit login` and its hands daemon runs, so the laptop shows online and the agent's
// laptop test run is real.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureTerminal } from './terminal.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const out = path.join(repo, 'docs/screenshots');
const require = createRequire(path.join(repo, 'apps/web/package.json'));
const { chromium } = require('@playwright/test');

const PORT = 7470;
const BASE = `http://localhost:${PORT}`;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-demo-')));
const cli = path.join(repo, 'apps/cli/dist/main.js');
const children = [];
const log = (m) => console.log(`• ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function git(cwd, ...args) {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Sam',
      '-c',
      'user.email=sam@example.test',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { cwd, stdio: 'ignore' },
  );
}
function write(p, s) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
}
function totp(secret) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

// ---------------------------------------------------------------------------
// A small but real project, its "GitHub" origin, and the laptop's clone.
// ---------------------------------------------------------------------------
const origin = path.join(tmp, 'origin', 'shop');
write(
  path.join(origin, 'package.json'),
  JSON.stringify(
    {
      name: 'shop',
      private: true,
      scripts: { test: 'node -e "console.log(\'12 tests passed\')"' },
    },
    null,
    2,
  ) + '\n',
);
write(path.join(origin, '.nvmrc'), '22\n');
write(path.join(origin, 'README.md'), '# shop\n\nThe storefront.\n');
write(
  path.join(origin, 'src/cart.ts'),
  'export interface CartItem {\n  id: string;\n  priceCents: number;\n  quantity: number;\n}\n\nexport function addToCart(items: CartItem[], item: CartItem): CartItem[] {\n  const found = items.find((i) => i.id === item.id);\n  if (!found) return [...items, item];\n  return items.map((i) => (i.id === item.id ? { ...i, quantity: i.quantity + item.quantity } : i));\n}\n',
);
write(
  path.join(origin, 'src/catalog.ts'),
  'export interface Product {\n  id: string;\n  name: string;\n}\n\nexport function search(products: Product[], q: string): Product[] {\n  return products.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));\n}\n',
);
git(origin, 'init', '-q');
git(origin, 'add', '.');
git(origin, 'commit', '-qm', 'Initial storefront');
const laptopHome = path.join(tmp, 'laptop');
const clone = path.join(laptopHome, 'code', 'shop');
fs.mkdirSync(path.dirname(clone), { recursive: true });
execFileSync('git', ['clone', '-q', origin, clone]);
write(
  path.join(laptopHome, '.everlit', 'hands.yaml'),
  `folders: ["${clone}"]\ncommands:\n  - match: "npm test"\n  - match: "npm run e2e"\nread_files: true\ntimeout_seconds: 600\n`,
);

// ---------------------------------------------------------------------------
// The host.
// ---------------------------------------------------------------------------
write(
  path.join(tmp, 'etc', 'config.yaml'),
  `data_dir: ${path.join(tmp, 'data')}\nlisten: localhost\nport: ${PORT}\npublic_url: ${BASE}\npreview:\n  bind: loopback\nagents:\n  default: demo\n  available:\n    - { type: module, id: demo, module: ${path.join(here, 'demo-agent.mjs')} }\n`,
);
write(
  path.join(tmp, 'etc', 'everlit.env'),
  `ANTHROPIC_API_KEY=sk-ant-demo-not-a-real-key\nEVERLIT_SECRET_KEY=${crypto.randomBytes(32).toString('base64url')}\n`,
);
fs.chmodSync(path.join(tmp, 'etc', 'everlit.env'), 0o600);
const hostLog = fs.openSync(path.join(tmp, 'host.log'), 'w');
children.push(
  spawn(
    process.execPath,
    [
      path.join(repo, 'apps/host/dist/main.js'),
      '--config',
      path.join(tmp, 'etc/config.yaml'),
      '--env',
      path.join(tmp, 'etc/everlit.env'),
    ],
    {
      env: { ...process.env, EVERLIT_WEB_DIR: path.join(repo, 'apps/web/dist') },
      stdio: ['ignore', hostLog, hostLog],
    },
  ),
);
process.on('exit', () => children.forEach((c) => c.kill()));
await until(async () => (await fetch(`${BASE}/v1/health`).catch(() => null))?.ok, 20000, 'host');
log(`host up at ${BASE} (data in ${tmp})`);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const shots = [];
const browser = await chromium.launch({ channel: 'chromium' });
const desktop = await browser.newContext({
  viewport: { width: 1280, height: 860 },
  deviceScaleFactor: 2,
  baseURL: BASE,
  colorScheme: 'dark',
  extraHTTPHeaders: { origin: BASE },
});
const page = await desktop.newPage();
async function shot(p, name, title, opts = {}) {
  await p.waitForLoadState('networkidle').catch(() => undefined);
  // Session pages scroll inside the page, so give them a taller window instead of fullPage.
  const before = p.viewportSize();
  // Phone pages have a fixed tab bar that a full-page capture would draw mid-image, so they get
  // a window as tall as their content; session pages scroll inside the page and get 1500 px.
  const content = await p.evaluate(() => globalThis.document.documentElement.scrollHeight);
  const session = p.url().includes('/sessions/') && !p.url().endsWith('/new');
  const tall =
    opts.height ??
    (opts.phone ? Math.max(session ? 1500 : 0, before.height, content) : session ? 1500 : 0);
  if (tall) await p.setViewportSize({ width: before.width, height: tall });
  await sleep(opts.settle ?? 600);
  const file = `${name}.png`;
  await p.screenshot({ path: path.join(out, file), fullPage: opts.fullPage ?? true });
  if (tall) await p.setViewportSize(before);
  shots.push({ file, title, phone: !!opts.phone });
  log(`shot ${file}`);
}

// ---------------------------------------------------------------------------
// Owner setup, in the browser.
// ---------------------------------------------------------------------------
await page.goto('/');
await page.getByText('Create the owner account').waitFor();
await page.getByLabel('Your name').fill('Sam');
await shot(page, '01-owner-setup', 'First run: create the owner account');
await page.getByLabel('Password').fill('correct horse battery staple');
const begun = page.waitForResponse((r) => r.url().endsWith('/v1/auth/setup/password/begin'));
await page.getByRole('button', { name: /password/i }).click();
const secret = (await (await begun).json()).totp_secret;
await page.getByAltText('Authenticator QR code').waitFor();
await shot(page, '02-authenticator', 'Add Everlit to an authenticator app');
await page.getByLabel('Code').fill(totp(secret));
await page.getByRole('button', { name: 'Finish' }).click();
await page.waitForURL(`${BASE}/`);
const api = async (method, p, body) => {
  const r = await desktop.request.fetch(p, { method, data: body });
  const text = await r.text();
  if (!r.ok()) throw new Error(`${method} ${p} → ${r.status()}: ${text}`);
  return text ? JSON.parse(text) : {};
};

// ---------------------------------------------------------------------------
// Seed: a repo, a paired laptop with its daemon running, sessions in every state.
// ---------------------------------------------------------------------------
const current = (await api('GET', '/v1/settings')).settings;
await api('PATCH', '/v1/settings', { runner: { ...current.runner, max_parallel_sessions: 4 } });
const { repo: shop } = await api('POST', '/v1/repos', { source: origin });
await api('PATCH', `/v1/repos/${shop.id}`, {
  policy_yaml:
    'allow: [Read, Glob, Grep, Edit, Write, laptop_run, laptop_status, "Bash(npm install*)", "Bash(git status)", "Bash(git diff*)"]\nask: ["Bash(*)", laptop_read_file]\ndeny: ["Bash(git push*)", "Bash(rm -rf*)", "Bash(curl*)"]\n',
});
await until(
  async () =>
    ['ready', 'failed'].includes(
      (await api('GET', `/v1/repos/${shop.id}`)).repo.environment?.status,
    ),
  120000,
  'environment check',
);
log('repo imported, environment checked');

const pairing = await api('POST', '/v1/devices/pairing-codes', { kind: 'laptop' });
const laptopEnv = { ...process.env, HOME: laptopHome, EVERLIT_SKIP_DAEMON: '1', NO_COLOR: '1' };
execFileSync(process.execPath, [cli, 'login', pairing.login_code, '--name', 'sams-macbook'], {
  env: laptopEnv,
  stdio: 'ignore',
});
const handsLog = fs.openSync(path.join(tmp, 'hands.log'), 'w');
children.push(
  spawn(process.execPath, [cli, 'hands', 'run'], {
    env: laptopEnv,
    stdio: ['ignore', handsLog, handsLog],
  }),
);
await until(
  async () => (await api('GET', '/v1/devices')).devices.some((d) => d.online),
  20000,
  'laptop online',
);
log('laptop paired and online');

const start = (prompt, extra = {}) =>
  api('POST', '/v1/sessions', { repo_id: shop.id, prompt, mode: 'build', ...extra }).then(
    (r) => r.session,
  );
const stateOf = async (id) => (await api('GET', `/v1/sessions/${id}`)).session;
const waitFor = (id, test, what) =>
  until(async () => test(await stateOf(id)), 30000, what).catch(async (e) => {
    const sv = await stateOf(id);
    const ev = (await api('GET', `/v1/sessions/${id}/events?from_seq=0`)).events;
    console.log(
      `${what}: state=${sv.state} wait=${sv.wait_reason} error=${sv.error}`,
      ev.map((x) => x.type + (x.payload?.summary ? `(${x.payload.summary})` : '')).join(' '),
    );
    throw e;
  });
const done = await start(
  'Add a checkout button to the cart page that shows the total and is disabled when the cart is empty',
);
await until(
  async () => (await stateOf(done.id)).state === 'ready_for_review',
  30000,
  'checkout session',
);
const approval = await start(
  'Store discounts on orders: add a discount_cents column and use it in the order API',
);
await until(
  async () => (await api('GET', '/v1/approvals')).approvals.length > 0,
  20000,
  'approval',
);
const question = await start('Show EU prices with VAT on the storefront');
await until(async () => (await stateOf(question.id)).wait_reason === 'question', 20000, 'question');
const failed = await start('Upgrade the payments SDK to v4');
await waitFor(failed.id, (x) => x.state === 'failed', 'failure');
const running = await start('Make product search fast for large catalogs with a search index');
await until(
  async () => (await api('GET', `/v1/sessions/${running.id}/events?from_seq=0`)).events.length > 6,
  20000,
  'running session',
);
await start('Write the release notes for v2.3 from the merged PRs', { tonight: true });
await start('Tidy the README: setup steps, scripts and a screenshot', {
  tonight: true,
  budget_usd: 1,
});
await api('POST', '/v1/reports/send');
log('sessions seeded, report sent');

// ---------------------------------------------------------------------------
// Desktop pages.
// ---------------------------------------------------------------------------
const pages = [
  ['/', '03-home', 'Home: needs you, running, queued, laptop, spend, morning report'],
  ['/sessions', '04-sessions', 'Sessions'],
  [
    `/sessions/${done.id}`,
    '05-session-ready',
    'A finished session: conversation, laptop test run, summary',
  ],
];
for (const [url, name, title] of pages) {
  await page.goto(url);
  await shot(page, name, title);
}
await page.getByRole('button', { name: 'changes' }).click();
await shot(page, '06-session-changes', "The session's changes (diff against the base commit)");
await page.goto(`/sessions/${approval.id}`);
await page.getByRole('button', { name: 'Approve' }).waitFor();
await shot(page, '07-session-approval', 'A session waiting for an approval');
await page.goto(`/sessions/${question.id}`);
await shot(page, '08-session-question', 'A session asking the owner a question');
await page.goto(`/sessions/${running.id}`);
await shot(page, '09-session-running', 'A session still working');
await page.goto(`/sessions/${failed.id}`);
await shot(page, '10-session-failed', 'A failed session, with Retry');
for (const [url, name, title] of [
  [
    '/sessions/new',
    '11-new-session',
    'New session: repo, branch, prompt, agent, budget, now or tonight',
  ],
  ['/queue', '12-queue', 'Queue: reorder, edit, run now, remove'],
  ['/approvals', '14-approvals', 'Approvals across sessions'],
  ['/repos', '15-repos', 'Repos'],
  [`/repos/${shop.id}`, '16-repo', 'A repo: environment, memory, policy, secrets'],
  ['/reports', '17-reports', 'Morning reports'],
  [
    '/settings',
    '19-settings',
    'Settings: limits, schedule, agents and key status, Telegram, GitHub',
  ],
]) {
  await page.goto(url);
  await shot(page, name, title);
}
await page.goto('/queue');
await page.getByRole('button', { name: 'Edit' }).first().click();
await shot(page, '13-queue-edit', 'Editing a queued session');
await page.goto('/devices');
await page.getByRole('button', { name: 'Pair a device' }).click();
await page.getByText('On your laptop, run:').waitFor();
await shot(
  page,
  '18-devices',
  'Devices: the laptop online with its allowlist, and a one-line pairing command',
);

// ---------------------------------------------------------------------------
// Phone (390 px wide).
// ---------------------------------------------------------------------------
const phoneCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  baseURL: BASE,
  colorScheme: 'dark',
  storageState: await desktop.storageState(),
});
const phone = await phoneCtx.newPage();
for (const [url, name, title] of [
  ['/', '20-phone-home', 'Phone: Home'],
  [`/sessions/${approval.id}`, '21-phone-approval', 'Phone: approve from anywhere'],
  [`/sessions/${done.id}`, '22-phone-session', 'Phone: a finished session'],
  ['/sessions', '24-phone-sessions', 'Phone: Sessions'],
  ['/sessions/new', '25-phone-new', 'Phone: New session'],
  ['/approvals', '26-phone-approvals', 'Phone: Approvals'],
]) {
  await phone.goto(url);
  await shot(phone, name, title, { phone: true });
}
await phone.goto(`/sessions/${done.id}`);
await phone.getByRole('button', { name: 'changes' }).click();
await shot(phone, '23-phone-changes', 'Phone: reading the diff', { phone: true });

// Sign-in page (a new browser, signed out).
const fresh = await browser.newContext({
  viewport: { width: 1280, height: 860 },
  deviceScaleFactor: 2,
  baseURL: BASE,
  colorScheme: 'dark',
});
const signin = await fresh.newPage();
await signin.goto('/');
await shot(signin, '27-sign-in', 'Signing in (password and authenticator code, or a passkey)');

// ---------------------------------------------------------------------------
// The terminal, as the paired laptop.
// ---------------------------------------------------------------------------
const term = await desktop.newPage();
const termEnv = { ...process.env, HOME: laptopHome, EVERLIT_SKIP_DAEMON: '1' };
delete termEnv.NO_COLOR;
const runs = [
  ['30-cli-status', 'everlit status', ['status'], []],
  ['31-cli-ls', 'everlit ls', ['ls'], []],
  ['32-cli-logs', `everlit logs ${done.name}`, ['logs', done.name], []],
  ['33-cli-doctor', 'everlit doctor', ['doctor'], []],
  ['34-cli-pick', 'everlit', [], [{ wait: 3000, keys: '' }]],
  [
    '35-cli-session',
    `everlit -s ${approval.name}`,
    ['-s', approval.name],
    [{ wait: 3500, keys: '' }],
  ],
  [
    '36-cli-new',
    'everlit new "…"',
    ['new', 'Add a wishlist page for signed-in customers', '--tonight'],
    [],
  ],
];
for (const [name, title, args, keys] of runs) {
  const png = path.join(out, `${name}.png`);
  await captureTerminal(term, {
    cmd: process.execPath,
    args: [cli, ...args],
    cwd: clone,
    env: termEnv,
    keys,
    png,
    title,
  });
  shots.push({ file: `${name}.png`, title: `Terminal: ${title}`, phone: false });
  log(`shot ${name}.png`);
}

// ---------------------------------------------------------------------------
// A gallery page.
// ---------------------------------------------------------------------------
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
fs.writeFileSync(
  path.join(out, 'index.html'),
  `<!doctype html><meta charset="utf-8"><title>Everlit screenshots</title><style>body{background:#0a0a0a;color:#e5e5e5;font:15px system-ui;margin:2rem auto;max-width:1300px;padding:0 1rem}h1{font-size:1.4rem}figure{margin:0 0 2.5rem}figcaption{margin:.5rem 0;color:#a3a3a3}img{max-width:100%;border:1px solid #262626;border-radius:8px}.phone img{max-width:390px}</style><h1>Everlit ${new Date().toISOString().slice(0, 10)}: every screen</h1>` +
    shots
      .map(
        (s) =>
          `<figure class="${s.phone ? 'phone' : ''}"><figcaption>${esc(s.title)}</figcaption><img src="${s.file}" alt="${esc(s.title)}"></figure>`,
      )
      .join(''),
);
await browser.close();
children.forEach((c) => c.kill());
fs.rmSync(tmp, { recursive: true, force: true });
console.log(
  `\n${shots.length} screenshots in ${path.relative(process.cwd(), out)}/ (open index.html)`,
);
process.exit(0);
