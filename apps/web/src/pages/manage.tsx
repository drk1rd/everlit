import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
  del,
  get,
  patch,
  post,
  put,
  type ApprovalView,
  type Device,
  type Repo,
  type Report,
  type SessionView,
} from '../lib/api';
import {
  ago,
  Button,
  Card,
  cx,
  Empty,
  ErrorNote,
  Field,
  Input,
  PageTitle,
  Section,
  Select,
  SessionRow,
  Textarea,
} from '../ui/kit';
import { GithubRepoList, type GithubStatus } from './github';

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/** Inline editor for a session that has not started yet. */
function QueueEdit({ s, onDone }: { s: SessionView; onDone: () => void }) {
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState(s.prompt);
  const [budget, setBudget] = useState(String(s.budget_usd));
  const [turns, setTurns] = useState(String(s.max_turns));
  const [mode, setMode] = useState(s.mode);
  const [start, setStart] = useState<'keep' | 'now' | 'tonight'>('keep');
  const save = useMutation({
    mutationFn: () =>
      patch(`/v1/sessions/${s.id}`, {
        prompt,
        mode,
        budget_usd: Number(budget),
        max_turns: Number(turns),
        ...(start === 'keep' ? {} : { start }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['queue'] });
      onDone();
    },
  });
  return (
    <form
      className="space-y-3 border-b border-neutral-800 bg-black px-3 py-3 last:border-0"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Field label="Prompt">
        <Textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </Field>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Field label="Budget (USD)">
          <Input
            type="number"
            min="0.1"
            step="0.1"
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
          />
        </Field>
        <Field label="Max turns">
          <Input
            type="number"
            min="1"
            step="1"
            value={turns}
            onChange={(e) => setTurns(e.target.value)}
          />
        </Field>
        <Field label="Starts in">
          <Select value={mode} onChange={(e) => setMode(e.target.value as SessionView['mode'])}>
            <option value="plan">Plan mode</option>
            <option value="build">Build mode</option>
          </Select>
        </Field>
        <Field label="Start">
          <Select
            value={start}
            onChange={(e) => setStart(e.target.value as 'keep' | 'now' | 'tonight')}
          >
            <option value="keep">{s.start_after ? 'As scheduled' : 'Next free slot'}</option>
            <option value="now">Next free slot</option>
            <option value="tonight">Tonight</option>
          </Select>
        </Field>
      </div>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={save.isPending || !prompt.trim()}>
          Save
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={onDone}>
          Cancel
        </Button>
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}

export function QueuePage() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['queue'],
    queryFn: () => get<{ sessions: SessionView[] }>('/v1/queue'),
  });
  const reorder = useMutation({
    mutationFn: (order: string[]) => patch('/v1/queue', { order }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['queue'] }),
  });
  const act = useMutation({
    mutationFn: ({ id, path }: { id: string; path: string }) => post(`/v1/sessions/${id}/${path}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ['queue'] }),
  });
  const list = q.data?.sessions ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const move = (i: number, d: -1 | 1) => {
    const ids = list.map((s) => s.id);
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    reorder.mutate(ids);
  };
  return (
    <div className="space-y-4">
      <PageTitle>Queue</PageTitle>
      {list.length === 0 ? (
        <Empty>Nothing is waiting to start.</Empty>
      ) : (
        <Card>
          {list.map((s, i) =>
            editing === s.id ? (
              <QueueEdit key={s.id} s={s} onDone={() => setEditing(null)} />
            ) : (
              <div
                key={s.id}
                className="flex items-center gap-2 border-b border-neutral-800 px-3 py-3 last:border-0"
              >
                <div className="flex flex-col">
                  <button
                    aria-label={`Move ${s.name} up`}
                    onClick={() => move(i, -1)}
                    disabled={i === 0}
                    className="px-1 text-neutral-400 disabled:opacity-30"
                  >
                    ▲
                  </button>
                  <button
                    aria-label={`Move ${s.name} down`}
                    onClick={() => move(i, 1)}
                    disabled={i === list.length - 1}
                    className="px-1 text-neutral-400 disabled:opacity-30"
                  >
                    ▼
                  </button>
                </div>
                <Link to="/sessions/$id" params={{ id: s.id }} className="min-w-0 flex-1">
                  <div className="truncate font-medium text-neutral-100">{s.name}</div>
                  <div className="truncate text-sm text-neutral-400">{s.prompt}</div>
                  <div className="text-xs text-neutral-500">
                    {s.start_after ? `starts ${ago(s.start_after)}` : 'next free slot'} ·{' '}
                    {s.repo_full_name}
                  </div>
                </Link>
                <div className="flex shrink-0 flex-col gap-1 sm:flex-row">
                  <Button size="sm" onClick={() => act.mutate({ id: s.id, path: 'run-now' })}>
                    Run now
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(s.id)}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => act.mutate({ id: s.id, path: 'cancel' })}
                  >
                    Remove
                  </Button>
                </div>
              </div>
            ),
          )}
        </Card>
      )}
      <ErrorNote error={reorder.error ?? act.error} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Repos
// ---------------------------------------------------------------------------

function EnvBadge({ status }: { status?: string | undefined }) {
  const t: Record<string, string> = {
    ready: 'text-neutral-300',
    failed: 'font-semibold text-white',
    preparing: 'text-neutral-400',
    pending: 'text-neutral-400',
  };
  return (
    <span className={cx('text-xs', t[status ?? ''] ?? 'text-neutral-500')}>
      {status ? `Environment ${status}` : 'No environment yet'}
    </span>
  );
}

export function ReposPage() {
  const qc = useQueryClient();
  const repos = useQuery({
    queryKey: ['repos'],
    queryFn: () => get<{ repos: Repo[] }>('/v1/repos'),
    refetchInterval: 5000,
  });
  const [source, setSource] = useState('');
  const imp = useMutation({
    mutationFn: () => post<{ repo: Repo }>('/v1/repos', { source }),
    onSuccess: () => {
      setSource('');
      void qc.invalidateQueries({ queryKey: ['repos'] });
    },
  });
  return (
    <div className="space-y-6">
      <PageTitle>Repos</PageTitle>
      <form
        className="flex flex-col gap-2 sm:flex-row"
        onSubmit={(e) => {
          e.preventDefault();
          imp.mutate();
        }}
      >
        <Input
          aria-label="Repo to import"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder="https://github.com/you/shop.git or /path/on/host"
        />
        <Button type="submit" variant="primary" disabled={!source.trim() || imp.isPending}>
          {imp.isPending ? 'Importing…' : 'Import'}
        </Button>
      </form>
      <ErrorNote error={imp.error} />
      {new URLSearchParams(location.search).get('github') === '1' && (
        <p className="border border-neutral-700 px-3 py-2 text-sm text-neutral-200">
          GitHub is connected. Import repos from the list below.
        </p>
      )}
      <Section
        title="From GitHub"
        action={
          <Link to="/settings" className="text-xs text-neutral-400 hover:text-neutral-200">
            GitHub settings
          </Link>
        }
      >
        <GithubRepoList />
        <GithubHint />
      </Section>
      {repos.data?.repos.length ? (
        <Card>
          {repos.data.repos.map((r) => (
            <Link
              key={r.id}
              to="/repos/$id"
              params={{ id: r.id }}
              className="flex items-center justify-between gap-3 border-b border-neutral-800 px-3 py-3 last:border-0 hover:bg-neutral-800/40"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-neutral-100">{r.full_name}</div>
                <div className="truncate text-xs text-neutral-500">{r.source_url}</div>
              </div>
              <EnvBadge status={r.environment?.status} />
            </Link>
          ))}
        </Card>
      ) : (
        <Empty>No repos imported yet.</Empty>
      )}
    </div>
  );
}

interface EnvResponse {
  environment: {
    env_yaml: string;
    source: string;
    status: string;
    last_check_at: string | null;
  } | null;
  secrets: { name: string; updated_at: string }[];
  log?: string;
}

export function RepoPage() {
  const { id } = useParams({ from: '/shell/repos/$id' });
  const qc = useQueryClient();
  const nav = useNavigate();
  const repo = useQuery({
    queryKey: ['repo', id],
    queryFn: () => get<{ repo: Repo }>(`/v1/repos/${id}`),
    refetchInterval: 4000,
  });
  const [showLog, setShowLog] = useState(false);
  const env = useQuery({
    queryKey: ['env', id, showLog],
    queryFn: () => get<EnvResponse>(`/v1/repos/${id}/env${showLog ? '?log=1' : ''}`),
    refetchInterval: 4000,
  });
  const sessions = useQuery({
    queryKey: ['sessions', 'repo', id],
    queryFn: () => get<{ sessions: SessionView[] }>(`/v1/sessions?repo_id=${id}&limit=20`),
  });
  const [envYaml, setEnvYaml] = useState<string | null>(null);
  const [memory, setMemory] = useState<string | null>(null);
  const [policy, setPolicy] = useState<string | null>(null);
  const [secretName, setSecretName] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const invalidate = () =>
    qc
      .invalidateQueries({ queryKey: ['env', id] })
      .then(() => qc.invalidateQueries({ queryKey: ['repo', id] }));

  useEffect(() => {
    if (envYaml === null && env.data?.environment) setEnvYaml(env.data.environment.env_yaml);
  }, [env.data, envYaml]);
  useEffect(() => {
    if (repo.data && memory === null) setMemory(repo.data.repo.memory_md);
    if (repo.data && policy === null) setPolicy(repo.data.repo.policy_yaml ?? '');
  }, [repo.data, memory, policy]);

  const saveEnv = useMutation({
    mutationFn: () => put(`/v1/repos/${id}/env`, { env_yaml: envYaml ?? '' }),
    onSuccess: invalidate,
  });
  const check = useMutation({
    mutationFn: () => post(`/v1/repos/${id}/env/check`),
    onSuccess: invalidate,
  });
  const fix = useMutation({
    mutationFn: () => post<{ session: SessionView }>(`/v1/repos/${id}/env/fix`),
    onSuccess: (r) => nav({ to: '/sessions/$id', params: { id: r.session.id } }),
  });
  const saveRepo = useMutation({
    mutationFn: () =>
      patch(`/v1/repos/${id}`, {
        memory_md: memory ?? '',
        policy_yaml: policy?.trim() ? policy : null,
      }),
    onSuccess: invalidate,
  });
  const setSecret = useMutation({
    mutationFn: () =>
      put(`/v1/repos/${id}/secrets/${encodeURIComponent(secretName)}`, { value: secretValue }),
    onSuccess: () => {
      setSecretName('');
      setSecretValue('');
      void invalidate();
    },
  });
  const removeSecret = useMutation({
    mutationFn: (name: string) => del(`/v1/repos/${id}/secrets/${encodeURIComponent(name)}`),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    mutationFn: () => del(`/v1/repos/${id}`),
    onSuccess: () => nav({ to: '/repos' }),
  });

  if (!repo.data) return <ErrorNote error={repo.error} />;
  const r = repo.data.repo;
  const e = env.data?.environment;
  return (
    <div className="space-y-6">
      <PageTitle
        action={
          <Link
            to="/sessions/new"
            className="rounded-sm border border-white bg-white px-3.5 py-2 text-sm font-medium text-black hover:bg-neutral-200"
          >
            New session
          </Link>
        }
      >
        {r.full_name}
      </PageTitle>
      <p className="text-sm text-neutral-400">
        Default branch <span className="font-mono">{r.default_branch}</span> · imported{' '}
        {ago(r.imported_at)}
      </p>

      <Section
        title="Environment"
        action={
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => check.mutate()}
              disabled={check.isPending || e?.status === 'preparing'}
            >
              Rerun check
            </Button>
            {e?.status === 'failed' && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => fix.mutate()}
                disabled={fix.isPending}
              >
                Fix with agent
              </Button>
            )}
          </div>
        }
      >
        <Card className="space-y-3 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <EnvBadge status={e?.status} />
            <span className="text-xs text-neutral-500">
              {e ? `from ${e.source}` : ''}{' '}
              {e?.last_check_at ? `· checked ${ago(e.last_check_at)}` : ''}
            </span>
          </div>
          <Textarea
            aria-label="env.yaml"
            rows={10}
            value={envYaml ?? ''}
            onChange={(ev) => setEnvYaml(ev.target.value)}
            className="font-mono text-[13px]"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => saveEnv.mutate()} disabled={saveEnv.isPending}>
              Save env.yaml
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setShowLog((s) => !s)}>
              {showLog ? 'Hide log' : 'Show log'}
            </Button>
          </div>
          <ErrorNote error={saveEnv.error ?? check.error ?? fix.error} />
          {showLog && (
            <pre className="max-h-96 overflow-auto rounded-sm bg-neutral-950 p-3 font-mono text-xs whitespace-pre-wrap text-neutral-300">
              {env.data?.log ?? 'No log yet.'}
            </pre>
          )}
        </Card>
      </Section>

      <Section title="Secrets">
        <Card className="space-y-3 p-3.5">
          <p className="text-xs text-neutral-500">
            Values are write-only: they go to the agent's commands for this repo and never come back
            to this page.
          </p>
          {env.data?.secrets.length ? (
            <ul className="space-y-1">
              {env.data.secrets.map((s) => (
                <li key={s.name} className="flex items-center justify-between gap-2 text-sm">
                  <span className="font-mono text-neutral-200">{s.name}</span>
                  <span className="flex items-center gap-2 text-xs text-neutral-500">
                    set {ago(s.updated_at)}
                    <Button size="sm" variant="ghost" onClick={() => removeSecret.mutate(s.name)}>
                      Remove
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(ev) => {
              ev.preventDefault();
              setSecret.mutate();
            }}
          >
            <Input
              aria-label="Secret name"
              value={secretName}
              onChange={(ev) => setSecretName(ev.target.value.toUpperCase())}
              placeholder="STRIPE_TEST_KEY"
              className="font-mono"
            />
            <Input
              aria-label="Secret value"
              type="password"
              value={secretValue}
              onChange={(ev) => setSecretValue(ev.target.value)}
              placeholder="value"
              autoComplete="off"
            />
            <Button type="submit" disabled={!secretName || !secretValue || setSecret.isPending}>
              Save
            </Button>
          </form>
          <ErrorNote error={setSecret.error} />
        </Card>
      </Section>

      <Section title="Memory and policy">
        <Card className="space-y-3 p-3.5">
          <Field label="Project memory" hint="Lessons from sessions; every new session reads this.">
            <Textarea rows={6} value={memory ?? ''} onChange={(ev) => setMemory(ev.target.value)} />
          </Field>
          <Field
            label="Policy (YAML)"
            hint="allow / ask / deny tool rules. Empty uses the built-in default."
          >
            <Textarea
              rows={6}
              value={policy ?? ''}
              onChange={(ev) => setPolicy(ev.target.value)}
              className="font-mono text-[13px]"
              placeholder={
                'allow: [Read, Edit, "Bash(npm test*)"]\nask: ["Bash(*)"]\ndeny: ["Bash(git push*)"]'
              }
            />
          </Field>
          <Button size="sm" onClick={() => saveRepo.mutate()} disabled={saveRepo.isPending}>
            Save
          </Button>
          <ErrorNote error={saveRepo.error} />
        </Card>
      </Section>

      <Section title="Sessions">
        {sessions.data?.sessions.length ? (
          <Card>
            {sessions.data.sessions.map((s) => (
              <SessionRow key={s.id} s={s} />
            ))}
          </Card>
        ) : (
          <Empty>No sessions yet.</Empty>
        )}
      </Section>

      <Button
        variant="danger"
        size="sm"
        onClick={() =>
          confirm(`Remove ${r.full_name} from Everlit? Its sessions are cancelled.`) &&
          remove.mutate()
        }
      >
        Remove repo
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export function ApprovalsPage() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['approvals'],
    queryFn: () => get<{ approvals: ApprovalView[] }>('/v1/approvals'),
  });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const decide = useMutation({
    mutationFn: ({ ids, decision }: { ids: string[]; decision: 'approved' | 'denied' }) =>
      post('/v1/approvals', { ids, decision }),
    onSuccess: () => {
      setPicked(new Set());
      void qc.invalidateQueries({ queryKey: ['approvals'] });
    },
  });
  const list = q.data?.approvals ?? [];
  const ids = picked.size ? [...picked] : list.map((a) => a.id);
  return (
    <div className="space-y-4">
      <PageTitle>Approvals</PageTitle>
      {list.length === 0 ? (
        <Empty>No approvals waiting.</Empty>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              onClick={() => decide.mutate({ ids, decision: 'approved' })}
              disabled={decide.isPending}
            >
              Approve {picked.size ? picked.size : 'all'}
            </Button>
            <Button
              variant="danger"
              onClick={() => decide.mutate({ ids, decision: 'denied' })}
              disabled={decide.isPending}
            >
              Deny {picked.size ? picked.size : 'all'}
            </Button>
          </div>
          <Card>
            {list.map((a) => {
              const input = (a.input ?? {}) as Record<string, unknown>;
              const detail = String(
                input.command ?? input.file_path ?? input.path ?? JSON.stringify(a.input),
              );
              return (
                <label
                  key={a.id}
                  className="flex items-start gap-3 border-b border-neutral-800 px-3 py-3 last:border-0"
                >
                  <input
                    type="checkbox"
                    className="mt-1 accent-white"
                    checked={picked.has(a.id)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(a.id);
                      else next.delete(a.id);
                      setPicked(next);
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-neutral-100">
                      {a.tool_name.replace(/^mcp__hands__/, 'laptop: ')}
                    </div>
                    <pre className="mt-1 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-neutral-400">
                      {detail}
                    </pre>
                    <Link
                      to="/sessions/$id"
                      params={{ id: a.session_id }}
                      className="text-xs text-white underline underline-offset-2 hover:text-neutral-300"
                    >
                      Open session · {ago(a.requested_at)}
                    </Link>
                  </div>
                </label>
              );
            })}
          </Card>
          <ErrorNote error={decide.error} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export function ReportsPage() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['reports'],
    queryFn: () => get<{ reports: Report[] }>('/v1/reports'),
  });
  const send = useMutation({
    mutationFn: () => post('/v1/reports/send'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['reports'] }),
  });
  return (
    <div className="space-y-4">
      <PageTitle
        action={
          <Button onClick={() => send.mutate()} disabled={send.isPending}>
            {send.isPending ? 'Sending…' : 'Send one now'}
          </Button>
        }
      >
        Reports
      </PageTitle>
      <ErrorNote error={send.error} />
      {q.data?.reports.length ? (
        q.data.reports.map((r) => (
          <Card key={r.id} className="space-y-2 p-4">
            <div className="text-xs text-neutral-500">
              {new Date(r.period_start).toLocaleString()} –{' '}
              {new Date(r.period_end).toLocaleString()}
            </div>
            <ReportBody md={r.body_md} />
          </Card>
        ))
      ) : (
        <Empty>No reports yet. The first one arrives at the report time set in Settings.</Empty>
      )}
    </div>
  );
}

/** Report markdown: headings, list items and links, nothing else. */
export function ReportBody({ md }: { md: string }) {
  const inline = (text: string) =>
    text.split(/(\[[^\]]+\]\([^)]+\))/g).map((part, i) => {
      const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      if (!m) return <span key={i}>{part}</span>;
      const href = m[2]!;
      const internal = href.startsWith(location.origin);
      return (
        <a
          key={i}
          href={internal ? href.slice(location.origin.length) : href}
          target={internal ? undefined : '_blank'}
          rel="noreferrer"
          className="text-white underline underline-offset-2 hover:text-neutral-300"
        >
          {m[1]}
        </a>
      );
    });
  return (
    <div className="space-y-1.5 text-sm text-neutral-200">
      {md.split('\n').map((l, i) => {
        if (l.startsWith('# '))
          return (
            <h3 key={i} className="text-base font-semibold text-neutral-50">
              {l.slice(2)}
            </h3>
          );
        if (l.startsWith('## '))
          return (
            <h4
              key={i}
              className="pt-2 text-xs font-semibold tracking-wide text-neutral-400 uppercase"
            >
              {l.slice(3)}
            </h4>
          );
        if (l.startsWith('- '))
          return (
            <p key={i} className="pl-3 break-words">
              • {inline(l.slice(2))}
            </p>
          );
        return l.trim() ? (
          <p key={i} className="break-words">
            {inline(l)}
          </p>
        ) : null;
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

export function DevicesPage() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['devices'],
    queryFn: () => get<{ devices: Device[] }>('/v1/devices'),
  });
  const me = useQuery({ queryKey: ['me'], queryFn: () => get<{ device_id: string }>('/v1/me') });
  const [code, setCode] = useState<{ code: string; login_code: string; expiresAt: string } | null>(
    null,
  );
  const pair = useMutation({
    mutationFn: () =>
      post<{ code: string; login_code: string; expiresAt: string }>('/v1/devices/pairing-codes', {
        kind: 'laptop',
      }),
    onSuccess: setCode,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => del(`/v1/devices/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['devices'] }),
  });
  // The installer comes from the project site, which installs the latest GitHub release.
  const command = code
    ? `curl -fsSL https://everlit.drk1rd.com/cli.sh | sh && everlit login ${code.login_code}`
    : '';
  return (
    <div className="space-y-6">
      <PageTitle
        action={
          <Button variant="primary" onClick={() => pair.mutate()}>
            Pair a device
          </Button>
        }
      >
        Devices
      </PageTitle>
      {code && (
        <Card className="space-y-2 border-neutral-500 p-4">
          <div className="text-sm text-neutral-300">On your laptop, run:</div>
          <pre className="overflow-x-auto border border-neutral-800 bg-neutral-950 p-3 font-mono text-sm text-white">
            {command}
          </pre>
          <div className="flex items-center gap-3 text-xs text-neutral-500">
            <span>
              Code <span className="font-mono text-neutral-200">{code.code}</span> · works once,
              expires {ago(code.expiresAt)}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void navigator.clipboard?.writeText(command)}
            >
              Copy
            </Button>
          </div>
        </Card>
      )}
      <ErrorNote error={pair.error ?? revoke.error} />
      {(['laptop', 'browser'] as const).map((kind) => {
        const list = (q.data?.devices ?? []).filter((d) => d.kind === kind);
        return (
          <Section key={kind} title={kind === 'laptop' ? 'Laptops' : 'Browsers'}>
            {list.length ? (
              <Card>
                {list.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-start justify-between gap-3 border-b border-neutral-800 px-3 py-3 last:border-0"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-neutral-100">
                        {d.name}{' '}
                        {d.id === me.data?.device_id && (
                          <span className="text-xs text-neutral-500">(this browser)</span>
                        )}
                      </div>
                      <div className="text-xs text-neutral-500">
                        {d.kind === 'laptop' &&
                          (d.online ? (
                            <span className="text-white">Online · </span>
                          ) : (
                            <span className="text-neutral-400">Offline · </span>
                          ))}
                        last seen {ago(d.last_seen_at)}
                        {d.hands_version ? ` · hands ${d.hands_version}` : ''}
                      </div>
                      {d.hands_allowlist && (
                        <div className="mt-1 text-xs break-words text-neutral-400">
                          Allows: {d.hands_allowlist.commands.join(', ') || 'no commands'} in{' '}
                          {d.hands_allowlist.folders.join(', ') || 'no folders'}
                        </div>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        confirm(`Revoke ${d.name}? It stops working at once.`) &&
                        revoke.mutate(d.id)
                      }
                    >
                      Revoke
                    </Button>
                  </div>
                ))}
              </Card>
            ) : (
              <Empty>{kind === 'laptop' ? 'No laptops paired.' : 'No browsers signed in.'}</Empty>
            )}
          </Section>
        );
      })}
    </div>
  );
}

function GithubHint() {
  const s = useQuery({ queryKey: ['github'], queryFn: () => get<GithubStatus>('/v1/github') });
  if (s.data?.connected) return null;
  return (
    <p className="text-xs text-neutral-500">
      <Link
        to="/settings"
        className="text-white underline underline-offset-2 hover:text-neutral-300"
      >
        Connect GitHub
      </Link>{' '}
      to import from a list of your repositories, push branches and open draft pull requests.
    </p>
  );
}
