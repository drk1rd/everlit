// Records the demo: a real host with the demo agent, driven in a real browser. A session is
// started from the dashboard, asks for an approval, is approved, finishes, and its diff is read.
// Writes docs/demo.gif (README) and site/assets/demo.{webm,mp4} + demo-poster.png (website).
//
//   pnpm demo            (build first; needs ffmpeg)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const require = createRequire(path.join(repo, 'apps/web/package.json'));
const { chromium } = require('@playwright/test');

const PORT = 7471;
const BASE = `http://localhost:${PORT}`;
const W = 1280;
const H = 800;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-rec-')));
const cli = path.join(repo, 'apps/cli/dist/main.js');
const children = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`• ${m}`);
process.on('exit', () => children.forEach((c) => c.kill()));

function write(p, s) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
}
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
async function until(fn, ms = 60000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

// A small real project, and the laptop's clone of it.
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
write(path.join(origin, 'README.md'), '# shop\n');
write(
  path.join(origin, 'src/cart.ts'),
  'export interface CartItem {\n  id: string;\n  priceCents: number;\n  quantity: number;\n}\n',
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
  `folders: ["${clone}"]\ncommands:\n  - match: "npm test"\nread_files: false\ntimeout_seconds: 120\n`,
);

// The host, with the demo agent at a human pace.
write(
  path.join(tmp, 'etc', 'config.yaml'),
  `data_dir: ${path.join(tmp, 'data')}\nlisten: localhost\nport: ${PORT}\npublic_url: ${BASE}\npreview:\n  bind: loopback\nagents:\n  default: demo\n  available:\n    - { type: module, id: demo, module: ${path.join(here, 'demo-agent.mjs')}, options: { pace: 900 } }\n`,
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
await until(async () => (await fetch(`${BASE}/v1/health`).catch(() => null))?.ok, 20000, 'host');

const browser = await chromium.launch({ channel: 'chromium' });
const setup = await browser.newContext({ baseURL: BASE, extraHTTPHeaders: { origin: BASE } });
const api = async (method, p, body) => {
  const r = await setup.request.fetch(p, { method, data: body });
  const text = await r.text();
  if (!r.ok()) throw new Error(`${method} ${p} → ${r.status()}: ${text}`);
  return text ? JSON.parse(text) : {};
};
const begun = await api('POST', '/v1/auth/setup/password/begin', {
  name: 'Sam',
  password: 'correct horse battery staple',
});
await api('POST', '/v1/auth/setup/password/finish', {
  state: begun.state,
  code: totp(begun.totp_secret),
});
const current = (await api('GET', '/v1/settings')).settings;
await api('PATCH', '/v1/settings', { runner: { ...current.runner, max_parallel_sessions: 4 } });
const { repo: shop } = await api('POST', '/v1/repos', { source: origin });
await api('PATCH', `/v1/repos/${shop.id}`, {
  policy_yaml:
    'allow: [Read, Glob, Grep, Edit, Write, laptop_run]\nask: ["Bash(*)"]\ndeny: ["Bash(git push*)"]\n',
});
const pairing = await api('POST', '/v1/devices/pairing-codes', { kind: 'laptop' });
const laptopEnv = { ...process.env, HOME: laptopHome, EVERLIT_SKIP_DAEMON: '1', NO_COLOR: '1' };
execFileSync(process.execPath, [cli, 'login', pairing.login_code, '--name', 'sams-macbook'], {
  env: laptopEnv,
  stdio: 'ignore',
});
children.push(spawn(process.execPath, [cli, 'hands', 'run'], { env: laptopEnv, stdio: 'ignore' }));
await until(
  async () => (await api('GET', '/v1/devices')).devices.some((d) => d.online),
  20000,
  'laptop',
);

// Some history, so the dashboard looks lived in.
const done = (
  await api('POST', '/v1/sessions', {
    repo_id: shop.id,
    prompt: 'Add a checkout button that shows the cart total',
    mode: 'build',
  })
).session;
await api('POST', '/v1/sessions', {
  repo_id: shop.id,
  prompt: 'Write the release notes for v2.3',
  tonight: true,
});
await until(
  async () => (await api('GET', `/v1/sessions/${done.id}`)).session.state === 'ready_for_review',
  60000,
  'seed session',
);
log('host ready');

// The recording.
const videoDir = path.join(tmp, 'video');
const rec = await browser.newContext({
  baseURL: BASE,
  viewport: { width: W, height: H },
  colorScheme: 'dark',
  storageState: await setup.storageState(),
  recordVideo: { dir: videoDir, size: { width: W, height: H } },
});
const page = await rec.newPage();
const t0 = Date.now();
await page.goto('/');
await page.getByText('Needs you').first().waitFor();
await sleep(1800);
await page.getByRole('link', { name: 'New session' }).first().click();
await page.getByLabel('What should the agent do?').waitFor();
await sleep(600);
await page
  .getByLabel('What should the agent do?')
  .pressSequentially(
    'Store discounts on orders: add a discount_cents column and use it in the order API',
    { delay: 28 },
  );
await sleep(500);
await page.getByRole('button', { name: 'Build', exact: true }).click();
await sleep(500);
await page.getByRole('button', { name: 'Start session' }).click();
await page.getByRole('button', { name: 'Approve' }).waitFor({ timeout: 60000 });
await sleep(1600);
await page.getByRole('button', { name: 'Approve' }).hover();
await sleep(500);
await page.getByRole('button', { name: 'Approve' }).click();
await page.getByText('Ready for review').first().waitFor({ timeout: 60000 });
await sleep(2200);
await page.getByRole('button', { name: 'changes' }).click();
await sleep(3000);
await page.goto('/');
await sleep(2500);
const seconds = (Date.now() - t0) / 1000;
const video = page.video();
await rec.close();
const webm = await video.path();
log(`recorded ${seconds.toFixed(1)} s`);
await browser.close();
children.forEach((c) => c.kill());

// Encode: a GIF for the README (GitHub shows GIFs inline), and an MP4 and poster for the site.
const ff = (...args) =>
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' });
const gif = path.join(repo, 'docs', 'demo.gif');
const mp4 = path.join(repo, 'site', 'assets', 'demo.mp4');
const poster = path.join(repo, 'site', 'assets', 'demo-poster.png');
const webmOut = path.join(repo, 'site', 'assets', 'demo.webm');
const palette = path.join(tmp, 'palette.png');
const scale = 'fps=12,scale=960:-1:flags=lanczos';
ff('-i', webm, '-vf', `${scale},format=gray,palettegen=max_colors=48:stats_mode=diff`, palette);
ff(
  '-i',
  webm,
  '-i',
  palette,
  '-lavfi',
  `${scale},format=gray[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
  gif,
);
ff(
  '-i',
  webm,
  '-vf',
  'fps=30,format=gray,format=yuv420p',
  '-c:v',
  'libx264',
  '-preset',
  'slow',
  '-crf',
  '30',
  '-movflags',
  '+faststart',
  '-an',
  mp4,
);
ff('-i', mp4, '-c:v', 'libvpx-vp9', '-crf', '42', '-b:v', '0', '-row-mt', '1', '-an', webmOut);
ff('-ss', '1', '-i', webm, '-frames:v', '1', '-vf', 'format=gray', poster);
fs.rmSync(tmp, { recursive: true, force: true });
for (const f of [gif, mp4, webmOut, poster])
  console.log(`${path.relative(repo, f)}  ${(fs.statSync(f).size / 1024).toFixed(0)} KB`);
process.exit(0);
