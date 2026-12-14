import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { envYamlSchema, type EnvYaml } from '@everlit/core';

export interface Detection {
  env: EnvYaml;
  /** The detected env as YAML, ready to show on the Repo page and store. */
  yaml: string;
  /** What was found and why (shown to the owner to confirm). */
  notes: string[];
}

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

function read(dir: string, file: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, file), 'utf8');
  } catch {
    return undefined;
  }
}

function exists(dir: string, file: string): boolean {
  return fs.existsSync(path.join(dir, file));
}

/** "v22.3.0" / ">=20" / "lts/iron" → a version mise understands, or undefined. */
function cleanVersion(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const t = v.trim().replace(/^v/, '');
  if (/^lts\//.test(t)) return 'lts';
  const m = /(\d+(?:\.\d+){0,2})/.exec(t);
  return m ? m[1] : undefined;
}

/** Major (or major.minor for Python/Go) from a precise version. */
function major(v: string | undefined, parts = 1): string | undefined {
  if (!v) return undefined;
  if (v === 'lts' || v === 'latest' || v === 'stable') return v;
  return v.split('.').slice(0, parts).join('.');
}

function toolVersions(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (read(dir, '.tool-versions') ?? '').split('\n')) {
    const [tool, version] = line.trim().split(/\s+/);
    if (tool && version && !tool.startsWith('#')) out[tool === 'nodejs' ? 'node' : tool] = version;
  }
  return out;
}

const NPM_DEFAULT_TEST = 'echo "Error: no test specified" && exit 1';

/**
 * Propose an environment for a repo from its files: lockfiles, version files and a compose
 * file. Never runs anything. The owner confirms the result on the Repo page.
 */
export function detectEnvironment(dir: string): Detection {
  const notes: string[] = [];
  const runtimes: Record<string, string> = {};
  const env: Record<string, string> = {};
  let setup: string | undefined;
  let check: string | undefined;
  const tv = toolVersions(dir);

  // --- Node ---------------------------------------------------------------
  const pkgText = read(dir, 'package.json');
  if (pkgText) {
    let pkg: {
      packageManager?: string;
      engines?: { node?: string };
      scripts?: Record<string, string>;
    } = {};
    try {
      pkg = JSON.parse(pkgText) as typeof pkg;
    } catch {
      notes.push('package.json is not valid JSON; using defaults for Node');
    }
    const nodeVersion =
      major(cleanVersion(read(dir, '.nvmrc'))) ??
      major(cleanVersion(read(dir, '.node-version'))) ??
      major(cleanVersion(tv.node)) ??
      major(cleanVersion(pkg.engines?.node)) ??
      '22';
    runtimes.node = nodeVersion;
    notes.push(
      `Node ${nodeVersion} (from ${exists(dir, '.nvmrc') ? '.nvmrc' : pkg.engines?.node ? 'package.json engines' : tv.node ? '.tool-versions' : 'default'})`,
    );

    const [pmName, pmVersion] = (pkg.packageManager ?? '').split('@') as [
      string,
      string | undefined,
    ];
    let pm: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm';
    if (exists(dir, 'pnpm-lock.yaml') || pmName === 'pnpm') pm = 'pnpm';
    else if (exists(dir, 'yarn.lock') || pmName === 'yarn') pm = 'yarn';
    else if (exists(dir, 'bun.lockb') || exists(dir, 'bun.lock') || pmName === 'bun') pm = 'bun';

    if (pm !== 'npm') runtimes[pm] = major(cleanVersion(pmVersion)) ?? 'latest';
    const frozen =
      exists(dir, 'pnpm-lock.yaml') ||
      exists(dir, 'yarn.lock') ||
      exists(dir, 'package-lock.json') ||
      exists(dir, 'bun.lock') ||
      exists(dir, 'bun.lockb');
    const yarnBerry =
      pm === 'yarn' && (exists(dir, '.yarnrc.yml') || (pmVersion && !pmVersion.startsWith('1')));
    // Without a lockfile, install without writing one: setup runs in the session's worktree,
    // and a lockfile it created would end up in the agent's commit and PR.
    setup = {
      pnpm: frozen ? 'pnpm install --frozen-lockfile' : 'pnpm install --no-lockfile',
      npm: exists(dir, 'package-lock.json') ? 'npm ci' : 'npm install --no-package-lock',
      yarn: yarnBerry
        ? 'yarn install --immutable'
        : frozen
          ? 'yarn install --frozen-lockfile'
          : 'yarn install --no-lockfile',
      bun: frozen ? 'bun install --frozen-lockfile' : 'bun install --no-save',
    }[pm];
    notes.push(
      `${pm} (from ${pm === 'npm' ? (exists(dir, 'package-lock.json') ? 'package-lock.json' : 'default') : pmName === pm ? 'packageManager' : 'lockfile'})`,
    );

    const test = pkg.scripts?.test;
    if (test && test.trim() !== NPM_DEFAULT_TEST) {
      check = `${pm} test`;
      // Test runners such as Vitest and Jest stay in watch mode unless CI is set.
      env.CI = 'true';
    } else {
      notes.push(
        'no test script in package.json: add a check command so Everlit can prove the environment works',
      );
    }
  }

  // --- Python -------------------------------------------------------------
  const pyVersion =
    major(cleanVersion(read(dir, '.python-version')), 2) ?? major(cleanVersion(tv.python), 2);
  if (exists(dir, 'uv.lock')) {
    runtimes.python = pyVersion ?? '3.12';
    runtimes.uv = 'latest';
    setup ??= 'uv sync';
    check ??= 'uv run pytest';
    notes.push('Python with uv (from uv.lock)');
  } else if (exists(dir, 'poetry.lock')) {
    runtimes.python = pyVersion ?? '3.12';
    runtimes.poetry = 'latest';
    setup ??= 'poetry install --no-interaction';
    check ??= 'poetry run pytest';
    notes.push('Python with Poetry (from poetry.lock)');
  } else if (exists(dir, 'requirements.txt')) {
    runtimes.python = pyVersion ?? '3.12';
    setup ??= 'python -m venv .venv && .venv/bin/pip install -r requirements.txt';
    check ??= '.venv/bin/python -m pytest';
    notes.push('Python with pip (from requirements.txt)');
  }

  // --- Go -----------------------------------------------------------------
  const goMod = read(dir, 'go.mod');
  if (goMod) {
    const m = /^go\s+(\d+\.\d+)/m.exec(goMod);
    runtimes.go = m?.[1] ?? tv.golang ?? 'latest';
    setup ??= 'go mod download';
    check ??= 'go test ./...';
    notes.push(`Go ${runtimes.go} (from go.mod)`);
  }

  // --- Rust ---------------------------------------------------------------
  if (exists(dir, 'Cargo.toml')) {
    const toolchain = /channel\s*=\s*"([^"]+)"/.exec(read(dir, 'rust-toolchain.toml') ?? '')?.[1];
    runtimes.rust = toolchain ?? read(dir, 'rust-toolchain')?.trim() ?? 'stable';
    setup ??= 'cargo fetch';
    check ??= 'cargo test';
    notes.push(`Rust ${runtimes.rust} (from Cargo.toml)`);
  }

  // --- Services -----------------------------------------------------------
  let services: string | undefined;
  const composeFile = COMPOSE_FILES.find((f) => exists(dir, f));
  if (composeFile) {
    services = composeFile;
    notes.push(`services from ${composeFile} (host ports are reassigned per repo)`);
    const url = databaseUrlFromCompose(read(dir, composeFile) ?? '');
    if (url && !env.DATABASE_URL) {
      env.DATABASE_URL = url;
      notes.push('DATABASE_URL points at the Postgres service');
    }
  }

  if (!Object.keys(runtimes).length)
    notes.push('no language detected: describe the environment in .everlit/env.yaml');

  const detected = envYamlSchema.parse({ runtimes, setup, services, env, check, ports: 3 });
  return { env: detected, yaml: renderEnvYaml(detected), notes };
}

