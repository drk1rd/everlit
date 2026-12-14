import os from 'node:os';
import { decryptSecret, encryptSecret, EverlitError, randomToken } from '@everlit/core';
import {
  buildManifest,
  convertManifestCode,
  gitTokenEnv,
  GithubClient,
  installationAccount,
  manifestFormAction,
  type GithubCredentials,
  type GithubRepo,
} from '@everlit/github';
import type { GithubInstallation, Repo, Session, Store } from '@everlit/store';
import type { Logger } from '../logger.js';

export interface GithubEndpoints {
  /** REST API base. */
  api: string;
  /** Web base (app creation and install pages). */
  web: string;
  /** Base for clone URLs: <git>/<owner>/<name>.git. */
  git: string;
}

export const GITHUB: GithubEndpoints = {
  api: 'https://api.github.com',
  web: 'https://github.com',
  git: 'https://github.com',
};

export const EVERLIT_LABEL = 'everlit';
const FLOW_MINUTES = 60;

export interface GithubStatus {
  connected: boolean;
  kind: 'github_app' | 'pat' | null;
  app: { slug: string | null; owner: string | null; html_url: string | null } | null;
  installations: { id: string; account: string }[];
  install_url: string | null;
}

/**
 * GitHub for this install: the per-install GitHub App (manifest flow) or a fine-grained token,
 * repo listing and import, git credentials per command, and publishing session branches as
 * draft pull requests.
 */
export class GithubService {
  private clients = new Map<string, GithubClient>();

  constructor(
    private store: Store,
    private secretKey: Buffer,
    private publicUrl: string,
    private logger: Logger,
    readonly endpoints: GithubEndpoints = GITHUB,
  ) {}

  // -------------------------------------------------------------------------
  // Connecting
  // -------------------------------------------------------------------------

  status(): GithubStatus {
    const app = this.store.github.app();
    return {
      connected: !!app,
      kind: app?.kind ?? null,
      app: app ? { slug: app.slug, owner: app.owner_login, html_url: app.html_url } : null,
      installations: this.store.github
        .installations()
        .map((i) => ({ id: i.id, account: i.account_login })),
      install_url:
        app?.kind === 'github_app' && app.slug
          ? `${this.endpoints.web}/apps/${app.slug}/installations/new`
          : null,
    };
  }

  /** Step 1: the form the browser posts to GitHub to create the app. */
  startManifest(org?: string): { action: string; manifest: string } {
    const state = randomToken(18);
    this.store.flowStates.put(
      state,
      'github_manifest',
      { org: org ?? null },
      new Date(Date.now() + FLOW_MINUTES * 60_000).toISOString(),
    );
    const manifest = buildManifest({
      hostName: os.hostname().split('.')[0] ?? 'host',
      publicUrl: this.publicUrl,
    });
    return {
      action: manifestFormAction(this.endpoints.web, state, org),
      manifest: JSON.stringify(manifest),
    };
  }

  /** Step 2: GitHub sends the browser back with a code; exchange it and go to the install page. */
  async finishManifest(code: string, state: string): Promise<string> {
    const flow = this.store.flowStates.take<{ org: string | null }>(state, 'github_manifest');
    if (!flow)
      throw new EverlitError(
        'github_state',
        'This GitHub connection expired or was already used. Start Connect GitHub again.',
      );
    const app = await convertManifestCode(this.endpoints.api, code);
    this.store.github.removeAll();
    this.clients.clear();
    this.store.github.saveApp({
      kind: 'github_app',
      app_id: app.id,
      slug: app.slug,
      owner_login: app.owner?.login ?? flow.org ?? null,
      html_url: app.html_url ?? null,
      private_key_enc: encryptSecret(this.secretKey, app.pem),
      client_id: app.client_id ?? null,
      client_secret_enc: app.client_secret
        ? encryptSecret(this.secretKey, app.client_secret)
        : null,
      webhook_secret_enc: app.webhook_secret
        ? encryptSecret(this.secretKey, app.webhook_secret)
        : null,
      pat_enc: null,
    });
    const installState = randomToken(18);
    this.store.flowStates.put(
      installState,
      'github_install',
      {},
      new Date(Date.now() + FLOW_MINUTES * 60_000).toISOString(),
    );
    return `${this.endpoints.web}/apps/${app.slug}/installations/new?state=${encodeURIComponent(installState)}`;
  }

  /** Step 3: the app was installed (or its repo access changed). */
  async installed(installationId: number, state: string | undefined): Promise<GithubInstallation> {
    const app = this.store.github.app();
    if (!app || app.kind !== 'github_app' || !app.app_id || !app.private_key_enc) {
      throw new EverlitError('github_not_connected', 'No GitHub App is set up on this host yet.');
    }
    // GitHub sends `state` back only when the install started from Everlit; installs started on
    // GitHub (e.g. changing repo access) are verified against the app itself instead.
    if (state && !this.store.flowStates.take(state, 'github_install')) {
      throw new EverlitError(
        'github_state',
        'This install link expired. Use Install on more accounts in Settings.',
      );
    }
    const account = await installationAccount(
      this.endpoints.api,
      app.app_id,
      decryptSecret(this.secretKey, app.private_key_enc),
      installationId,
    );
    return this.store.github.saveInstallation(app.id, installationId, account);
  }

