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
  '404.html',
  'style.css',
  'main.js',
  'favicon.svg',
  'favicon-48.png',
  'apple-touch-icon.png',
  'site.webmanifest',
  '_headers',
  'robots.txt',
  'assets',
];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
for (const f of files) fs.cpSync(path.join(here, f), path.join(out, f), { recursive: true });
fs.copyFileSync(path.join(here, '..', 'scripts', 'install.sh'), path.join(out, 'install.sh'));
fs.copyFileSync(path.join(here, '..', 'scripts', 'install-cli.sh'), path.join(out, 'cli.sh'));

// The sitemap, dated by the page's last commit (or today when building outside git).
let lastmod = new Date().toISOString().slice(0, 10);
try {
  const { execFileSync } = await import('node:child_process');
  const d = execFileSync('git', ['log', '-1', '--format=%cs', '--', 'index.html'], { cwd: here })
    .toString()
    .trim();
  if (d) lastmod = d;
} catch {
  // Not a git checkout: today's date is fine.
}
fs.writeFileSync(
  path.join(out, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://everlit.drk1rd.com/</loc>
    <lastmod>${lastmod}</lastmod>
  </url>
</urlset>
`,
);
console.log(`site built in ${path.relative(process.cwd(), out) || out}`);
