import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { get, post, type Agent, type Repo, type SessionView, type Settings } from '../lib/api';
import {
  Button,
  Card,
  Empty,
  ErrorNote,
  Field,
  Input,
  PageTitle,
  Select,
  SessionRow,
  Textarea,
  cx,
} from '../ui/kit';

const FILTERS: { label: string; states?: string }[] = [
  { label: 'All' },
  { label: 'Active', states: 'queued,starting,running,waiting' },
  { label: 'Review', states: 'ready_for_review' },
  { label: 'Failed', states: 'failed' },
  { label: 'Done', states: 'merged,closed,cancelled' },
];

export function SessionsPage() {
  const [filter, setFilter] = useState(0);
  const [repo, setRepo] = useState('');
  const repos = useQuery({
    queryKey: ['repos'],
    queryFn: () => get<{ repos: Repo[] }>('/v1/repos'),
  });
  const f = FILTERS[filter]!;
  const qs = new URLSearchParams({
    limit: '300',
    ...(f.states ? { state: f.states } : {}),
    ...(repo ? { repo_id: repo } : {}),
  });
  const sessions = useQuery({
    queryKey: ['sessions', filter, repo],
    queryFn: () => get<{ sessions: SessionView[] }>(`/v1/sessions?${qs}`),
  });
  return (
    <div className="space-y-4">
      <PageTitle
        action={
          <Link
            to="/sessions/new"
            className="rounded-sm border border-white bg-white px-3.5 py-2 text-sm font-medium text-black hover:bg-neutral-200"
          >
            New
          </Link>
        }
      >
        Sessions
      </PageTitle>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 overflow-x-auto">
          {FILTERS.map((x, i) => (
            <button
              key={x.label}
              onClick={() => setFilter(i)}
              className={cx(
                'rounded-full px-3 py-1 text-sm whitespace-nowrap',
                i === filter
                  ? 'bg-neutral-100 text-neutral-950'
                  : 'bg-neutral-900 text-neutral-400',
              )}
            >
              {x.label}
            </button>
          ))}
        </div>
        <Select
          aria-label="Repo"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          className="w-auto"
        >
          <option value="">All repos</option>
          {repos.data?.repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.full_name}
            </option>
          ))}
        </Select>
      </div>
      {sessions.data?.sessions.length ? (
        <Card>
          {sessions.data.sessions.map((s) => (
            <SessionRow key={s.id} s={s} />
          ))}
        </Card>
      ) : (
        <Empty>No sessions here.</Empty>
      )}
    </div>
  );
}

export function NewSessionPage() {
  const nav = useNavigate();
  const repos = useQuery({
    queryKey: ['repos'],
    queryFn: () => get<{ repos: Repo[] }>('/v1/repos'),
  });
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => get<{ agents: Agent[] }>('/v1/agents'),
  });
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => get<{ settings: Settings }>('/v1/settings'),
  });
  const [repoId, setRepoId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [agent, setAgent] = useState('');
  const [mode, setMode] = useState<'build' | 'plan'>('build');
  const [branch, setBranch] = useState('');
  const [budget, setBudget] = useState('');
  const [turns, setTurns] = useState('');
  const [when, setWhen] = useState<'now' | 'tonight'>('now');

  useEffect(() => {
    if (!repoId && repos.data?.repos[0]) setRepoId(repos.data.repos[0].id);
  }, [repos.data, repoId]);
  useEffect(() => {
    const d = agents.data?.agents.find((a) => a.default) ?? agents.data?.agents[0];
    if (!agent && d) setAgent(d.id);
  }, [agents.data, agent]);

  const create = useMutation({
    mutationFn: () =>
      post<{ session: SessionView }>('/v1/sessions', {
        repo_id: repoId,
        prompt,
        origin: 'dashboard',
        mode,
        ...(agent ? { agent } : {}),
        ...(branch.trim() ? { start_branch: branch.trim() } : {}),
        ...(budget ? { budget_usd: Number(budget) } : {}),
        ...(turns ? { max_turns: Number(turns) } : {}),
        ...(when === 'tonight' ? { tonight: true } : {}),
      }),
    onSuccess: (r) => nav({ to: '/sessions/$id', params: { id: r.session.id } }),
  });

  if (repos.data && !repos.data.repos.length) {
    return (
      <div className="space-y-4">
        <PageTitle>New session</PageTitle>
        <Empty>
          Import a repo first.{' '}
          <Link
            to="/repos"
            className="text-white underline underline-offset-2 hover:text-neutral-300"
          >
            Go to Repos
          </Link>
        </Empty>
      </div>
    );
  }
  const r = settings.data?.settings.runner;
  const selectedRepo = repos.data?.repos.find((x) => x.id === repoId);
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <PageTitle>New session</PageTitle>
      <Field label="Repo">
        <Select value={repoId} onChange={(e) => setRepoId(e.target.value)} required>
          {repos.data?.repos.map((x) => (
            <option key={x.id} value={x.id}>
              {x.full_name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="What should the agent do?">
        <Textarea
          rows={5}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Add a cart page with tests…"
          required
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Agent">
          <Select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {agents.data?.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.displayName}
                {a.status && !a.status.ok ? ' (not ready)' : ''}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Starting branch"
          hint={`Default: ${selectedRepo?.default_branch ?? 'the repo default'}`}
        >
          <Input
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder={selectedRepo?.default_branch}
          />
        </Field>
        <Field label="Budget (USD)">
          <Input
            type="number"
            min="0.1"
            step="0.5"
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
            placeholder={String(r?.default_budget_usd ?? 3)}
          />
        </Field>
        <Field label="Max turns">
          <Input
            type="number"
            min="1"
            value={turns}
            onChange={(e) => setTurns(e.target.value)}
            placeholder={String(r?.default_max_turns ?? 120)}
          />
        </Field>
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            ['build', 'Build'],
            ['plan', 'Plan first'],
          ]}
          label="Mode"
        />
        <Segmented
          value={when}
          onChange={setWhen}
          options={[
            ['now', 'Start now'],
            ['tonight', 'Tonight'],
          ]}
          label="When"
        />
      </div>
      <ErrorNote error={create.error} />
      <Button
        type="submit"
        variant="primary"
        disabled={!repoId || !prompt.trim() || create.isPending}
        className="w-full sm:w-auto"
      >
        {when === 'tonight' ? 'Queue for tonight' : 'Start session'}
      </Button>
    </form>
  );
}

function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: [T, string][];
  label: string;
}) {
  return (
    <div className="inline-flex rounded-sm bg-neutral-900 p-0.5" role="group" aria-label={label}>
      {options.map(([v, l]) => (
        <button
          type="button"
          key={v}
          onClick={() => onChange(v)}
          className={cx(
            'rounded-md px-3 py-1.5',
            value === v ? 'bg-neutral-700 text-neutral-50' : 'text-neutral-400',
          )}
        >
          {l}
        </button>
      ))}
    </div>
  );
}
