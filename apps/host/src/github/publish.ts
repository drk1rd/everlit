import fs from 'node:fs';
import type { SessionEventBody } from '@everlit/core';
import type { Repo, Session, Store } from '@everlit/store';
import type { Logger } from '../logger.js';
import type { Worktrees } from '../runner/worktrees.js';
import type { GithubService } from './service.js';

export interface PublishDeps {
  store: Store;
  worktrees: Worktrees;
  github: GithubService;
  logger: Logger;
  record(sessionId: string, body: SessionEventBody): void;
}

/**
 * After a session's work is committed: push its branch and, for GitHub repos, open its draft
 * PR (or update the PR it already has). Non-GitHub repos get the branch pushed when the remote
 * accepts it.
 */
export async function publishSession(d: PublishDeps, session: Session, repo: Repo): Promise<void> {
  const s = d.store.sessions.require(session.id);
  if (!s.worktree_path || !fs.existsSync(s.worktree_path)) return;
  try {
    await d.worktrees.push(repo, s.worktree_path, s.branch);
  } catch (err) {
    const msg = (err as Error).message;
    d.logger.warn({ sessionId: s.id, err: msg }, 'push failed');
    d.record(s.id, {
      type: 'notice',
      level: 'warning',
      text: `Could not push ${s.branch}: ${msg.split('\n')[0]}`,
    });
    return;
  }
  if (!repo.installation_id) {
    d.record(s.id, { type: 'notice', level: 'info', text: `Pushed ${s.branch}.` });
    return;
  }
  const pr = await d.github.openOrUpdatePull(s, repo);
  const isNew = s.pr_number !== pr.number;
  const updated = d.store.sessions.update(s.id, { pr_number: pr.number, pr_url: pr.url });
  d.record(s.id, {
    type: 'notice',
    level: 'info',
    text: isNew
      ? `Pushed ${s.branch} and opened draft PR #${pr.number}: ${pr.url}`
      : `Pushed ${s.branch}; PR #${pr.number} updated.`,
  });
  void updated;
}
