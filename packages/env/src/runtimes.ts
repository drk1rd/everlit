import { exec } from '@everlit/core';

/** Installs the runtimes an env.yaml pins and says how to put them on PATH. */
export interface RuntimeProvider {
  readonly name: string;
  available(): Promise<boolean>;
  /** Install (or confirm) every runtime. Throws with a readable message on failure. */
  install(runtimes: Record<string, string>, log: (line: string) => void): Promise<void>;
  /** Environment variables (usually PATH) that make the runtimes available to commands. */
  env(runtimes: Record<string, string>, basePath: string): Promise<Record<string, string>>;
  /** Problems worth showing on the Repo page (e.g. a version that does not match). */
  warnings(runtimes: Record<string, string>): Promise<string[]>;
}

const specs = (runtimes: Record<string, string>) =>
  Object.entries(runtimes).map(([t, v]) => `${t}@${v}`);

/** mise: the production provider (installed by install.sh). Versions are pinned per repo. */
export class MiseRuntimes implements RuntimeProvider {
  readonly name = 'mise';
  constructor(private bin = 'mise') {}

  async available(): Promise<boolean> {
    const r = await exec(this.bin, ['--version'], { check: false }).catch(() => null);
    return !!r && r.code === 0;
  }

  async install(runtimes: Record<string, string>, log: (line: string) => void): Promise<void> {
    if (!Object.keys(runtimes).length) return;
    log(`$ mise install ${specs(runtimes).join(' ')}`);
    const r = await exec(this.bin, ['install', '--yes', ...specs(runtimes)], {
      check: false,
      timeoutMs: 30 * 60_000,
      env: { ...process.env, MISE_YES: '1' },
    });
    for (const line of `${r.stdout}${r.stderr}`.split('\n').filter(Boolean)) log(line);
    if (r.code !== 0) throw new Error(`mise could not install ${specs(runtimes).join(', ')}`);
  }

  async env(runtimes: Record<string, string>, basePath: string): Promise<Record<string, string>> {
    if (!Object.keys(runtimes).length) return { PATH: basePath };
    const r = await exec(this.bin, ['env', '--json', ...specs(runtimes)], {
      env: { ...process.env, PATH: basePath, MISE_YES: '1' },
    });
    const parsed = JSON.parse(r.stdout) as Record<string, string>;
    return { ...parsed, PATH: parsed.PATH ?? basePath };
  }

  async warnings(): Promise<string[]> {
    return [];
  }
}

const VERSION_ARGS: Record<string, [string, string[]]> = {
  node: ['node', ['--version']],
  pnpm: ['pnpm', ['--version']],
  yarn: ['yarn', ['--version']],
  bun: ['bun', ['--version']],
  python: ['python3', ['--version']],
  uv: ['uv', ['--version']],
  poetry: ['poetry', ['--version']],
  go: ['go', ['version']],
  rust: ['cargo', ['--version']],
};

/**
 * Uses whatever is already on PATH (development machines without mise). Reports missing
 * runtimes as errors and version mismatches as warnings; installs nothing.
 */
export class SystemRuntimes implements RuntimeProvider {
  readonly name = 'system';

  async available(): Promise<boolean> {
    return true;
  }

  private async version(tool: string): Promise<string | null> {
    const spec = VERSION_ARGS[tool];
    if (!spec) return null;
    const r = await exec(spec[0], spec[1], { check: false }).catch(() => null);
    if (!r || r.code !== 0) return null;
    return /(\d+\.\d+(?:\.\d+)?)/.exec(`${r.stdout} ${r.stderr}`)?.[1] ?? 'unknown';
  }

  async install(runtimes: Record<string, string>, log: (line: string) => void): Promise<void> {
    const missing: string[] = [];
    for (const tool of Object.keys(runtimes)) {
      const v = await this.version(tool);
      if (v === null && VERSION_ARGS[tool]) missing.push(tool);
      else log(`${tool}: ${v ?? 'not checked'} (system)`);
    }
    if (missing.length) {
      throw new Error(
        `not installed on the host: ${missing.join(', ')} (install mise to let Everlit install runtimes)`,
      );
    }
  }

  async env(_runtimes: Record<string, string>, basePath: string): Promise<Record<string, string>> {
    return { PATH: basePath };
  }

  async warnings(runtimes: Record<string, string>): Promise<string[]> {
    const out: string[] = [];
    for (const [tool, wanted] of Object.entries(runtimes)) {
      const have = await this.version(tool);
      if (!have || have === 'unknown' || ['latest', 'lts', 'stable'].includes(wanted)) continue;
      if (!have.startsWith(wanted)) out.push(`${tool} ${wanted} wanted, ${have} found on the host`);
    }
    return out;
  }
}

/** mise when installed, otherwise the system's own tools. */
export async function defaultRuntimeProvider(): Promise<RuntimeProvider> {
  const mise = new MiseRuntimes();
  return (await mise.available()) ? mise : new SystemRuntimes();
}