/** A DATABASE_URL for the first Postgres service in a compose file, using its env defaults. */
export function databaseUrlFromCompose(text: string): string | undefined {
  let doc: { services?: Record<string, { image?: string; environment?: unknown }> };
  try {
    doc = (parseYaml(text) ?? {}) as typeof doc;
  } catch {
    return undefined;
  }
  for (const svc of Object.values(doc.services ?? {})) {
    if (!svc?.image || !/(^|\/)postgres(:|$)|postgis/.test(svc.image)) continue;
    const env = normalizeEnv(svc.environment);
    const user = env.POSTGRES_USER ?? 'postgres';
    const pass = env.POSTGRES_PASSWORD ?? 'postgres';
    const db = env.POSTGRES_DB ?? user;
    return `postgres://${user}:${pass}@localhost:\${EVERLIT_PG_PORT}/${db}`;
  }
  return undefined;
}

export function normalizeEnv(environment: unknown): Record<string, string> {
  if (Array.isArray(environment)) {
    return Object.fromEntries(
      environment
        .filter((e): e is string => typeof e === 'string')
        .map((e) => {
          const i = e.indexOf('=');
          return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)];
        }),
    );
  }
  if (environment && typeof environment === 'object') {
    return Object.fromEntries(
      Object.entries(environment).map(([k, v]) => [k, v == null ? '' : String(v)]),
    );
  }
  return {};
}

/** Stable, readable YAML for an environment (empty sections left out). */
export function renderEnvYaml(env: EnvYaml): string {
  const out: Record<string, unknown> = {};
  if (Object.keys(env.runtimes).length) out.runtimes = env.runtimes;
  if (env.setup) out.setup = env.setup;
  if (env.services) out.services = env.services;
  if (Object.keys(env.env).length) out.env = env.env;
  if (env.secrets.length) out.secrets = env.secrets;
  if (env.check) out.check = env.check;
  out.ports = env.ports;
  return stringifyYaml(out, { lineWidth: 0 });
}
