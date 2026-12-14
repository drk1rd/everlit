// Drives the installed Everlit host as its owner would, over HTTP only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:7420';
const step = (m) => console.log(`\n== ${m}`);
const ok = (m) => console.log(`  ok  ${m}`);
const fail = (m) => {
  console.log(`  FAIL ${m}`);
  process.exitCode = 1;
  throw new Error(m);
};
const check = (cond, m) => (cond ? ok(m) : fail(m));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
async function api(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json };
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
const sh = (c) => execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const asLaptop = (c) => sh(`su - laptop -c ${JSON.stringify(c)}`);
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

step('the service is up');
check(
  (await api('GET', '/v1/health')).json.ok === true,
  'health answers through the systemd service',
);
check((await fetch(BASE + '/')).status === 200, 'dashboard is served');

step('owner setup: password + authenticator code');
const begin = await api('POST', '/v1/auth/setup/password/begin', {
  name: 'Sam',
  password: 'correct horse battery',
});
check(begin.status === 200 && begin.json.totp_secret, 'setup begins and returns a TOTP secret');
const fin = await api('POST', '/v1/auth/setup/password/finish', {
  state: begin.json.state,
  code: totp(begin.json.totp_secret),
});
check(fin.status === 200 && cookie, 'setup finishes and signs in');
check(
  (await api('POST', '/v1/auth/setup/password/begin', { name: 'X', password: 'another password!' }))
    .status >= 400,
  'a second owner cannot be created',
);

step('import a repo');
const imp = await api('POST', '/v1/repos', { source: '/srv/shop' });
check(imp.status === 201, `repo imported (${imp.json.repo?.full_name})`);
const repoId = imp.json.repo.id;

step('pair the laptop and start its hands daemon');
const code = (await api('POST', '/v1/devices/pairing-codes', { kind: 'laptop' })).json.login_code;
check(code?.endsWith(`@${BASE}`), 'pairing code issued, carrying the host');
console.log(
  asLaptop(`EVERLIT_SKIP_DAEMON=1 everlit login ${code} 2>&1`)
    .trim()
    .split('\n')
    .map((l) => '     ' + l)
    .join('\n'),
);
check(fs.existsSync('/home/laptop/.everlit/device.json'), 'everlit login wrote the device file');
sh(`su - laptop -c "nohup everlit hands run > /home/laptop/hands.out 2>&1 &"`);
await until(
  async () =>
    (await api('GET', '/v1/devices')).json.devices.some((d) => d.kind === 'laptop' && d.online),
  20000,
  'laptop online',
);
ok('the host sees the laptop online');
check(
  asLaptop('everlit status 2>&1').includes('online'),
  '`everlit status` reports the laptop online',
);

step('start a session from the laptop clone (carry-in of an uncommitted file)');
asLaptop('cd ~/shop && echo "carried" > notes.txt');
const out = asLaptop('cd ~/shop && everlit new "add a build marker and run my laptop tests" 2>&1');
console.log(
  out
    .trim()
    .split('\n')
    .map((l) => '     ' + l)
    .join('\n'),
);
const session = await until(
  async () => (await api('GET', '/v1/sessions')).json.sessions[0],
  10000,
  'session',
);
const id = session.id;
check(session.agent === 'scripted', 'the session runs the plugin agent from config.yaml');

step("approve the agent's two requests (a shell command, then a laptop command)");
for (let i = 0; i < 2; i++) {
  const a = await until(
    async () => (await api('GET', '/v1/approvals')).json.approvals[0],
    20000,
    `approval ${i + 1}`,
  );
  check(
    (await api('POST', `/v1/approvals/${a.id}`, { decision: 'approved' })).status === 200,
    `approved ${a.tool_name}`,
  );
}
await until(
  async () => (await api('GET', `/v1/sessions/${id}`)).json.session.state === 'ready_for_review',
  30000,
  'ready for review',
);
ok('the session is ready for review');
const events = (await api('GET', `/v1/sessions/${id}/events?from_seq=0`)).json.events;
const hands = events.find(
  (e) => e.type === 'tool_result' && String(e.payload.summary).includes('laptop tests pass'),
);
check(!!hands, 'npm test ran on the laptop through the hands daemon');
const detail = (await api('GET', `/v1/sessions/${id}`)).json.session;
check(/Added built.txt/.test(detail.summary ?? ''), 'the summary was recorded');
const diff = (await api('GET', `/v1/sessions/${id}/diff`)).json;
const diffText = JSON.stringify(diff);
check(
  diffText.includes('built.txt') && diffText.includes('notes.txt'),
  "the diff has the agent's file and the carried-in file",
);
const repo = (await api('GET', `/v1/repos/${repoId}`)).json.repo;
check((repo.memory_md ?? '').includes('npm test'), 'the lesson went into the repo memory');

step('everlit pull on the laptop');
asLaptop('cd ~/shop && rm -f notes.txt');
console.log(
  asLaptop(`cd ~/shop && everlit pull ${detail.name} 2>&1`)
    .trim()
    .split('\n')
    .map((l) => '     ' + l)
    .join('\n'),
);
check(
  fs.existsSync('/home/laptop/shop/built.txt') && fs.existsSync('/home/laptop/shop/notes.txt'),
  'the session branch is checked out with every change',
);

step('morning report');
const rep = await api('POST', '/v1/reports/send');
check(
  rep.status === 200 && rep.json.report.body_md.includes(detail.name),
  'the report lists the session',
);

step('restart the service: state survives');
sh('systemctl restart everlit');
await until(
  async () => {
    try {
      return (await api('GET', '/v1/health')).json.ok;
    } catch {
      return false;
    }
  },
  30000,
  'host back',
);
check(
  (await api('GET', `/v1/sessions/${id}`)).json.session.state === 'ready_for_review',
  'the session is still ready for review after a restart',
);
await until(
  async () =>
    (await api('GET', '/v1/devices')).json.devices.some((d) => d.kind === 'laptop' && d.online),
  30000,
  'laptop reconnects',
);
ok('the laptop daemon reconnected by itself');
console.log('\nALL CHECKS PASSED');
