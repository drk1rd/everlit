import fs from 'node:fs';
import path from 'node:path';
import { EverlitError } from '@everlit/core';
import type { Repo, Session } from '@everlit/store';
import { exec, type ExecResult } from './exec.js';

/** Carry-in files uploaded by the CLI and stored on the host (decision: see spec "carry-in"). */
export interface CarryIn {
  /** The laptop's branch and HEAD. */
  branch?: string;
  head_sha?: string;
  /** git bundle with commits not on the remote. */
  bundle_path?: string;
  /** `git diff --binary HEAD` output. */
  patch_path?: string;
  /** tar of untracked, non-ignored files. */
  untracked_tar_path?: string;
}

/** Supplies credentials for git commands that talk to the remote (installation tokens in P8). */
export type GitAuth = (repo: Repo) => Promise<Record<string, string>>;

const BOT = ['-c', 'user.name=Everlit', '-c', 'user.email=everlit@users.noreply.localhost'];

/**
 * Bare clone per repo at <data>/repos/<repo id>.git; one worktree per session at
 * <data>/sessions/<session id>/work on branch everlit/<session name>.
 */
export class Worktrees {
  /** Serializes operations on each repo's shared bare clone (clone, fetch, worktree add/remove). */
  private locks = new Map<string, Promise<unknown>>();

  constructor(
    readonly dataDir: string,
    private auth: GitAuth = async () => ({}),
  ) {}

  clonePathFor(repoId: string): string {
    return path.join(this.dataDir, 'repos', `${repoId}.git`);
  }

  sessionDir(sessionId: string): string {
    return path.join(this.dataDir, 'sessions', sessionId);
  }

