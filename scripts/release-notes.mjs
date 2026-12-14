// Prints one version's section of CHANGELOG.md, for the GitHub release notes.
//   node scripts/release-notes.mjs 0.1.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const version = process.argv[2];
if (!version) throw new Error('usage: release-notes.mjs <version>');
const here = path.dirname(fileURLToPath(import.meta.url));
const lines = fs.readFileSync(path.join(here, '..', 'CHANGELOG.md'), 'utf8').split('\n');
const start = lines.findIndex((l) => l.startsWith(`## ${version}`));
if (start < 0) throw new Error(`CHANGELOG.md has no "## ${version}" section`);
const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
const body = lines
  .slice(start + 1, end < 0 ? undefined : end)
  .join('\n')
  .trim();
process.stdout.write(`${body}

## Install

Server (Ubuntu 24.04):

\`\`\`bash
curl -fsSL https://everlit.drk1rd.com/install.sh | sudo sh
\`\`\`

Laptop (macOS, Linux or WSL; Node.js 22 or newer):

\`\`\`bash
curl -fsSL https://everlit.drk1rd.com/cli.sh | sh
\`\`\`

Or with npm directly, on any system: \`npm i -g https://github.com/drk1rd/everlit/releases/download/v${version}/everlit-${version}.tgz\`
`);
