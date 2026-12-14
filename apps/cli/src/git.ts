import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from '@everlit/core';
import type { CarryInBody } from '@everlit/protocol';
import type { RepoInfo } from './api.js';
import { CliError } from './io.js';

const git = (cwd: string, args: string[], check = true) =>
  exec('git', args, { cwd, check, maxBuffer: 200 * 1024 * 1024 });

export interface Project {
  /** The repository's top-level directory on this laptop. */
  root: string;
  /** `git remote get-url origin`, or undefined if there is no origin. */
  remote: string | undefined;
}

export async function findProject(cwd: string): Promise<Project> {
  const top = await git(cwd, ['rev-parse', '--show-toplevel'], false);
  if (top.code !== 0) throw new CliError('Not in a git repository. cd into a project first.');
  const root = top.stdout.trim();
  const r = await git(root, ['remote', 'get-url', 'origin'], false);
  return { root, remote: r.code === 0 ? r.stdout.trim() : undefined };
}

/**
 * A comparable form of a git remote: host/owner/name for network URLs (so ssh and https forms
 * match), the real path for local repositories.
 */
export function normalizeRemote(url: string): string {
  const u = url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(u);
  if (scp) return `${scp[1]}/${scp[2]}`.toLowerCase();
  const m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(u);
  if (m) return `${m[1]}/${m[2]}`.toLowerCase();
  const local = u.replace(/^file:\/\//, '');
  try {
    return fs.realpathSync(local);
  } catch {
    return path.resolve(local);
  }
}

/** The imported repo this project belongs to, by its remote. */
export function matchRepo(project: Project, repos: RepoInfo[]): RepoInfo | undefined {
  if (!project.remote) return undefined;
  const want = normalizeRemote(project.remote);
  return (
    repos.find((r) => normalizeRemote(r.source_url) === want) ??
    repos.find((r) => want.endsWith(`/${r.full_name.toLowerCase()}`))
  );
}

export interface CarryInSummary {
  branch: string;
  head: string;
  unpushedCommits: number;
  changedFiles: number;
  untrackedFiles: number;
}

/**
 * Pack "where you are": the branch and HEAD, commits that are not on the remote (as a git
 * bundle), uncommitted changes to tracked files (`git diff --binary HEAD`) and untracked files
 * that are not ignored (a tar). The host rebuilds exactly this state in the session's worktree.
 */
export async function packCarryIn(
  root: string,
): Promise<{ body: CarryInBody; summary: CarryInSummary }> {
  const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  const headR = await git(root, ['rev-parse', 'HEAD'], false);
  if (headR.code !== 0)
    throw new CliError('This repository has no commits yet. Commit something first.');
  const head = headR.stdout.trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-carry-'));
  try {
    // Commits reachable from HEAD that no remote-tracking branch has.
    const hasRemotes =
      (await git(root, ['for-each-ref', '--count=1', 'refs/remotes/'])).stdout.trim() !== '';
    const countArgs = hasRemotes
      ? ['rev-list', '--count', 'HEAD', '--not', '--remotes']
      : ['rev-list', '--count', 'HEAD'];
    const unpushed = Number((await git(root, countArgs)).stdout.trim()) || 0;
    let bundle: Buffer | undefined;
    if (unpushed > 0) {
      const file = path.join(tmp, 'commits.bundle');
      await git(root, [
        'bundle',
        'create',
        file,
        'HEAD',
        ...(hasRemotes ? ['--not', '--remotes'] : []),
      ]);
      bundle = fs.readFileSync(file);
    }

    const patch = (
      await exec('git', ['diff', '--binary', 'HEAD'], { cwd: root, maxBuffer: 200 * 1024 * 1024 })
    ).stdout;
    const changed = (await git(root, ['diff', '--name-only', 'HEAD'])).stdout
      .split('\n')
      .filter(Boolean).length;

    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout
      .split('\0')
      .filter(Boolean);
    let tar: Buffer | undefined;
    if (untracked.length) {
      const list = path.join(tmp, 'untracked.list');
      // NUL-separated so file names with newlines survive.
      fs.writeFileSync(list, untracked.join('\0'));
      const file = path.join(tmp, 'untracked.tar');
      await exec('tar', ['-cf', file, '--null', '-T', list], { cwd: root });
      tar = fs.readFileSync(file);
    }

    const body: CarryInBody = {
      branch,
      head_sha: head,
      ...(bundle ? { bundle_b64: bundle.toString('base64') } : {}),
      ...(patch ? { patch_b64: Buffer.from(patch).toString('base64') } : {}),
      ...(tar ? { untracked_tar_b64: tar.toString('base64') } : {}),
    };
    return {
      body,
      summary: {
        branch,
        head,
        unpushedCommits: unpushed,
        changedFiles: changed,
        untrackedFiles: untracked.length,
      },
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
