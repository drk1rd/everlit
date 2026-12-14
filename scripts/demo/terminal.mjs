// Captures a command in a real pseudo-terminal and renders it with xterm.js for a screenshot.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../package.json'));
const xtermJs = require.resolve('@xterm/xterm/lib/xterm.js');
const xtermCss = require.resolve('@xterm/xterm/css/xterm.css');

export async function captureTerminal(
  page,
  { cmd, args, cwd, env, keys = [], png, title, cols = 110, rows = 30 },
) {
  const waits = keys.reduce((n, k) => n + (k.wait ?? 0), 0);
  const total = Math.max(6, waits / 1000 + 3);
  const b64 = execFileSync(
    'python3',
    [
      path.join(here, 'pty-run.py'),
      String(cols),
      String(rows),
      String(total),
      JSON.stringify(keys),
      '--',
      cmd,
      ...args,
    ],
    { cwd, env, maxBuffer: 64 * 1024 * 1024 },
  ).toString();
  const shown = title.replace(/^everlit\s+\(.*\)$/, 'everlit');
  await page.setContent(`<!doctype html><html><head><style>
    body{margin:0;background:#0b0b0c;padding:24px;font-family:system-ui}
    .win{display:inline-block;border-radius:10px;overflow:hidden;box-shadow:0 10px 40px #0008;border:1px solid #2a2a2e}
    .bar{background:#1c1c1f;color:#9a9aa0;font-size:12px;padding:8px 12px;display:flex;gap:6px;align-items:center}
    .dot{width:11px;height:11px;border-radius:50%;display:inline-block}
    #t{padding:10px 12px;background:#0f0f11}
  </style></head><body><div class="win"><div class="bar"><span class="dot" style="background:#ff5f57"></span><span class="dot" style="background:#febc2e"></span><span class="dot" style="background:#28c840"></span><span style="margin-left:10px">~/code/shop</span></div><div id="t"></div></div></body></html>`);
  await page.addStyleTag({ path: xtermCss });
  await page.addScriptTag({ path: xtermJs });
  await page.evaluate(
    async ({ b64, cols, rows, prompt }) => {
      const term = new globalThis.Terminal({
        cols,
        rows,
        fontSize: 13,
        fontFamily: 'Menlo, monospace',
        theme: { background: '#0f0f11', foreground: '#e6e6e6' },
        allowProposedApi: true,
        convertEol: false,
      });
      term.open(globalThis.document.getElementById('t'));
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      await new Promise((r) => term.write(`\x1b[32m$\x1b[0m ${prompt}\r\n`, r));
      await new Promise((r) => term.write(bytes, r));
    },
    { b64, cols, rows, prompt: shown },
  );
  await page.waitForTimeout(300);
  await page.locator('.win').screenshot({ path: png });
}
