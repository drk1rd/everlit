import fs from 'node:fs';
import path from 'node:path';
import {
  decryptSecret,
  encryptSecret,
  envYamlSchema,
  EverlitError,
  parseYamlText,
  Redactor,
  type EnvYaml,
  type Sandbox,
} from '@everlit/core';
import {
  assignPorts,
  baseToolEnv,
  cacheEnv,
  detectEnvironment,
  planCompose,
  renderCompose,
  renderEnvYaml,
  resolveContainerSpec,
  resolveEnvBlock,
  runShell,
  type ContainerSpec,
  type RuntimeProvider,
} from '@everlit/env';
import type { Repo, RepoEnvironment, Session, Store } from '@everlit/store';
import type { Logger } from '../logger.js';
import type { PreparedSession } from '../runner/runner.js';
import type { Worktrees } from '../runner/worktrees.js';
import type { ServiceRunner } from './docker.js';
import type { SessionContainers } from './containers.js';

export interface EnvManagerDeps {
  store: Store;
  worktrees: Worktrees;
  logger: Logger;
  dataDir: string;
  /** Derived from EVERLIT_SECRET_KEY; encrypts repo secrets. */
  secretKey: Buffer;
  runtimes: RuntimeProvider;
  services: ServiceRunner;
  /** Timeout for setup and check commands. */
  commandTimeoutMs?: number;
  /** v0.2: runs isolated sessions in containers. Without it every session runs on the host. */
  containers?: SessionContainers;
  /** Host paths every session container needs: runtimes (read-only), agent state (read-write). */
  containerMounts?: { readOnly: string[]; readWrite: string[] };
}

export interface PrepareResult {
  status: 'ready' | 'failed';
  logRef: string;
  durationMs: number;
  /** Why it failed, in one line. */
  reason?: string;
}

const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Prepares and checks each repo's environment once (runtimes, services, setup, check), and
 * prepares each session's worktree: setup with shared caches, its own block of ports, repo env
 * values and decrypted secrets for the agent's tool commands only.
 */
export class EnvironmentManager {
  private preparing = new Map<string, Promise<PrepareResult>>();

  constructor(private deps: EnvManagerDeps) {}

  private get store() {
    return this.deps.store;
  }

  repoDir(repoId: string): string {
    return path.join(this.deps.dataDir, 'env', repoId);
  }

  cacheDir(repoId: string): string {
    return path.join(this.deps.dataDir, 'cache', repoId);
  }

  private scratchDir(repoId: string): string {
    return path.join(this.repoDir(repoId), 'scratch');
  }

  private logPath(repoId: string, kind: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(this.deps.dataDir, 'logs', 'env', `${repoId}-${kind}-${stamp}.log`);
  }

  // -------------------------------------------------------------------------
  // Environment definition
  // -------------------------------------------------------------------------

  /** The stored environment, parsed. */
  get(repoId: string): { row: RepoEnvironment; env: EnvYaml } | undefined {
    const row = this.store.environments.get(repoId);
    if (!row) return undefined;
    return { row, env: parseYamlText(envYamlSchema, row.env_yaml, 'env.yaml') };
  }

  /** Replace the environment from the Repo page. Validates first; status goes back to pending. */
  setFromDashboard(repoId: string, yamlText: string): RepoEnvironment {
    const env = parseYamlText(envYamlSchema, yamlText, 'env.yaml');
    return this.store.environments.upsert(repoId, {
      env_yaml: renderEnvYaml(env),
      source: 'dashboard',
      status: 'pending',
    });
  }

  /**
   * Read .everlit/env.yaml from the repo's default branch, or detect one. An environment the
   * owner edited on the dashboard is kept. Returns detection notes for the Repo page.
   */
  async refreshDefinition(repo: Repo): Promise<{ row: RepoEnvironment; notes: string[] }> {
    const dir = await this.deps.worktrees.ensureScratch(repo, this.scratchDir(repo.id));
    const existing = this.store.environments.get(repo.id);
    if (existing?.source === 'dashboard')
      return { row: existing, notes: ['edited on the dashboard'] };
    const file = path.join(dir, '.everlit', 'env.yaml');
    if (fs.existsSync(file)) {
      const env = parseYamlText(
        envYamlSchema,
        fs.readFileSync(file, 'utf8'),
        `${repo.full_name}/.everlit/env.yaml`,
      );
      const row = this.store.environments.upsert(repo.id, {
        env_yaml: renderEnvYaml(env),
        source: 'repo',
      });
      return { row, notes: ['from .everlit/env.yaml'] };
    }
    const d = detectEnvironment(dir);
    const row = this.store.environments.upsert(repo.id, { env_yaml: d.yaml, source: 'detected' });
    return { row, notes: d.notes };
  }

