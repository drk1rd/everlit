import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { Redactor } from '@everlit/core';
import {
  parseJsonc,
  resolveContainerSpec,
  assignPorts,
  baseToolEnv,
  detectEnvironment,
  planCompose,
  renderCompose,
  resolveEnvBlock,
  runShell,
  SystemRuntimes,
} from './index.js';

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-env-'));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}

const COMPOSE = `services:
  db:
    image: postgres:16
    container_name: shop-db
    environment:
      POSTGRES_USER: shop
      POSTGRES_PASSWORD: secret
      POSTGRES_DB: shop_test
    ports:
      - "5432:5432"
  cache:
    image: redis:7
    ports: ["6379"]
`;

describe('detectEnvironment', () => {
  it('installs without writing a lockfile when the repo has none', async () => {
    const dir = repo({
      'package.json': JSON.stringify({
        name: 'shop',
        private: true,
        scripts: { test: 'node -e 0' },
      }),
    });
    expect(detectEnvironment(dir).env.setup).toBe('npm install --no-package-lock');
    // And for real: npm leaves the worktree as it found it.
    const { execFileSync } = await import('node:child_process');
    execFileSync('npm', ['install', '--no-package-lock', '--no-audit', '--no-fund'], {
      cwd: dir,
      stdio: 'ignore',
    });
    expect(fs.existsSync(path.join(dir, 'package-lock.json'))).toBe(false);
  });

  it('detects a Node + pnpm + Postgres repo', () => {
    const d = detectEnvironment(
      repo({
        'package.json': JSON.stringify({
          packageManager: 'pnpm@9.12.0',
          scripts: { test: 'vitest' },
        }),
        'pnpm-lock.yaml': 'lockfileVersion: 9\n',
        '.nvmrc': 'v20.11.1\n',
        'docker-compose.yml': COMPOSE,
      }),
    );
    expect(d.env.runtimes).toEqual({ node: '20', pnpm: '9' });
    expect(d.env.setup).toBe('pnpm install --frozen-lockfile');
    expect(d.env.check).toBe('pnpm test');
    expect(d.env.services).toBe('docker-compose.yml');
    expect(d.env.env).toEqual({
      CI: 'true',
      DATABASE_URL: 'postgres://shop:secret@localhost:${EVERLIT_PG_PORT}/shop_test',
    });
    expect(parseYaml(d.yaml)).toMatchObject({ runtimes: { node: '20' }, ports: 3 });
  });

  it('detects npm, Python, Go and Rust, and notes what is missing', () => {
    expect(
      detectEnvironment(repo({ 'package.json': '{}', 'package-lock.json': '{}' })).env,
    ).toMatchObject({
      runtimes: { node: '22' },
      setup: 'npm ci',
    });
    expect(detectEnvironment(repo({ 'package.json': '{}' })).notes.join()).toMatch(
      /no test script/,
    );
    expect(
      detectEnvironment(repo({ 'poetry.lock': '', '.python-version': '3.11.4' })).env,
    ).toMatchObject({
      runtimes: { python: '3.11', poetry: 'latest' },
      check: 'poetry run pytest',
    });
    expect(detectEnvironment(repo({ 'go.mod': 'module x\n\ngo 1.22.3\n' })).env.runtimes).toEqual({
      go: '1.22',
    });
    expect(detectEnvironment(repo({ 'Cargo.toml': '' })).env.runtimes).toEqual({ rust: 'stable' });
    expect(detectEnvironment(repo({ 'README.md': '' })).notes.join()).toMatch(
      /no language detected/,
    );
  });
});

describe('compose', () => {
  it('reassigns host ports on localhost, adds aliases and drops container_name', () => {
    const plan = planCompose(COMPOSE);
    expect(plan.vars).toEqual(['EVERLIT_DB_PORT', 'EVERLIT_CACHE_PORT']);
    expect(plan.ports.map((p) => p.vars)).toEqual([
      ['EVERLIT_DB_PORT', 'EVERLIT_PG_PORT'],
      ['EVERLIT_CACHE_PORT', 'EVERLIT_REDIS_PORT'],
    ]);
    const assigned = assignPorts(plan, 21000);
    expect(assigned).toEqual({
      EVERLIT_DB_PORT: 21000,
      EVERLIT_CACHE_PORT: 21001,
      EVERLIT_PG_PORT: 21000,
      EVERLIT_REDIS_PORT: 21001,
    });
    const out = parseYaml(renderCompose(COMPOSE, plan, assigned));
    expect(out.services.db.ports).toEqual(['127.0.0.1:21000:5432']);
    expect(out.services.cache.ports).toEqual(['127.0.0.1:21001:6379']);
    expect(out.services.db.container_name).toBeUndefined();
  });

  it('fills EVERLIT_*_PORT references a services file already uses', () => {
    const text = 'services:\n  pg:\n    image: postgres\n    ports: ["${EVERLIT_PG_PORT}:5432"]\n';
    const plan = planCompose(text);
    const out = parseYaml(renderCompose(text, plan, assignPorts(plan, 22000)));
    expect(out.services.pg.ports).toEqual(['127.0.0.1:22000:5432']);
  });
});

