// Builds the site for Cloudflare Pages: copies the static files into site/dist and adds the
// server installer from scripts/install.sh, so `curl … /install.sh` always serves the one in the repo.
//
//   node site/build.mjs        (Cloudflare Pages: build command, output directory site/dist)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist');
const files = [
  'index.html',
  'style.css',
  'main.js',
  'favicon.svg',
  '_headers',
  'robots.txt',
  'assets',
];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
for (const f of files) fs.cpSync(path.join(here, f), path.join(out, f), { recursive: true });
fs.copyFileSync(path.join(here, '..', 'scripts', 'install.sh'), path.join(out, 'install.sh'));
console.log(`site built in ${path.relative(process.cwd(), out) || out}`);
