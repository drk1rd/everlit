import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EverlitError, exec } from '@everlit/core';
import type { Repo, Session } from '@everlit/store';

const BOT_ENV = {
  GIT_AUTHOR_NAME: 'Everlit',
  GIT_AUTHOR_EMAIL: 'everlit@users.noreply.localhost',
  GIT_COMMITTER_NAME: 'Everlit',
  GIT_COMMITTER_EMAIL: 'everlit@users.noreply.localhost',
};

export interface BranchBundle {
  file: string;
  head: string;
  /** True when the head is a snapshot of uncommitted work, not a commit on the branch. */
  snapshot: boolean;
  cleanup(): void;
}

const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  exec('git', args, { cwd, env: { ...process.env, ...env }, maxBuffer: 500 * 1024 * 1024 });

/**
 * A git bundle of a session's branch for `everlit pull`. If the worktree has changes the agent
 * has not committed yet, the bundle's head is a snapshot commit on top of the branch, made with
 * a temporary index so the session's own branch and index are untouched. `have` (a commit the
 * laptop already has) keeps the bundle small.
 */
export async function bundleSession(repo: Repo, s: Session, have?: string): Promise<BranchBundle> {
  const clone = repo.clone_path;
  let head: string;
  let snapshot = false;
  if (s.worktree_path && fs.existsSync(s.worktree_path)) {
    const wt = s.worktree_path;
    head = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    const tmpIndex = path.join(os.tmpdir(), `everlit-index-${s.id}-${Date.now()}`);
    try {
      const env = { GIT_INDEX_FILE: tmpIndex };
      await git(wt, ['read-tree', 'HEAD'], env);
      await git(wt, ['add', '-A'], env);
      const tree = (await git(wt, ['write-tree'], env)).stdout.trim();
      const headTree = (await git(wt, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
      if (tree !== headTree) {
        const r = await exec('git', ['commit-tree', tree, '-p', head, '-F', '-'], {
          cwd: wt,
          env: { ...process.env, ...BOT_ENV },
          input: `Everlit: work in progress in ${s.name} (not committed yet)\n`,
        });
        head = r.stdout.trim();
        snapshot = true;
      }
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
  } else {
    const r = await exec(
      'git',
      ['rev-parse', '--verify', '--quiet', `refs/heads/${s.branch}^{commit}`],
      { cwd: clone, check: false },
    );
    if (r.code !== 0)
      throw new EverlitError('branch_gone', `${s.branch} no longer exists on the host`, 404);
    head = r.stdout.trim();
  }

  // Bundles name refs, so point a temporary ref at the head.
  const ref = `refs/everlit/pull/${s.id}`;
  await git(clone, ['update-ref', ref, head]);
  const file = path.join(os.tmpdir(), `everlit-${s.id}-${Date.now()}.bundle`);
  try {
    const known =
      have &&
      (await exec('git', ['cat-file', '-e', `${have}^{commit}`], { cwd: clone, check: false }))
        .code === 0;
    const isAncestor =
      known &&
      (
        await exec('git', ['merge-base', '--is-ancestor', have!, head], {
          cwd: clone,
          check: false,
        })
      ).code === 0;
    if (isAncestor && have === head) {
      // Nothing new: still send the ref so the laptop can check it out.
      await git(clone, ['bundle', 'create', file, ref]);
    } else {
      await git(clone, ['bundle', 'create', file, ref, ...(isAncestor ? ['--not', have!] : [])]);
    }
  } finally {
    await exec('git', ['update-ref', '-d', ref], { cwd: clone, check: false });
  }
  return { file, head, snapshot, cleanup: () => fs.rmSync(file, { force: true }) };
}
