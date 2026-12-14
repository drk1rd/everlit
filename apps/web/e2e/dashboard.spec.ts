import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const DIR = process.env.EVERLIT_E2E_DIR!;
const PASSWORD = 'correct horse battery';

function totp(secret: string): string {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const c of secret) {
    value = (value << 5) | A.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const off = h[h.length - 1]! & 15;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

function makeRepo(): string {
  const repo = path.join(DIR, 'shop');
  if (fs.existsSync(repo)) return repo;
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# shop\n');
  const git = (...a: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
      { cwd: repo },
    );
  git('init', '--quiet');
  git('add', '.');
  git('commit', '--quiet', '-m', 'init');
  return repo;
}

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let totpSecret = '';

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext();
  page = await context.newPage();
});
test.afterAll(async () => {
  await context.close();
});

async function startSession(prompt: string, mode: 'Build' | 'Plan first' = 'Build') {
  await page.goto('/sessions/new');
  await page.getByLabel('What should the agent do?').fill(prompt);
  await page.getByRole('button', { name: mode, exact: true }).click();
  await page.getByRole('button', { name: 'Start session' }).click();
  await page.waitForURL(/\/sessions\/[0-9A-Z]{26}$/);
  return page.url().split('/').pop()!;
}

test('creates the owner with a password and authenticator code', async () => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel('Your name').fill('Sam');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Use a password and code' }).click();
  await expect(page.getByAltText('Authenticator QR code')).toBeVisible();
  totpSecret = (await page.locator('p.font-mono').textContent())!.trim();
  await page.getByLabel('Code').fill(totp(totpSecret));
  await page.getByRole('button', { name: 'Finish' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
});

test('signs out and back in with password and code', async () => {
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Sign out of this browser' }).click();
  await expect(page).toHaveURL(/\/signin$/);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByLabel('Code from your authenticator app').fill(totp(totpSecret));
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
});

test('imports a repo', async () => {
  await page.goto('/repos');
  await page.getByLabel('Repo to import').fill(makeRepo());
  await page.getByRole('button', { name: 'Import' }).click();
  await expect(page.getByRole('link', { name: /shop/ })).toBeVisible();
});

test('starts a session, approves its command, and it finishes', async () => {
  const id = await startSession('[approval] build the cart');
  await expect(page.getByText('Approval needed')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('pre', { hasText: 'Bash pnpm build' })).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Ready for review').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Approved from dashboard')).toBeVisible();
  expect(id).toMatch(/^[0-9A-Z]{26}$/);
});

test('sends a message and sees the reply live', async () => {
  await page.getByLabel('Message').fill('also add a checkout button');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('ack: also add a checkout button')).toBeVisible();
});

test("reads the session's diff", async () => {
  const id = page.url().split('/').pop()!;
  // Stand in for the agent editing a file in its worktree on the host.
  const wt = path.join(DIR, 'data', 'sessions', id, 'work');
  fs.writeFileSync(path.join(wt, 'cart.ts'), 'export const cart: string[] = [];\n');
  await page.getByRole('button', { name: 'changes' }).click();
  await expect(page.getByText('cart.ts')).toBeVisible();
  await expect(page.getByText('+export const cart: string[] = [];')).toBeVisible();
});

test('queues a session for tonight, edits it on the Queue page, then removes it', async () => {
  await page.goto('/sessions/new');
  await page.getByLabel('What should the agent do?').fill('tidy the README tonight');
  await page.getByRole('button', { name: 'Tonight', exact: true }).click();
  await page.getByRole('button', { name: 'Queue for tonight' }).click();
  await page.waitForURL(/\/sessions\/[0-9A-Z]{26}$/);
  await page.goto('/queue');
  await expect(page.getByText('tidy the README tonight')).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Prompt').fill('tidy the README and the CHANGELOG tonight');
  await page.getByLabel('Budget (USD)').fill('1.5');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('tidy the README and the CHANGELOG tonight')).toBeVisible();
  await page.getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('Nothing is waiting to start.')).toBeVisible();
  await page.goBack();
});

