import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, get, post } from '../lib/api';
import { Button, Card, ErrorNote, Field, Input } from '../ui/kit';

export interface GithubStatus {
  connected: boolean;
  kind: 'github_app' | 'pat' | null;
  app: { slug: string | null; owner: string | null; html_url: string | null } | null;
  installations: { id: string; account: string }[];
  install_url: string | null;
}

export interface GithubRepoRow {
  full_name: string;
  default_branch: string;
  private?: boolean;
  description?: string | null;
  imported_repo_id: string | null;
}

/** Post the app manifest to GitHub: a real form submit, as GitHub's manifest flow requires. */
function submitManifest(action: string, manifest: string): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = action;
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'manifest';
  input.value = manifest;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

export function GithubSettings() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['github'], queryFn: () => get<GithubStatus>('/v1/github') });
  const [org, setOrg] = useState('');
  const [pat, setPat] = useState('');
  const [showPat, setShowPat] = useState(false);
  const connect = useMutation({
    mutationFn: () =>
      post<{ action: string; manifest: string }>(
        '/v1/github/manifest',
        org.trim() ? { org: org.trim() } : {},
      ),
    onSuccess: (r) => submitManifest(r.action, r.manifest),
  });
  const token = useMutation({
    mutationFn: () => post('/v1/github/token', { token: pat }),
    onSuccess: () => {
      setPat('');
      void qc.invalidateQueries({ queryKey: ['github'] });
    },
  });
  const disconnect = useMutation({
    mutationFn: () => del('/v1/github'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['github'] }),
  });
  const s = status.data;

  if (s?.connected) {
    return (
      <Card className="space-y-3 p-4">
        <p className="text-sm text-neutral-300">
          {s.kind === 'pat'
            ? 'Connected with a personal access token'
            : `Connected as the GitHub App ${s.app?.slug ?? ''}`}
          {s.installations.length
            ? ` · ${s.installations.map((i) => i.account).join(', ')}`
            : ' · not installed on any account yet'}
        </p>
        <div className="flex flex-wrap gap-2">
          {s.install_url && (
            <a
              href={s.install_url}
              className="rounded-sm bg-neutral-800 px-3.5 py-2 text-sm text-neutral-100 hover:bg-neutral-700"
            >
              {s.installations.length ? 'Change repo access or add accounts' : 'Install the app'}
            </a>
          )}
          <Button
            variant="danger"
            onClick={() =>
              confirm(
                'Disconnect GitHub from Everlit? Imported repos stay; pushing and PRs stop.',
              ) && disconnect.mutate()
            }
          >
            Disconnect
          </Button>
        </div>
        <ErrorNote error={disconnect.error} />
      </Card>
    );
  }

  return (
    <Card className="space-y-4 p-4">
      <p className="text-sm text-neutral-400">
        Everlit registers its own private GitHub App, owned by you. Your code and tokens only pass
        between GitHub and this host. You pick which repos it may see.
      </p>
      <Field
        label="Organization (optional)"
        hint="Leave empty to create the app on your personal account."
      >
        <Input value={org} onChange={(e) => setOrg(e.target.value)} placeholder="my-company" />
      </Field>
      <Button variant="primary" onClick={() => connect.mutate()} disabled={connect.isPending}>
        Connect GitHub
      </Button>
      <ErrorNote error={connect.error} />
      <button
        className="block text-xs text-neutral-500 underline"
        onClick={() => setShowPat((v) => !v)}
      >
        Can't create apps in your organization? Use a fine-grained token instead.
      </button>
      {showPat && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            token.mutate();
          }}
        >
          <Field
            label="Fine-grained personal access token"
            hint="Repository permissions: Contents, Pull requests and Issues read and write; Checks and Metadata read."
          >
            <Input
              type="password"
              value={pat}
              onChange={(e) => setPat(e.target.value)}
              autoComplete="off"
              placeholder="github_pat_…"
            />
          </Field>
          <Button type="submit" disabled={pat.length < 20 || token.isPending}>
            Save token
          </Button>
          <ErrorNote error={token.error} />
        </form>
      )}
    </Card>
  );
}

export function GithubRepoList() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['github'], queryFn: () => get<GithubStatus>('/v1/github') });
  const repos = useQuery({
    queryKey: ['github', 'repos'],
    queryFn: () => get<{ repos: GithubRepoRow[] }>('/v1/github/repos'),
    enabled: !!status.data?.connected,
  });
  const imp = useMutation({
    mutationFn: (fullName: string) => post('/v1/repos', { source: fullName }),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['repos'] }),
        qc.invalidateQueries({ queryKey: ['github', 'repos'] }),
      ]),
  });
  if (!status.data?.connected) return null;
  const rows = repos.data?.repos ?? [];
  return (
    <Card>
      {rows.length === 0 && (
        <p className="px-3 py-4 text-sm text-neutral-500">
          {repos.isLoading
            ? 'Loading your GitHub repos…'
            : 'The app cannot see any repos yet. Give it access on GitHub.'}
        </p>
      )}
      {rows.map((r) => (
        <div
          key={r.full_name}
          className="flex items-center justify-between gap-3 border-b border-neutral-800 px-3 py-2.5 last:border-0"
        >
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-neutral-100">{r.full_name}</div>
            {r.description && (
              <div className="truncate text-xs text-neutral-500">{r.description}</div>
            )}
          </div>
          {r.imported_repo_id ? (
            <span className="text-xs text-neutral-500">Imported</span>
          ) : (
            <Button
              size="sm"
              variant="primary"
              onClick={() => imp.mutate(r.full_name)}
              disabled={imp.isPending}
            >
              Import
            </Button>
          )}
        </div>
      ))}
      <ErrorNote error={imp.error} />
    </Card>
  );
}
