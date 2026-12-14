import type { SessionView } from '@everlit/protocol';
import { SessionController } from '../controller.js';
import { findProject, matchRepo, packCarryIn } from '../git.js';
import { CliError, colors, out, type Io } from '../io.js';
import { ask } from '../lines.js';
import { connected } from '../net.js';
import { runPlainSession } from '../plain.js';
import { stateLabel } from '../render.js';
import type { ApiClient, RepoInfo } from '../api.js';

const OPEN_STATES = 'queued,starting,running,waiting,ready_for_review,failed';

export interface SessionOptions {
  new?: boolean;
  session?: string;
  prompt?: string;
  mode?: 'plan' | 'build';
  budget?: number;
  /** Do not carry in local changes (start from the remote branch). */
  clean?: boolean;
  /** Force the plain line interface even in a terminal. */
  plain?: boolean;
  /** Which agent runs a new session (default: the host's default). */
  agent?: string;
}

/** The repo for the current folder, importing it if the owner agrees. */
export async function repoForCwd(
  io: Io,
  api: ApiClient,
  offerImport = true,
): Promise<{ repo: RepoInfo; root: string }> {
  const project = await findProject(io.cwd);
  const repos = await api.repos();
  const repo = matchRepo(project, repos);
  if (repo) return { repo, root: project.root };
  if (!project.remote)
    throw new CliError(
      'This repository has no "origin" remote, so Everlit cannot tell which project it is.',
    );
  if (!offerImport)
    throw new CliError(`${project.remote} is not imported on the host. Run: everlit import`);
  const answer = await ask(
    io,
    `${project.remote} is not imported on the host yet. Import it now? [Y/n] `,
  );
  if (answer !== null && /^n/i.test(answer.trim()))
    throw new CliError('Not imported. Run everlit import when you are ready.');
  const r = await api.post<{ repo: RepoInfo }>('/v1/repos', { source: project.remote });
  out(io, `Imported ${r.repo.full_name}. Its environment is being prepared on the host.`);
  return { repo: r.repo, root: project.root };
}

/** Start a new session from where the owner is (branch, unpushed commits, changes). */
export async function startSession(
  io: Io,
  api: ApiClient,
  repo: RepoInfo,
  root: string,
  opts: SessionOptions,
): Promise<SessionView> {
  const c = colors(io);
  let prompt = opts.prompt;
  if (!prompt) {
    const line = await ask(io, c.bold('What should we work on? '));
    if (!line?.trim()) throw new CliError('A session needs a first message.');
    prompt = line.trim();
  }
  let carry: Awaited<ReturnType<typeof packCarryIn>> | undefined;
  if (!opts.clean) {
    carry = await packCarryIn(root);
    const s = carry.summary;
    const bits = [
      `on ${s.branch}`,
      s.unpushedCommits
        ? `${s.unpushedCommits} unpushed commit${s.unpushedCommits > 1 ? 's' : ''}`
        : '',
      s.changedFiles ? `${s.changedFiles} changed file${s.changedFiles > 1 ? 's' : ''}` : '',
      s.untrackedFiles ? `${s.untrackedFiles} new file${s.untrackedFiles > 1 ? 's' : ''}` : '',
    ].filter(Boolean);
    out(io, c.dim(`Carrying in: ${bits.join(', ')}`));
  }
  const r = await api.post<{ session: SessionView }>('/v1/sessions', {
    repo_id: repo.id,
    prompt,
    origin: 'cli',
    mode: opts.mode ?? 'plan',
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(opts.budget ? { budget_usd: opts.budget } : {}),
    ...(carry ? { carry_in: carry.body } : {}),
  });
  return r.session;
}

/** Pick an open session for this repo, or start a new one. */
async function pick(io: Io, sessions: SessionView[]): Promise<SessionView | 'new'> {
  const c = colors(io);
  out(io, c.bold('Sessions for this repo:'));
  sessions.forEach((s, i) =>
    out(
      io,
      `  ${i + 1}) ${s.name}  ${c.dim(stateLabel(s))}  ${c.dim(s.prompt.replace(/\s+/g, ' ').slice(0, 60))}`,
    ),
  );
  out(io, `  n) new session`);
  for (;;) {
    const a = await ask(io, 'Choose: ');
    if (a === null) throw new CliError('No choice made.');
    const t = a.trim().toLowerCase();
    if (t === 'n' || t === 'new') return 'new';
    const i = Number(t);
    if (Number.isInteger(i) && i >= 1 && i <= sessions.length) return sessions[i - 1]!;
    out(io, `Type a number from 1 to ${sessions.length}, or n.`);
  }
}

/** `everlit`: start or reattach a session for the repo in this folder. */
export async function sessionCommand(io: Io, opts: SessionOptions): Promise<void> {
  const { api, token } = await connected(io);
  let session: SessionView;
  if (opts.session) {
    session = await api.session(opts.session);
  } else {
    const { repo, root } = await repoForCwd(io, api);
    const open = opts.new ? [] : await api.sessions(`?repo_id=${repo.id}&state=${OPEN_STATES}`);
    const choice = open.length ? await pick(io, open) : 'new';
    session = choice === 'new' ? await startSession(io, api, repo, root, opts) : choice;
  }
  const ctl = new SessionController(api, token, session);
  const interactive = !opts.plain && !!io.stdout.isTTY && !!io.stdin.isTTY;
  if (interactive) {
    const { runTuiSession } = await import('../tui.js');
    await runTuiSession(ctl, io);
  } else {
    await runPlainSession(ctl, io);
  }
}