  // -------------------------------------------------------------------------
  // Secrets (write-only)
  // -------------------------------------------------------------------------

  setSecret(repoId: string, name: string, value: string): void {
    if (!SECRET_NAME.test(name))
      throw new EverlitError('secret_name', 'secret names must be UPPER_SNAKE_CASE');
    if (!value) throw new EverlitError('secret_value', 'a secret needs a value');
    this.store.secrets.set(repoId, name, encryptSecret(this.deps.secretKey, value));
  }

  removeSecret(repoId: string, name: string): boolean {
    return this.store.secrets.remove(repoId, name);
  }

  private secretsFor(repoId: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const s of this.store.secrets.encryptedValues(repoId)) {
      try {
        out[s.name] = decryptSecret(this.deps.secretKey, s.value_enc);
      } catch {
        this.deps.logger.warn({ repoId, secret: s.name }, 'a repo secret could not be decrypted');
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Services
  // -------------------------------------------------------------------------

  private project(repoId: string): string {
    return `everlit-${repoId.toLowerCase()}`;
  }

  /** Start the repo's services (idempotent). Returns the EVERLIT_*_PORT variables. */
  async servicesUp(
    repo: Repo,
    env: EnvYaml,
    srcDir: string,
    log: (l: string) => void,
  ): Promise<Record<string, number>> {
    if (!env.services) return {};
    const file = path.join(srcDir, env.services);
    if (!fs.existsSync(file)) throw new Error(`services file ${env.services} not found`);
    if (!(await this.deps.services.available()))
      throw new Error('Docker is not running on the host');
    const text = fs.readFileSync(file, 'utf8');
    const plan = planCompose(text);
    let lease = this.store.ports.get('repo', repo.id);
    if (lease && lease.size !== Math.max(1, plan.vars.length)) {
      this.store.ports.release('repo', repo.id);
      lease = undefined;
    }
    const base =
      lease?.port_base ?? this.store.ports.lease('repo', repo.id, Math.max(1, plan.vars.length));
    const assigned = assignPorts(plan, base);
    const rendered = path.join(this.repoDir(repo.id), 'compose.yml');
    fs.mkdirSync(path.dirname(rendered), { recursive: true });
    fs.writeFileSync(rendered, renderCompose(text, plan, assigned));
    await this.deps.services.up(this.project(repo.id), rendered, path.dirname(file), log);
    return assigned;
  }

  async servicesDown(repoId: string): Promise<void> {
    await this.deps.services.down(this.project(repoId));
    this.store.ports.release('repo', repoId);
  }

  // -------------------------------------------------------------------------
  // Tool environment
  // -------------------------------------------------------------------------

  private async toolEnv(
    repo: Repo,
    env: EnvYaml,
    servicePorts: Record<string, number>,
    sessionPorts: { base: number; count: number } | undefined,
    secrets: Record<string, string>,
  ): Promise<Record<string, string>> {
    const base = baseToolEnv();
    const runtimeEnv = await this.deps.runtimes.env(env.runtimes, base.PATH!);
    const vars: Record<string, string | number> = { ...servicePorts };
    if (sessionPorts) {
      vars.EVERLIT_PORT_BASE = sessionPorts.base;
      vars.EVERLIT_PORT_COUNT = sessionPorts.count;
      vars.PORT = sessionPorts.base;
    }
    const scope = { ...vars, ...secrets };
    const resolved = resolveEnvBlock(env.env, scope);
    const out: Record<string, string> = {
      ...base,
      ...cacheEnv(this.cacheDir(repo.id)),
      ...runtimeEnv,
      ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v)])),
      ...resolved,
    };
    for (const name of env.secrets) if (secrets[name] !== undefined) out[name] = secrets[name];
    return out;
  }

  private redactorFor(secrets: Record<string, string>): Redactor {
    const r = new Redactor();
    for (const [k, v] of Object.entries(secrets)) r.add(k, v);
    return r;
  }

  // -------------------------------------------------------------------------
  // Repo preparation (import, "Rerun check")
  // -------------------------------------------------------------------------

  /** Prepare the repo's environment and run its check. Concurrent calls share one run. */
  prepareRepo(repo: Repo): Promise<PrepareResult> {
    const running = this.preparing.get(repo.id);
    if (running) return running;
    const p = this.doPrepareRepo(repo).finally(() => this.preparing.delete(repo.id));
    this.preparing.set(repo.id, p);
    return p;
  }

  private async doPrepareRepo(repo: Repo): Promise<PrepareResult> {
    const started = Date.now();
    const logRef = this.logPath(repo.id, 'check');
    fs.mkdirSync(path.dirname(logRef), { recursive: true });
    const secrets = this.secretsFor(repo.id);
    const redactor = this.redactorFor(secrets);
    const log = (line: string) => fs.appendFileSync(logRef, `${redactor.redactString(line)}\n`);
    const fail = (reason: string): PrepareResult => {
      log(`\n✗ ${reason}`);
      this.store.environments.setStatus(repo.id, 'failed', logRef);
      return { status: 'failed', logRef, durationMs: Date.now() - started, reason };
    };

    let def: { row: RepoEnvironment; notes: string[] };
    try {
      def = await this.refreshDefinition(repo);
    } catch (err) {
      if (!this.store.environments.get(repo.id)) {
        this.store.environments.upsert(repo.id, { env_yaml: 'ports: 3\n', source: 'detected' });
      }
      return fail(`could not read the environment: ${(err as Error).message}`);
    }
    this.store.environments.setStatus(repo.id, 'preparing', logRef);
    const env = parseYamlText(envYamlSchema, def.row.env_yaml, 'env.yaml');
    log(
      `# Environment for ${repo.full_name} (${def.row.source}; runtimes via ${this.deps.runtimes.name})`,
    );
    for (const n of def.notes) log(`#   ${n}`);
    log(def.row.env_yaml);

    const missing = env.secrets.filter((s) => secrets[s] === undefined);
    if (missing.length) log(`! secrets not set yet: ${missing.join(', ')}`);

    const scratch = this.scratchDir(repo.id);
    try {
      await this.deps.runtimes.install(env.runtimes, log);
      for (const w of await this.deps.runtimes.warnings(env.runtimes)) log(`! ${w}`);
    } catch (err) {
      return fail((err as Error).message);
    }
    let servicePorts: Record<string, number>;
    try {
      servicePorts = await this.servicesUp(repo, env, scratch, log);
    } catch (err) {
      return fail((err as Error).message);
    }
    const toolEnv = await this.toolEnv(repo, env, servicePorts, undefined, secrets);
    const timeoutMs = this.deps.commandTimeoutMs ?? 30 * 60_000;
    if (env.setup) {
      const r = await runShell(env.setup, {
        cwd: scratch,
        env: toolEnv,
        logFile: logRef,
        redactor,
        timeoutMs,
        label: 'setup',
      });
      if (r.code !== 0)
        return fail(r.timedOut ? 'setup timed out' : `setup failed (exit ${r.code})`);
    }
    if (!env.check)
      return fail('no check command: add one so Everlit can prove the environment works');
    const r = await runShell(env.check, {
      cwd: scratch,
      env: toolEnv,
      logFile: logRef,
      redactor,
      timeoutMs,
      label: 'check',
    });
    if (r.code !== 0) return fail(r.timedOut ? 'check timed out' : `check failed (exit ${r.code})`);
    log('\n✓ Environment ready');
    this.store.environments.setStatus(repo.id, 'ready', logRef);
    return { status: 'ready', logRef, durationMs: Date.now() - started };
  }

  // -------------------------------------------------------------------------
  // Session preparation (RunnerHooks.prepare)
  // -------------------------------------------------------------------------

  /**
   * Make a session's worktree ready: services, its own ports, env and secrets for tool
   * commands, then setup. Problems become warnings: a session still runs if its environment
   * is not ready (the agent is told, and can fix it).
   */
  async prepareSession(session: Session, repo: Repo, worktree: string): Promise<PreparedSession> {
    const warnings: string[] = [];
    let stored = this.get(repo.id);
    if (!stored) {
      try {
        await this.refreshDefinition(repo);
        stored = this.get(repo.id);
      } catch (err) {
        warnings.push(`Could not read this repo's environment: ${(err as Error).message}`);
      }
    }
    let env = stored?.env ?? envYamlSchema.parse({});
    // A session branch may carry its own .everlit/env.yaml; it wins unless the owner edited one.
    const own = path.join(worktree, '.everlit', 'env.yaml');
    if (stored?.row.source !== 'dashboard' && fs.existsSync(own)) {
      try {
        env = parseYamlText(envYamlSchema, fs.readFileSync(own, 'utf8'), '.everlit/env.yaml');
      } catch (err) {
        warnings.push((err as Error).message);
      }
    }
    if (stored && stored.row.status !== 'ready') {
      warnings.push(
        `The environment for ${repo.full_name} is not ready (${stored.row.status}); installs and tests may fail. Fixing .everlit/env.yaml is part of the job if they do.`,
      );
    }

    const secrets = this.secretsFor(repo.id);
    const missing = env.secrets.filter((s) => secrets[s] === undefined);
    if (missing.length) warnings.push(`Secrets not set on the dashboard: ${missing.join(', ')}.`);

    const sessionLog = path.join(this.deps.worktrees.sessionDir(session.id), 'setup.log');
    const redactor = this.redactorFor(secrets);
    const log = (line: string) => {
      fs.mkdirSync(path.dirname(sessionLog), { recursive: true });
      fs.appendFileSync(sessionLog, `${redactor.redactString(line)}\n`);
    };

    let servicePorts: Record<string, number> = {};
    if (env.services) {
      try {
        const src = fs.existsSync(path.join(worktree, env.services))
          ? worktree
          : this.scratchDir(repo.id);
        servicePorts = await this.servicesUp(repo, env, src, log);
      } catch (err) {
        warnings.push(`Services did not start: ${(err as Error).message}.`);
      }
    }

    const count = Math.max(1, env.ports);
    const portBase = this.store.ports.lease('session', session.id, count);
    let toolEnv: Record<string, string>;
    try {
      toolEnv = await this.toolEnv(repo, env, servicePorts, { base: portBase, count }, secrets);
    } catch (err) {
      warnings.push(`Runtimes are not available: ${(err as Error).message}.`);
      toolEnv = {
        ...baseToolEnv(),
        EVERLIT_PORT_BASE: String(portBase),
        EVERLIT_PORT_COUNT: String(count),
        PORT: String(portBase),
      };
    }

    const isolated = await this.containerFor(session, repo, worktree, env, toolEnv, log, warnings);

    if (env.setup) {
      const r = await runShell(env.setup, {
        cwd: worktree,
        env: toolEnv,
        logFile: sessionLog,
        redactor,
        timeoutMs: this.deps.commandTimeoutMs ?? 30 * 60_000,
        label: 'setup',
        ...(isolated ? { sandbox: isolated.sandbox } : {}),
      });
      if (r.code !== 0) {
        warnings.push(
          `Setup (${env.setup}) failed with exit ${r.code}. Last output:\n${r.tail.slice(-1500)}`,
        );
      }
    }
    return {
      toolEnv,
      secrets,
      warnings,
      ...(isolated ? { sandbox: isolated.sandbox, runDir: isolated.runDir } : {}),
    };
  }

  /**
   * v0.2: start the session's container when the repo asks for one (env.yaml `container`, or a
   * devcontainer.json). Any problem falls back to running on the host, with a warning.
   */
  private async containerFor(
    session: Session,
    repo: Repo,
    worktree: string,
    env: EnvYaml,
    toolEnv: Record<string, string>,
    log: (line: string) => void,
    warnings: string[],
  ): Promise<{ sandbox: Sandbox; runDir: string } | undefined> {
    let spec: ContainerSpec | undefined;
    try {
      spec = resolveContainerSpec(worktree, env);
    } catch (err) {
      warnings.push(`Running on the host: ${(err as Error).message}.`);
      return undefined;
    }
    if (!spec) return undefined;
    const containers = this.deps.containers;
    if (!containers || !(await containers.available())) {
      warnings.push(
        `This repo asks for a container (${spec.source}), but Docker is not available; running on the host.`,
      );
      return undefined;
    }
    const sessionDir = this.deps.worktrees.sessionDir(session.id);
    const runDir = path.join(sessionDir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    try {
      const image = await containers.image(spec, repo.id, log);
      const started = await containers.start(
        session.id,
        image,
        {
          readWrite: [
            worktree,
            this.deps.worktrees.clonePathFor(repo.id),
            this.cacheDir(repo.id),
            runDir,
            ...(this.deps.containerMounts?.readWrite ?? []),
          ],
          readOnly: this.deps.containerMounts?.readOnly ?? [],
        },
        {
          home: path.join(sessionDir, 'home'),
          env: { ...spec.env, ...toolEnv },
          workdir: worktree,
        },
      );
      log(`Session runs in ${started.sandbox.describe}, from ${spec.source}.`);
      return { sandbox: started.sandbox, runDir };
    } catch (err) {
      warnings.push(
        `The container did not start (${(err as Error).message}); running on the host.`,
      );
      return undefined;
    }
  }

  /** The session ended: remove its container, if it had one. */
  async endSession(sessionId: string): Promise<void> {
    await this.deps.containers?.remove(sessionId);
  }
}
