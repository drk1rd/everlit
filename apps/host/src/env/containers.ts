import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exec, type Sandbox } from '@everlit/core';
import type { ContainerSpec } from '@everlit/env';

/**
 * One container per isolated session (v0.2). The agent process, its tool commands and the
 * repo's setup all run inside it; the host keeps the worktree, the git data and the caches and
 * mounts exactly those in, at the same paths, so nothing needs translating.
 *
 * The container shares the host's network, so repo services, session ports and Preview links
 * work as they do without isolation: the isolation is of files and processes, not the network.
 */
export interface ContainerMounts {
  /** Read-write: the worktree, the repo's git data, caches, the agent's state, the socket dir. */
  readWrite: string[];
  /** Read-only: runtimes from the host, such as the Claude Code binary. */
  readOnly: string[];
}

export interface StartedContainer {
  name: string;
  image: string;
  sandbox: Sandbox;
}

export class SessionContainers {
  constructor(
    private log: (line: string) => void = () => undefined,
    private bin = 'docker',
  ) {}

  static nameFor(sessionId: string): string {
    return `everlit-${sessionId.toLowerCase()}`;
  }

  async available(): Promise<boolean> {
    const r = await exec(this.bin, ['info', '--format', '{{.ServerVersion}}'], {
      check: false,
      timeoutMs: 15_000,
    }).catch(() => null);
    return !!r && r.code === 0;
  }

  /** The image for a spec: pulled if missing, or built (and tagged by the Dockerfile's content). */
  async image(spec: ContainerSpec, repoId: string, log: (line: string) => void): Promise<string> {
    if (spec.kind === 'image') {
      const have = await exec(this.bin, ['image', 'inspect', spec.image], { check: false });
      if (have.code !== 0) {
        log(`$ docker pull ${spec.image}`);
        await this.run(['pull', '--quiet', spec.image], 20 * 60_000);
      }
      return spec.image;
    }
    const hash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(spec.dockerfile))
      .update(JSON.stringify(spec.args))
      .digest('hex')
      .slice(0, 12);
    const tag = `everlit-env/${repoId.toLowerCase()}:${hash}`;
    const have = await exec(this.bin, ['image', 'inspect', tag], { check: false });
    if (have.code !== 0) {
      const args = ['build', '--quiet', '-t', tag, '-f', spec.dockerfile];
      for (const [k, v] of Object.entries(spec.args)) args.push('--build-arg', `${k}=${v}`);
      args.push(spec.context);
      log(`$ docker ${args.join(' ')}`);
      await this.run(args, 30 * 60_000);
    }
    return tag;
  }

  /**
   * Start (or reuse) the session's container. Throws with a readable reason when the image
   * cannot run the agent, so the caller can fall back to the host.
   */
  async start(
    sessionId: string,
    image: string,
    mounts: ContainerMounts,
    opts: { home: string; env: Record<string, string>; workdir: string },
  ): Promise<StartedContainer> {
    const name = SessionContainers.nameFor(sessionId);
    const state = await exec(this.bin, ['inspect', '--format', '{{.State.Running}}', name], {
      check: false,
    });
    if (state.code === 0 && state.stdout.trim() !== 'true') await this.remove(sessionId);
    if (state.code !== 0 || state.stdout.trim() !== 'true') {
      fs.mkdirSync(opts.home, { recursive: true });
      const args = [
        'run',
        '-d',
        '--init',
        '--name',
        name,
        '--label',
        `everlit.session=${sessionId}`,
        '--network',
        'host',
        '--workdir',
        opts.workdir,
        '--env',
        `HOME=${opts.home}`,
      ];
      // Run as the host user that owns the worktree, so files keep the right owner.
      if (typeof process.getuid === 'function')
        args.push('--user', `${process.getuid()}:${process.getgid!()}`);
      for (const k of Object.keys(opts.env)) args.push('--env', k);
      // Same path inside as outside, from the real path (macOS's /var is a symlink, for one).
      for (const p of unique([...mounts.readWrite, opts.home]))
        args.push('--volume', `${fs.realpathSync(p)}:${p}`);
      for (const p of unique(mounts.readOnly))
        args.push('--volume', `${fs.realpathSync(p)}:${p}:ro`);
      args.push('--entrypoint', 'sleep', image, 'infinity');
      this.log(`starting container ${name} from ${image}`);
      await this.run(args, 120_000, { ...process.env, ...opts.env });
    }
    // The agent binaries mounted from the host are built for glibc, which Alpine images lack.
    const alpine = await exec(this.bin, ['exec', name, 'test', '-e', '/etc/alpine-release'], {
      check: false,
    });
    if (alpine.code === 0) {
      await this.remove(sessionId);
      throw new Error(
        `${image} is Alpine-based; the agent needs a glibc image (Debian or Ubuntu based)`,
      );
    }
    return { name, image, sandbox: this.sandbox(name, image, opts.home) };
  }

  /** A Sandbox that runs commands in the container with `docker exec`. */
  sandbox(name: string, image: string, home: string): Sandbox {
    const bin = this.bin;
    return {
      describe: `container ${name} (${image})`,
      wrap(command, args, opts) {
        const env: Record<string, string> = {};
        const flags: string[] = [];
        for (const [k, v] of Object.entries(opts.env)) {
          // The container has its own PATH and home; the host's would point at host paths.
          if (v === undefined || k === 'PATH' || k === 'HOME') continue;
          env[k] = v;
          // Name only: the value is read from docker's own environment, not the command line.
          flags.push('--env', k);
        }
        flags.push('--env', `HOME=${home}`);
        return {
          command: bin,
          args: [
            'exec',
            '-i',
            ...(opts.cwd ? ['--workdir', opts.cwd] : []),
            ...flags,
            name,
            command,
            ...args,
          ],
          env: {
            ...env,
            PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
            ...(process.env.DOCKER_CONFIG ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}),
          },
        };
      },
    };
  }

  async remove(sessionId: string): Promise<void> {
    await exec(this.bin, ['rm', '-f', SessionContainers.nameFor(sessionId)], {
      check: false,
      timeoutMs: 60_000,
    }).catch(() => undefined);
  }

  /** Remove containers whose sessions are no longer live (after a crash or a restart). */
  async sweep(keep: (sessionId: string) => boolean): Promise<void> {
    const r = await exec(
      this.bin,
      ['ps', '-a', '--filter', 'label=everlit.session', '--format', '{{.Label "everlit.session"}}'],
      { check: false, timeoutMs: 30_000 },
    ).catch(() => null);
    if (!r || r.code !== 0) return;
    for (const id of r.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)) {
      if (!keep(id)) await this.remove(id);
    }
  }

  private async run(args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<void> {
    const r = await exec(this.bin, args, { check: false, timeoutMs, ...(env ? { env } : {}) });
    if (r.code !== 0)
      throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' '));
  }
}

function unique(paths: string[]): string[] {
  return [...new Set(paths.filter((p) => p && fs.existsSync(p)).map((p) => path.resolve(p)))];
}