  /** The fallback for orgs that cannot create apps: a fine-grained personal access token. */
  async connectToken(token: string): Promise<GithubInstallation> {
    const login = await new GithubClient(
      { kind: 'pat', token },
      undefined,
      this.endpoints.api,
    ).viewer();
    this.store.github.removeAll();
    this.clients.clear();
    const app = this.store.github.saveApp({
      kind: 'pat',
      app_id: null,
      slug: null,
      owner_login: login,
      html_url: null,
      private_key_enc: null,
      client_id: null,
      client_secret_enc: null,
      webhook_secret_enc: null,
      pat_enc: encryptSecret(this.secretKey, token),
    });
    // A token has no installation; one pseudo-installation (id -1) stands for it.
    return this.store.github.saveInstallation(app.id, -1, login);
  }

  disconnect(): void {
    this.store.github.removeAll();
    this.clients.clear();
  }

  // -------------------------------------------------------------------------
  // Clients and git credentials
  // -------------------------------------------------------------------------

  private credentials(): GithubCredentials {
    const app = this.store.github.app();
    if (!app)
      throw new EverlitError(
        'github_not_connected',
        'GitHub is not connected. Use Connect GitHub in Settings.',
      );
    if (app.kind === 'pat')
      return { kind: 'pat', token: decryptSecret(this.secretKey, app.pat_enc!) };
    return {
      kind: 'app',
      appId: app.app_id!,
      privateKey: decryptSecret(this.secretKey, app.private_key_enc!),
    };
  }

  client(installationRowId: string): GithubClient {
    let c = this.clients.get(installationRowId);
    if (!c) {
      const inst = this.store.github.installation(installationRowId);
      if (!inst) throw new EverlitError('github_installation', 'that GitHub installation is gone');
      c = new GithubClient(
        this.credentials(),
        inst.installation_id > 0 ? inst.installation_id : undefined,
        this.endpoints.api,
      );
      this.clients.set(installationRowId, c);
    }
    return c;
  }

  /** Git credentials for one command against a GitHub repo (none for other repos). */
  async gitAuth(repo: Repo): Promise<Record<string, string>> {
    if (!repo.installation_id) return {};
    const token = await this.client(repo.installation_id).gitToken();
    const host = new URL(
      this.endpoints.git.startsWith('http') ? this.endpoints.git : 'https://github.com',
    ).host;
    return gitTokenEnv(token, host);
  }

  // -------------------------------------------------------------------------
  // Repos
  // -------------------------------------------------------------------------

  /** Every repo the app (or token) can see, marked with whether it is imported. */
  async listRepos(): Promise<
    (GithubRepo & { installation_id: string; imported_repo_id: string | null })[]
  > {
    const out: (GithubRepo & { installation_id: string; imported_repo_id: string | null })[] = [];
    for (const inst of this.store.github.installations()) {
      try {
        for (const r of await this.client(inst.id).repos()) {
          out.push({
            ...r,
            installation_id: inst.id,
            imported_repo_id: this.store.repos.byFullName(r.full_name)?.id ?? null,
          });
        }
      } catch (err) {
        this.logger.warn(
          { err: (err as Error).message, account: inst.account_login },
          'listing GitHub repos failed',
        );
      }
    }
    return out.sort((a, b) => a.full_name.localeCompare(b.full_name));
  }

  /** Resolve owner/name to an installation and its default branch, for import. */
  async resolve(
    fullName: string,
  ): Promise<{ installationId: string; defaultBranch: string; sourceUrl: string }> {
    const repos = await this.listRepos();
    const hit = repos.find((r) => r.full_name.toLowerCase() === fullName.toLowerCase());
    if (!hit)
      throw new EverlitError(
        'github_repo_unknown',
        `${fullName} is not visible to the GitHub App. Give it access on GitHub, then try again.`,
      );
    return {
      installationId: hit.installation_id,
      defaultBranch: hit.default_branch,
      sourceUrl: `${this.endpoints.git.replace(/\/+$/, '')}/${hit.full_name}.git`,
    };
  }

  // -------------------------------------------------------------------------
  // Publishing
  // -------------------------------------------------------------------------

  prBody(session: Session): string {
    const summary = (session.summary ?? '').trim() || session.prompt.trim();
    return [
      summary,
      '',
      '---',
      `Everlit session \`${session.name}\` · cost $${session.cost_usd.toFixed(2)} · [open the session](${this.publicUrl.replace(/\/+$/, '')}/sessions/${session.id})`,
      ...(session.issue_number ? ['', `Closes #${session.issue_number}`] : []),
    ].join('\n');
  }

  /** Open the session's draft PR, or update the one it has. Returns its number and URL. */
  async openOrUpdatePull(session: Session, repo: Repo): Promise<{ number: number; url: string }> {
    const gh = this.client(repo.installation_id!);
    const body = this.prBody(session);
    const existing = session.pr_number
      ? await gh.pull(repo.full_name, session.pr_number)
      : await gh.findPull(repo.full_name, session.branch);
    if (existing) {
      if (existing.state === 'open') await gh.updatePull(repo.full_name, existing.number, { body });
      return { number: existing.number, url: existing.html_url };
    }
    const title =
      ((session.summary ?? '').split('\n').find((l) => l.trim()) ?? session.prompt)
        .trim()
        .replace(/^#+\s*/, '')
        .slice(0, 72) || session.name;
    const pr = await gh.createDraftPull(repo.full_name, {
      branch: session.branch,
      base: session.start_branch ?? repo.default_branch,
      title,
      body,
    });
    try {
      await gh.addLabel(repo.full_name, pr.number, EVERLIT_LABEL);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'could not label the PR');
    }
    return { number: pr.number, url: pr.html_url };
  }
}
