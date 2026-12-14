import fs from 'node:fs';
import path from 'node:path';
import { exec, EverlitError, newId } from '@everlit/core';
import type { CreateSessionBody } from '@everlit/protocol';
import type { Session } from '@everlit/store';
import type { HostContext } from '../http/context.js';
import { createSession } from '../sessions/create.js';
import type { CarryIn } from '../runner/worktrees.js';

const MAX_CARRY_BYTES = 100 * 1024 * 1024;

/** Create a session from an API body, writing carry-in files next to its future worktree. */
export function createSessionFromBody(ctx: HostContext, body: CreateSessionBody): Session {
  const repo = ctx.store.repos.require(body.repo_id);
  const agent = body.agent ?? ctx.agents.defaultAgentId ?? 'claude';
  if (!ctx.agents.has(agent))
    throw new EverlitError('agent_unknown', `no agent named "${agent}" on this host`);
  const id = newId();
  let carry: CarryIn | undefined;
  if (body.carry_in) {
    const dir = path.join(ctx.worktrees.sessionDir(id), 'carry');
    fs.mkdirSync(dir, { recursive: true });
    let total = 0;
    const write = (name: string, b64: string | undefined) => {
      if (!b64) return undefined;
      const buf = Buffer.from(b64, 'base64');
      total += buf.length;
      if (total > MAX_CARRY_BYTES)
        throw new EverlitError('carry_in_too_large', 'carried-in changes are over 100 MB');
      const file = path.join(dir, name);
      fs.writeFileSync(file, buf);
      return file;
    };
    carry = {
      ...(body.carry_in.branch ? { branch: body.carry_in.branch } : {}),
      ...(body.carry_in.head_sha ? { head_sha: body.carry_in.head_sha } : {}),
    };
    const b = write('commits.bundle', body.carry_in.bundle_b64);
    const p = write('changes.patch', body.carry_in.patch_b64);
    const t = write('untracked.tar', body.carry_in.untracked_tar_b64);
    if (b) carry.bundle_path = b;
    if (p) carry.patch_path = p;
    if (t) carry.untracked_tar_path = t;
  }
  const startAfter = body.start_after ?? (body.tonight ? ctx.scheduler.tonight() : null);
  const session = createSession(
    ctx.store,
    {
      id,
      repoId: repo.id,
      prompt: body.prompt,
      origin: body.origin,
      ...(body.mode ? { mode: body.mode } : {}),
      agent,
      ...(body.budget_usd ? { budgetUsd: body.budget_usd } : {}),
      ...(body.max_turns ? { maxTurns: body.max_turns } : {}),
      startAfter,
      startBranch: body.start_branch ?? carry?.branch ?? null,
      baseSha: carry?.head_sha ?? null,
      carryInJson: carry ? JSON.stringify(carry) : null,
    },
    agent,
  );
  ctx.bus.emit('session_update', session);
  ctx.scheduler.kick();
  return session;
}

/** The session's changes against its base commit, from its worktree or (after cleanup) its branch. */
export async function sessionDiff(
  ctx: HostContext,
  s: Session,
): Promise<{ diff: string; files: { path: string; status: string }[] }> {
  if (!s.base_sha) return { diff: '', files: [] };
  if (s.worktree_path && fs.existsSync(s.worktree_path)) {
    const [diff, files] = await Promise.all([
      ctx.worktrees.diff(s.worktree_path, s.base_sha),
      ctx.worktrees.changedFiles(s.worktree_path, s.base_sha),
    ]);
    return { diff, files };
  }
  const repo = ctx.store.repos.require(s.repo_id);
  const r = await exec(
    'git',
    ['-c', 'core.quotepath=off', 'diff', '--no-color', s.base_sha, s.branch],
    {
      cwd: repo.clone_path,
      check: false,
    },
  );
  const n = await exec('git', ['diff', '--name-status', s.base_sha, s.branch], {
    cwd: repo.clone_path,
    check: false,
  });
  return {
    diff: r.code === 0 ? r.stdout : '',
    files: n.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [status, ...rest] = l.split('\t');
        return { status: status!, path: rest.at(-1)! };
      }),
  };
}