  worktreePathFor(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), 'work');
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }

  setAuth(auth: GitAuth): void {
    this.auth = auth;
  }

  async git(
    args: string[],
    opts: { cwd?: string; env?: Record<string, string>; check?: boolean; input?: string } = {},
  ): Promise<ExecResult> {
    return exec('git', args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      check: opts.check,
      input: opts.input,
      timeoutMs: 10 * 60_000,
    });
  }

  /** The remote's default branch, read without cloning. */
  async remoteDefaultBranch(sourceUrl: string, env: Record<string, string> = {}): Promise<string> {
    const r = await this.git(['ls-remote', '--symref', sourceUrl, 'HEAD'], { env });
    const m = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(r.stdout);
    return m?.[1] ?? 'main';
  }

  /** Clone the repo bare if it is not cloned yet, then fetch. */
  ensureClone(repo: Repo): Promise<void> {
    return this.withLock(repo.id, () => this.ensureCloneUnlocked(repo));
  }

  private async ensureCloneUnlocked(repo: Repo): Promise<void> {
    const dir = repo.clone_path;
    const env = await this.auth(repo);
    if (!fs.existsSync(path.join(dir, 'HEAD'))) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await this.git(['clone', '--bare', '--quiet', repo.source_url, dir], { env });
      await this.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
        cwd: dir,
      });
      // Keep worktrees' objects safe from gc while sessions are alive.
      await this.git(['config', 'gc.worktreePruneExpire', 'never'], { cwd: dir });
    }
    await this.fetchUnlocked(repo);
  }

  fetch(repo: Repo): Promise<void> {
    return this.withLock(repo.id, () => this.fetchUnlocked(repo));
  }

  private async fetchUnlocked(repo: Repo): Promise<void> {
    const env = await this.auth(repo);
    await this.git(['fetch', '--quiet', '--prune', 'origin'], { cwd: repo.clone_path, env });
  }

  private async resolve(cwd: string, rev: string): Promise<string | null> {
    const r = await this.git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
      cwd,
      check: false,
    });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /**
   * Create the session's worktree and branch. Starts from the carry-in HEAD if given (applying
   * the bundle first if HEAD is not on the remote), otherwise from origin/<start branch>.
   * Then applies uncommitted changes and untracked files. Returns the path and base commit.
   */
  create(
    repo: Repo,
    session: Session,
    carry?: CarryIn,
  ): Promise<{ path: string; baseSha: string }> {
    return this.withLock(repo.id, () => this.createUnlocked(repo, session, carry));
  }

  private async createUnlocked(
    repo: Repo,
    session: Session,
    carry?: CarryIn,
  ): Promise<{ path: string; baseSha: string }> {
    await this.ensureCloneUnlocked(repo);
    const clone = repo.clone_path;
    const wt = this.worktreePathFor(session.id);

    if (carry?.bundle_path) {
      await this.git(['bundle', 'verify', '--quiet', carry.bundle_path], { cwd: clone });
      await this.git(
        ['fetch', '--quiet', carry.bundle_path, `+HEAD:refs/everlit/carry/${session.id}`],
        { cwd: clone },
      );
    }

    let base: string | null = null;
    if (carry?.head_sha) base = await this.resolve(clone, carry.head_sha);
    if (!base && session.base_sha) base = await this.resolve(clone, session.base_sha);
    if (!base) {
      const branch = session.start_branch ?? repo.default_branch;
      base =
        (await this.resolve(clone, `refs/remotes/origin/${branch}`)) ??
        (await this.resolve(clone, branch));
    }
    if (!base) {
      throw new EverlitError(
        'base_not_found',
        carry?.head_sha
          ? `commit ${carry.head_sha.slice(0, 12)} is not on the remote and no bundle was sent`
          : `branch ${session.start_branch ?? repo.default_branch} not found`,
      );
    }

    if (fs.existsSync(wt)) {
      // Left over from an earlier attempt: reuse if it is a worktree on our branch.
      const head = await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        cwd: wt,
        check: false,
      });
      if (head.code === 0 && head.stdout.trim() === session.branch)
        return { path: wt, baseSha: base };
      fs.rmSync(wt, { recursive: true, force: true });
      await this.git(['worktree', 'prune'], { cwd: clone });
    }
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    const branchExists = (await this.resolve(clone, `refs/heads/${session.branch}`)) !== null;
    await this.git(
      branchExists
        ? ['worktree', 'add', '--quiet', wt, session.branch]
        : ['worktree', 'add', '--quiet', '-b', session.branch, wt, base],
      { cwd: clone },
    );

    if (!branchExists) {
      if (carry?.patch_path && fs.statSync(carry.patch_path).size > 0) {
        await this.git(['apply', '--binary', '--whitespace=nowarn', carry.patch_path], { cwd: wt });
      }
      if (carry?.untracked_tar_path) await extractTarSafely(carry.untracked_tar_path, wt);
    }
    return { path: wt, baseSha: base };
  }

  /** Remove a session's worktree (the branch is kept: it may be pushed or under review). */
  remove(repo: Repo, sessionId: string): Promise<void> {
    return this.withLock(repo.id, () => this.removeUnlocked(repo, sessionId));
  }

  private async removeUnlocked(repo: Repo, sessionId: string): Promise<void> {
    const wt = this.worktreePathFor(sessionId);
    if (fs.existsSync(wt)) {
      await this.git(['worktree', 'remove', '--force', wt], { cwd: repo.clone_path, check: false });
    }
    fs.rmSync(this.sessionDir(sessionId), { recursive: true, force: true });
    await this.git(['worktree', 'prune'], { cwd: repo.clone_path, check: false });
    await this.git(['update-ref', '-d', `refs/everlit/carry/${sessionId}`], {
      cwd: repo.clone_path,
      check: false,
    });
  }

  /**
   * A detached worktree of the repo's default branch, reused across environment checks.
   * Ignored files (node_modules, .venv) are kept between runs so checks stay fast.
   */
  ensureScratch(repo: Repo, dir: string): Promise<string> {
    return this.withLock(repo.id, async () => {
      await this.ensureCloneUnlocked(repo);
      const ref = `refs/remotes/origin/${repo.default_branch}`;
      if (fs.existsSync(path.join(dir, '.git'))) {
        await this.git(['checkout', '--quiet', '--detach', '--force', ref], { cwd: dir });
        await this.git(['clean', '-fdq'], { cwd: dir });
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        await this.git(['worktree', 'prune'], { cwd: repo.clone_path });
        await this.git(['worktree', 'add', '--quiet', '--detach', dir, ref], {
          cwd: repo.clone_path,
        });
      }
      return dir;
    });
  }

  /**
   * Push a session branch to the remote. Only Everlit's own branches (everlit/...), never the
   * default branch; force-with-lease because the branch belongs to the session.
   */
  async push(repo: Repo, worktree: string, branch: string): Promise<void> {
    if (!branch.startsWith('everlit/') || branch === repo.default_branch) {
      throw new EverlitError(
        'push_refused',
        `Everlit only pushes its own everlit/ branches (not ${branch})`,
      );
    }
    const env = await this.auth(repo);
    await this.git(
      ['push', '--quiet', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`],
      { cwd: worktree, env },
    );
  }

  /** Commit everything in the worktree. Returns the new commit, or null if nothing changed. */
  async commitAll(worktree: string, message: string): Promise<string | null> {
    await this.git(['add', '-A'], { cwd: worktree });
    const status = await this.git(['diff', '--cached', '--quiet'], { cwd: worktree, check: false });
    if (status.code === 0) return null;
    await this.git([...BOT, 'commit', '--quiet', '--no-verify', '-F', '-'], {
      cwd: worktree,
      input: message,
    });
    return (await this.git(['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim();
  }

  /**
   * Unified diff of the worktree (committed and uncommitted, including new files) against the
   * session's base commit.
   */
  async diff(worktree: string, baseSha: string): Promise<string> {
    // Mark untracked files intent-to-add so they show up, without staging their content.
    await this.git(['add', '--intent-to-add', '--all'], { cwd: worktree, check: false });
    const r = await this.git(
      ['-c', 'core.quotepath=off', 'diff', '--no-color', '--find-renames', baseSha],
      {
        cwd: worktree,
      },
    );
    return r.stdout;
  }

  async changedFiles(
    worktree: string,
    baseSha: string,
  ): Promise<{ path: string; status: string }[]> {
    await this.git(['add', '--intent-to-add', '--all'], { cwd: worktree, check: false });
    const r = await this.git(
      ['-c', 'core.quotepath=off', 'diff', '--name-status', '--find-renames', baseSha],
      {
        cwd: worktree,
      },
    );
    return r.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [status, ...rest] = line.split('\t');
        return { status: status!, path: rest[rest.length - 1]! };
      });
  }

  async headSha(worktree: string): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim();
  }
}

/** Extract a tar into `dest`, refusing absolute paths, `..` and links that could escape. */
export async function extractTarSafely(tarPath: string, dest: string): Promise<void> {
  const list = await exec('tar', ['-tvf', tarPath]);
  for (const line of list.stdout.split('\n').filter(Boolean)) {
    if (/^[lh]/.test(line))
      throw new EverlitError('carry_in_rejected', 'untracked files archive contains links');
  }
  const names = await exec('tar', ['-tf', tarPath]);
  for (const name of names.stdout.split('\n').filter(Boolean)) {
    const normalized = path.posix.normalize(name);
    if (
      path.isAbsolute(name) ||
      normalized.startsWith('..') ||
      normalized.split('/').includes('..')
    ) {
      throw new EverlitError(
        'carry_in_rejected',
        `untracked files archive has an unsafe path: ${name}`,
      );
    }
    if (normalized === '.git' || normalized.startsWith('.git/')) {
      throw new EverlitError('carry_in_rejected', 'untracked files archive must not contain .git');
    }
  }
  await exec('tar', ['-xf', tarPath, '-C', dest, '--no-same-owner', '--no-same-permissions']);
}
