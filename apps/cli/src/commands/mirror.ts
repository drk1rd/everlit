import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from '@everlit/core';
import { mirrorFolder, Mutagen } from '@everlit/hands';
import type { SessionView } from '@everlit/protocol';
import type { ApiClient } from '../api.js';
import { findProject } from '../git.js';
import { CliError, colors, out, type Io } from '../io.js';
import { ask } from '../lines.js';
import { connected } from '../net.js';
import { stateLabel } from '../render.js';
import { repoForCwd } from './session.js';

const MUTAGEN_HELP =
  'The live mirror uses Mutagen. Install it (macOS: brew install mutagen-io/mutagen/mutagen; others: https://mutagen.io/documentation/introduction/installation) and try again.';

/** The session named, or the open one for this repo (asking if there are several). */
async function chooseSession(
  io: Io,
  api: ApiClient,
  idOrName: string | undefined,
  states: string,
): Promise<SessionView> {
  if (idOrName) return api.session(idOrName);
  const { repo } = await repoForCwd(io, api, false);
  const list = await api.sessions(`?repo_id=${repo.id}&state=${states}`);
  if (!list.length)
    throw new CliError('No sessions for this repo. Name one: everlit pull <session>.');
  if (list.length === 1) return list[0]!;
  out(io, 'Which session?');
  list.forEach((s, i) =>
    out(
      io,
      `  ${i + 1}) ${s.name}  ${stateLabel(s)}  ${s.prompt.replace(/\s+/g, ' ').slice(0, 50)}`,
    ),
  );
  for (;;) {
    const a = await ask(io, 'Choose: ');
    if (a === null) throw new CliError('No choice made.');
    const i = Number(a.trim());
    if (Number.isInteger(i) && i >= 1 && i <= list.length) return list[i - 1]!;
  }
}

/** `everlit pull [session]`: check out the session's branch in this clone, with every change. */
export async function pullCommand(
  io: Io,
  idOrName: string | undefined,
  opts: { force?: boolean },
): Promise<void> {
  const c = colors(io);
  const { api, token, hostUrl } = await connected(io);
  const project = await findProject(io.cwd);
  const s = await chooseSession(
    io,
    api,
    idOrName,
    'starting,running,waiting,ready_for_review,failed,merged,closed',
  );
  const git = (args: string[], check = true) => exec('git', args, { cwd: project.root, check });

  const dirty = (await git(['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
  if (dirty && !opts.force) {
    throw new CliError(
      'This clone has uncommitted changes. Commit or stash them first (or pass --force to switch anyway).',
    );
  }
  const head = (await git(['rev-parse', 'HEAD'], false)).stdout.trim();
  const url = new URL(`/v1/sessions/${s.id}/bundle`, hostUrl);
  if (/^[0-9a-f]{40,64}$/.test(head)) url.searchParams.set('have', head);
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const msg = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error
      ?.message;
    throw new CliError(msg ?? `the host could not bundle ${s.branch} (HTTP ${res.status})`);
  }
  const sha = res.headers.get('x-everlit-head') ?? '';
  const snapshot = res.headers.get('x-everlit-snapshot') === '1';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-pull-'));
  try {
    const file = path.join(tmp, 'session.bundle');
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    await git([
      'fetch',
      '--quiet',
      file,
      `+refs/everlit/pull/${s.id}:refs/remotes/everlit-sessions/${s.name}`,
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  await git([
    'checkout',
    '--quiet',
    ...(opts.force ? ['--force'] : []),
    '-B',
    s.branch,
    `refs/remotes/everlit-sessions/${s.name}`,
  ]);
  out(io, c.green(`On ${s.branch} at ${sha.slice(0, 10)}.`));
  if (snapshot) {
    out(
      io,
      c.yellow(
        'The newest commit is a snapshot of work the agent has not committed yet; pull again later for the final version.',
      ),
    );
  }
}

function openEditor(io: Io, folder: string): boolean {
  const editor = io.env.EVERLIT_EDITOR ?? io.env.VISUAL ?? io.env.EDITOR;
  const candidates = editor ? [editor] : ['code', 'cursor', 'zed'];
  for (const cmd of candidates) {
    try {
      const [bin, ...args] = cmd.split(/\s+/);
      const child = spawn(bin!, [...args, folder], { detached: true, stdio: 'ignore' });
      child.on('error', () => undefined);
      child.unref();
      return true;
    } catch {
      // try the next one
    }
  }
  return false;
}

/** `everlit open [session]`: a live two-way mirror of the session's files, opened in the editor. */
export async function openCommand(
  io: Io,
  idOrName: string | undefined,
  opts: { open?: boolean },
): Promise<void> {
  const c = colors(io);
  const mutagen = new Mutagen(io.env.EVERLIT_MUTAGEN ?? 'mutagen');
  if (!(await mutagen.version())) throw new CliError(MUTAGEN_HELP);
  const { api } = await connected(io);
  const s = await chooseSession(
    io,
    api,
    idOrName,
    'starting,running,waiting,ready_for_review,failed',
  );
  const info = await api.get<{
    session_id: string;
    name: string;
    repo: string;
    path: string;
    ssh: string | null;
    ignores: string[];
  }>(`/v1/sessions/${s.id}/mirror`);
  const local = mirrorFolder(io.env.EVERLIT_MIRROR_HOME ?? io.home, info.repo, s.name);
  const existing = (await mutagen.list()).find((m) => m.sessionId === info.session_id);
  if (!existing) {
    out(io, c.dim(`Mirroring ${s.name} into ${local}…`));
    await mutagen.create({
      name: info.name,
      sessionId: info.session_id,
      local,
      remote: info.ssh ? `${info.ssh}:${info.path}` : info.path,
      ignores: info.ignores,
    });
    await mutagen.flush(info.name);
  }
  out(
    io,
    `${s.name} is mirrored at ${local}. Edits on either side sync both ways; .git stays on the host.`,
  );
  if (opts.open !== false && !openEditor(io, local))
    out(io, c.dim('Open that folder in your editor.'));
}