describe('env values', () => {
  it('interpolates ports, earlier values and leaves unknowns visible', () => {
    expect(
      resolveEnvBlock(
        { HOST: 'localhost', URL: 'postgres://${HOST}:${EVERLIT_PG_PORT}/x', OTHER: '${NOPE}' },
        { EVERLIT_PG_PORT: 21000 },
      ),
    ).toEqual({ HOST: 'localhost', URL: 'postgres://localhost:21000/x', OTHER: '${NOPE}' });
  });

  it('builds a base env from an allowlist only', () => {
    const env = baseToolEnv({
      PATH: '/bin',
      HOME: '/h',
      ANTHROPIC_API_KEY: 'k',
      EVERLIT_SECRET_KEY: 's',
      AWS_SECRET_ACCESS_KEY: 'a',
    });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });
});

describe('runShell', () => {
  it('logs redacted output, returns the exit code and honours timeouts', async () => {
    const dir = repo({});
    const logFile = path.join(dir, 'logs', 'check.log');
    const r = new Redactor();
    r.add('STRIPE_TEST_KEY', 'sk_test_1234567890');
    const ok = await runShell('echo "key=$STRIPE_TEST_KEY"; exit 3', {
      cwd: dir,
      env: { PATH: process.env.PATH!, STRIPE_TEST_KEY: 'sk_test_1234567890' },
      logFile,
      redactor: r,
    });
    expect(ok.code).toBe(3);
    expect(ok.tail).toContain('key=[redacted:STRIPE_TEST_KEY]');
    const log = fs.readFileSync(logFile, 'utf8');
    expect(log).not.toContain('sk_test_1234567890');
    expect(log).toContain('# exit 3');

    const slow = await runShell('sleep 5', {
      cwd: dir,
      env: { PATH: process.env.PATH! },
      timeoutMs: 200,
    });
    expect(slow.timedOut).toBe(true);
    expect(slow.durationMs).toBeLessThan(3000);
  });
});

describe('SystemRuntimes', () => {
  it('accepts tools on PATH and refuses missing ones', async () => {
    const rt = new SystemRuntimes();
    const lines: string[] = [];
    await rt.install({ node: '22' }, (l) => lines.push(l));
    expect(lines[0]).toMatch(/^node: \d+/);
    await expect(rt.install({ bun: '1' }, () => {})).rejects.toThrow(
      /not installed on the host: bun/,
    );
  });
});

describe('resolveContainerSpec (v0.2 session containers)', () => {
  it('reads devcontainer.json with comments and trailing commas: an image', () => {
    const dir = repo({
      '.devcontainer/devcontainer.json':
        '// dev box\n{\n  "image": "mcr.microsoft.com/devcontainers/typescript-node:22", /* pinned */\n  "containerEnv": { "A": "1" },\n  "remoteEnv": { "B": "2", "C": "${localEnv:HOME}" },\n}\n',
    });
    expect(resolveContainerSpec(dir, { container: 'auto' })).toEqual({
      kind: 'image',
      image: 'mcr.microsoft.com/devcontainers/typescript-node:22',
      env: { A: '1', B: '2' },
      source: '.devcontainer/devcontainer.json',
    });
  });

  it('builds from a Dockerfile, relative to the devcontainer.json', () => {
    const dir = repo({
      '.devcontainer/devcontainer.json':
        '{ "build": { "dockerfile": "Dockerfile", "context": "..", "args": { "V": "22" } } }',
      '.devcontainer/Dockerfile': 'FROM node:22\n',
    });
    const spec = resolveContainerSpec(dir, { container: 'auto' });
    expect(spec).toMatchObject({ kind: 'build', args: { V: '22' } });
    expect(spec?.kind === 'build' && spec.dockerfile).toBe(
      path.join(dir, '.devcontainer', 'Dockerfile'),
    );
    expect(spec?.kind === 'build' && spec.context).toBe(dir);
  });

  it('runs on the host with no devcontainer, with container: off, and uses an explicit image', () => {
    const plain = repo({ 'package.json': '{}' });
    expect(resolveContainerSpec(plain, { container: 'auto' })).toBeUndefined();
    const boxed = repo({ '.devcontainer.json': '{ "image": "node:22" }' });
    expect(resolveContainerSpec(boxed, { container: 'off' })).toBeUndefined();
    expect(resolveContainerSpec(plain, { container: 'node:22-bookworm' })).toMatchObject({
      kind: 'image',
      image: 'node:22-bookworm',
      source: 'env.yaml',
    });
  });

  it('says why a devcontainer cannot be used', () => {
    const compose = repo({
      '.devcontainer.json': '{ "dockerComposeFile": "compose.yml", "service": "app" }',
    });
    expect(() => resolveContainerSpec(compose, { container: 'auto' })).toThrow(/Docker Compose/);
  });

  it('keeps comment markers that are inside strings', () => {
    expect(parseJsonc('{ "url": "https://x/y", "glob": "/*.ts", }')).toEqual({
      url: 'https://x/y',
      glob: '/*.ts',
    });
  });
});
