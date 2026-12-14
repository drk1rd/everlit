import fs from 'node:fs';
import path from 'node:path';
import { EverlitError, newId } from '@everlit/core';
import type { Repo } from '@everlit/store';
import type { HostContext } from '../http/context.js';

/** A readable name for a git URL or path: "owner/name" when it can tell, else the last part. */
export function nameFromSource(source: string): string {
  const cleaned = source.replace(/\/+$/, '').replace(/\.git$/, '');
  const m = /[:/]([^/:]+)\/([^/]+)$/.exec(cleaned);
  if (m && !fs.existsSync(source)) return `${m[1]}/${m[2]}`;
  return path.basename(cleaned);
}

/**
 * Import a repo from a local path or any git URL (GitHub App imports arrive in P8): clone it,
 * then prepare and check its environment in the background.
 */
export async function importRepo(
  ctx: HostContext,
  body: { source: string; full_name?: string; default_branch?: string },
): Promise<Repo> {
  const source = body.source;
  // owner/name: import through GitHub when it is connected.
  if (/^[\w.-]+\/[\w.-]+$/.test(source) && ctx.github.status().connected) {
    if (ctx.store.repos.byFullName(source))
      throw new EverlitError('already_imported', `${source} is already imported`, 409);
    const r = await ctx.github.resolve(source);
    const id = newId();
    const repo = ctx.store.repos.create({
      id,
      full_name: source,
      source_url: r.sourceUrl,
      default_branch: body.default_branch ?? r.defaultBranch,
      clone_path: ctx.worktrees.clonePathFor(id),
      installation_id: r.installationId,
    });
    try {
      await ctx.worktrees.ensureClone(repo);
    } catch (err) {
      ctx.store.repos.remove(repo.id);
      throw new EverlitError('clone_failed', `cloning ${source} failed: ${(err as Error).message}`);
    }
    void ctx.env
      .prepareRepo(repo)
      .catch((err) =>
        ctx.logger.error({ err, repoId: repo.id }, 'environment check failed to run'),
      );
    return repo;
  }
  const isLocal = path.isAbsolute(source) && fs.existsSync(source);
  const isUrl = /^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/.test(source);
  if (!isLocal && !isUrl) {
    if (/^[\w.-]+\/[\w.-]+$/.test(source)) {
      throw new EverlitError(
        'github_not_connected',
        'connect GitHub first to import owner/name repos, or give a git URL',
      );
    }
    throw new EverlitError('bad_source', 'give an absolute path on the host or a git URL');
  }
  const fullName = body.full_name ?? nameFromSource(source);
  if (ctx.store.repos.byFullName(fullName))
    throw new EverlitError('already_imported', `${fullName} is already imported`, 409);
  let defaultBranch = body.default_branch;
  try {
    defaultBranch ??= await ctx.worktrees.remoteDefaultBranch(source);
  } catch (err) {
    throw new EverlitError('clone_failed', `cannot read ${source}: ${(err as Error).message}`);
  }
  const id = newId();
  const repo = ctx.store.repos.create({
    id,
    full_name: fullName,
    source_url: source,
    default_branch: defaultBranch,
    clone_path: ctx.worktrees.clonePathFor(id),
  });
  try {
    await ctx.worktrees.ensureClone(repo);
  } catch (err) {
    ctx.store.repos.remove(repo.id);
    throw new EverlitError('clone_failed', `cloning ${source} failed: ${(err as Error).message}`);
  }
  void ctx.env
    .prepareRepo(repo)
    .catch((err) => ctx.logger.error({ err, repoId: repo.id }, 'environment check failed to run'));
  return repo;
}

/** Remove a repo: cancel its sessions, stop its services, delete its clone. */
export async function removeRepo(ctx: HostContext, repoId: string): Promise<void> {
  const repo = ctx.store.repos.require(repoId);
  for (const s of ctx.store.sessions.list({ repo_id: repoId })) {
    await ctx.runner.cancel(s.id, 'repo removed').catch(() => undefined);
  }
  await ctx.env.servicesDown(repoId).catch(() => undefined);
  ctx.store.repos.remove(repoId);
  fs.rmSync(repo.clone_path, { recursive: true, force: true });
  fs.rmSync(ctx.env.repoDir(repoId), { recursive: true, force: true });
}
