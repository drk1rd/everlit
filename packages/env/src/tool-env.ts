/** Host variables a project's commands may see. Everything else (keys, tokens) stays out. */
const PASS_THROUGH = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'DOCKER_HOST',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
];

/** A minimal base environment for project commands, built from an allowlist. */
export function baseToolEnv(host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PASS_THROUGH) {
    const v = host[k];
    if (v !== undefined) out[k] = v;
  }
  out.PATH ??= '/usr/local/bin:/usr/bin:/bin';
  return out;
}

/** Package caches shared by every worktree of a repo, so setup is fast after the first time. */
export function cacheEnv(cacheDir: string): Record<string, string> {
  return {
    npm_config_store_dir: `${cacheDir}/pnpm-store`,
    npm_config_cache: `${cacheDir}/npm`,
    YARN_CACHE_FOLDER: `${cacheDir}/yarn`,
    BUN_INSTALL_CACHE_DIR: `${cacheDir}/bun`,
    PIP_CACHE_DIR: `${cacheDir}/pip`,
    UV_CACHE_DIR: `${cacheDir}/uv`,
    POETRY_CACHE_DIR: `${cacheDir}/poetry`,
    GOMODCACHE: `${cacheDir}/go-mod`,
    GOCACHE: `${cacheDir}/go-build`,
    CARGO_HOME: `${cacheDir}/cargo`,
  };
}

/**
 * Expand ${NAME} in env.yaml values from `vars` (ports, earlier values, secrets). Unknown
 * names are left as written so the problem is visible.
 */
export function interpolate(value: string, vars: Record<string, string | number>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) =>
    vars[name] !== undefined ? String(vars[name]) : whole,
  );
}

/** Resolve a whole env block in order, so later values can use earlier ones. */
export function resolveEnvBlock(
  block: Record<string, string>,
  vars: Record<string, string | number>,
): Record<string, string> {
  const scope: Record<string, string | number> = { ...vars };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(block)) {
    out[k] = interpolate(v, scope);
    scope[k] = out[k];
  }
  return out;
}