test('stops the current step without ending the session, and opens a preview', async () => {
  await startSession('[slow] refactor everything');
  await expect(page.getByText('Working on it…')).toBeVisible({ timeout: 15_000 });

  // A dev server the session runs, on its first port.
  const id = page.url().split('/').pop()!;
  const detail = await (await page.request.get(`/v1/sessions/${id}`)).json();
  const portBase = detail.ports.port_base as number;
  const dev = http.createServer((_q, r) => r.end('<h1>cart preview</h1>'));
  await new Promise<void>((r) => dev.listen(portBase, '127.0.0.1', () => r()));
  try {
    await page.reload();
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByRole('button', { name: `:${portBase}` }).click(),
    ]);
    await expect(popup.getByRole('heading', { name: 'cart preview' })).toBeVisible();
    await popup.close();
  } finally {
    dev.close();
  }

  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByText('Stopped from dashboard')).toBeVisible();
  // The session is not ended: it holds its slot and waits for the owner's next instruction.
  await expect(page.getByText('Needs your reply').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
});

test('every page works at 390 pixels wide without sideways scrolling', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = page.url().split('/').pop()!;
  const repoId = (await (await page.request.get('/v1/repos')).json()).repos[0].id;
  for (const p of [
    '/',
    '/sessions',
    '/sessions/new',
    `/sessions/${id}`,
    '/approvals',
    '/queue',
    '/repos',
    `/repos/${repoId}`,
    '/reports',
    '/devices',
    '/settings',
    '/more',
  ]) {
    await page.goto(p);
    await page.waitForLoadState('networkidle');
    const { sw, cw } = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    expect(sw, `${p} scrolls sideways`).toBeLessThanOrEqual(cw);
  }
  // The phone tab bar is there.
  await expect(page.getByRole('link', { name: 'Approvals' }).last()).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
});

test('shows a push notification from the service worker', async () => {
  await context.grantPermissions(['notifications'], { origin: 'http://localhost:7450' });
  await page.goto('/');
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  expect(scope).toBe('http://localhost:7450/');
  const cdp = await context.newCDPSession(page);
  // Wait for the registration and for its worker to be activated: a push delivered to a worker
  // that is still installing is dropped, which made this test flaky on slower machines.
  let registrationId = '';
  let activated = false;
  const ready = new Promise<void>((resolve) => {
    const check = () => registrationId && activated && resolve();
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => {
      const r = e.registrations.find((x) => x.scopeURL === scope && !x.isDeleted);
      if (r) registrationId = r.registrationId;
      check();
    });
    cdp.on('ServiceWorker.workerVersionUpdated', (e) => {
      if (e.versions.some((v) => v.status === 'activated')) activated = true;
      check();
    });
  });
  await cdp.send('ServiceWorker.enable');
  await ready;
  const titles = () =>
    page.evaluate(async () =>
      (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => n.title),
    );
  const push = () =>
    cdp.send('ServiceWorker.deliverPushMessage', {
      origin: 'http://localhost:7450',
      registrationId,
      data: JSON.stringify({
        title: 'brave-otter wants to run Bash',
        body: 'pnpm build',
        url: '/approvals',
        kind: 'approval',
        tag: 's1',
      }),
    });
  // Deliver, and deliver again if the worker was not running yet (same tag, so one notification).
  for (let i = 0; i < 10 && !(await titles()).includes('brave-otter wants to run Bash'); i++) {
    await push();
    await page.waitForTimeout(500);
  }
  expect(await titles()).toContain('brave-otter wants to run Bash');
});

test('adds a passkey and signs in with it', async () => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByRole('button', { name: 'Passkey added' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out of this browser' }).click();
  await expect(page).toHaveURL(/\/signin$/);
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
});
