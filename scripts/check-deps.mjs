// Every npm package an app's bundle imports (directly or through bundled @everlit/* packages)
// must be a dependency of that app, or the published app cannot start. Run after build.
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let failed = false;
for (const app of ['host', 'cli', 'hands']) {
  const dir = path.join(root, 'apps', app);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const deps = new Set(Object.keys(pkg.dependencies ?? {}));
  const dist = path.join(dir, 'dist');
  // Runs right after the build: a missing bundle means the build did not happen (as when a
  // shell mangled pnpm's --filter), which must fail rather than pass with nothing checked.
  if (!fs.existsSync(dist)) {
    console.error(`apps/${app} has no dist/: it was not built`);
    failed = true;
    continue;
  }
  const imported = new Set();
  for (const f of fs.readdirSync(dist).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dist, f), 'utf8');
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"'./][^"']*)["']/g)) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      const name = spec.startsWith('@')
        ? spec.split('/').slice(0, 2).join('/')
        : spec.split('/')[0];
      imported.add(name);
    }
  }
  // Node's own modules, which bundles may import without the node: prefix.
  const builtin = new Set(builtinModules);
  const missing = [...imported].filter(
    (n) => !deps.has(n) && !builtin.has(n) && !n.startsWith('@everlit/'),
  );
  if (missing.length) {
    failed = true;
    console.error(`apps/${app}: missing dependencies: ${missing.join(', ')}`);
  }
}
if (failed) process.exit(1);
console.log('app dependencies ok');
