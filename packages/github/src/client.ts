import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { z } from 'zod';

export type GithubCredentials =
  { kind: 'app'; appId: number; privateKey: string } | { kind: 'pat'; token: string };

export const repoInfoSchema = z.looseObject({
  full_name: z.string(),
  default_branch: z.string(),
  private: z.boolean().optional(),
  html_url: z.string().optional(),
  description: z.string().nullish(),
});
export type GithubRepo = z.infer<typeof repoInfoSchema>;

export const pullSchema = z.looseObject({
  number: z.number().int(),
  html_url: z.string(),
  state: z.enum(['open', 'closed']),
  merged: z.boolean().optional(),
  merged_at: z.string().nullish(),
  draft: z.boolean().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string() }),
});
export type GithubPull = z.infer<typeof pullSchema>;

export const issueSchema = z.looseObject({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullish(),
  html_url: z.string().optional(),
  pull_request: z.unknown().optional(),
});
export type GithubIssue = z.infer<typeof issueSchema>;

export interface CheckSummary {
  state: 'pending' | 'success' | 'failure' | 'none';
  failed: string[];
}

function split(fullName: string): { owner: string; repo: string } {
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) throw new Error(`not an owner/name: ${fullName}`);
  return { owner, repo };
}

/**
 * The GitHub REST calls Everlit makes, as one installation (GitHub App) or as a fine-grained
 * token. Responses Everlit depends on are validated.
 */
export class GithubClient {
  readonly octokit: Octokit;

  constructor(
    private creds: GithubCredentials,
    private installationId: number | undefined,
    readonly apiBase: string,
  ) {
    this.octokit =
      creds.kind === 'app'
        ? new Octokit({
            baseUrl: apiBase,
            authStrategy: createAppAuth,
            auth: { appId: creds.appId, privateKey: creds.privateKey, installationId },
            userAgent: 'everlit',
          })
        : new Octokit({ baseUrl: apiBase, auth: creds.token, userAgent: 'everlit' });
  }

  /** A short-lived token for git over HTTPS (installation token, or the PAT). Never stored. */
  async gitToken(): Promise<string> {
    if (this.creds.kind === 'pat') return this.creds.token;
    const auth = createAppAuth({
      appId: this.creds.appId,
      privateKey: this.creds.privateKey,
      request: this.octokit.request,
    });
    const r = await auth({ type: 'installation', installationId: this.installationId! });
    return r.token;
  }

  async repos(): Promise<GithubRepo[]> {
    const raw =
      this.creds.kind === 'app'
        ? await this.octokit.paginate('GET /installation/repositories', { per_page: 100 })
        : await this.octokit.paginate('GET /user/repos', {
            per_page: 100,
            affiliation: 'owner,collaborator,organization_member',
          });
    return z.array(repoInfoSchema).parse(raw);
  }

  async repo(fullName: string): Promise<GithubRepo> {
    const r = await this.octokit.request('GET /repos/{owner}/{repo}', split(fullName));
    return repoInfoSchema.parse(r.data);
  }

  async findPull(fullName: string, branch: string): Promise<GithubPull | undefined> {
    const { owner, repo } = split(fullName);
    const r = await this.octokit.request('GET /repos/{owner}/{repo}/pulls', {
      owner,
      repo,
      head: `${owner}:${branch}`,
      state: 'all',
      per_page: 5,
    });
    const pulls = z.array(pullSchema).parse(r.data);
    return pulls.find((p) => p.head.ref === branch);
  }

  async createDraftPull(
    fullName: string,
    p: { branch: string; base: string; title: string; body: string },
  ): Promise<GithubPull> {
    const r = await this.octokit.request('POST /repos/{owner}/{repo}/pulls', {
      ...split(fullName),
      head: p.branch,
      base: p.base,
      title: p.title,
      body: p.body,
      draft: true,
    });
    return pullSchema.parse(r.data);
  }

  async updatePull(fullName: string, number: number, p: { body: string }): Promise<void> {
    await this.octokit.request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
      ...split(fullName),
      pull_number: number,
      body: p.body,
    });
  }

  async pull(fullName: string, number: number): Promise<GithubPull> {
    const r = await this.octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      ...split(fullName),
      pull_number: number,
    });
    return pullSchema.parse(r.data);
  }

  /** Label an issue or PR, creating the label the first time. */
  async addLabel(fullName: string, number: number, label: string): Promise<void> {
    const { owner, repo } = split(fullName);
    try {
      await this.octokit.request('POST /repos/{owner}/{repo}/labels', {
        owner,
        repo,
        name: label,
        color: 'f5b301',
        description: 'Work by Everlit',
      });
    } catch {
      // Already exists (422) or no permission: adding still works if it exists.
    }
    await this.octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', {
      owner,
      repo,
      issue_number: number,
      labels: [label],
    });
  }

  async checks(fullName: string, sha: string): Promise<CheckSummary> {
    const r = await this.octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
      ...split(fullName),
      ref: sha,
      per_page: 100,
    });
    const runs = z
      .array(
        z.looseObject({ name: z.string(), status: z.string(), conclusion: z.string().nullish() }),
      )
      .parse((r.data as { check_runs: unknown }).check_runs);
    if (!runs.length) return { state: 'none', failed: [] };
    const failed = runs
      .filter(
        (c) =>
          c.conclusion &&
          ['failure', 'timed_out', 'cancelled', 'action_required'].includes(c.conclusion),
      )
      .map((c) => c.name);
    if (failed.length) return { state: 'failure', failed };
    if (runs.some((c) => c.status !== 'completed')) return { state: 'pending', failed: [] };
    return { state: 'success', failed: [] };
  }

  async labelledIssues(fullName: string, label: string): Promise<GithubIssue[]> {
    const r = await this.octokit.request('GET /repos/{owner}/{repo}/issues', {
      ...split(fullName),
      labels: label,
      state: 'open',
      per_page: 50,
    });
    return z
      .array(issueSchema)
      .parse(r.data)
      .filter((i) => !i.pull_request);
  }

  async comment(fullName: string, number: number, body: string): Promise<void> {
    await this.octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      ...split(fullName),
      issue_number: number,
      body,
    });
  }

  /** The account a PAT belongs to (validates it). */
  async viewer(): Promise<string> {
    const r = await this.octokit.request('GET /user');
    return z.looseObject({ login: z.string() }).parse(r.data).login;
  }
}

/** App-level calls (JWT), for reading an installation's account. */
export async function installationAccount(
  apiBase: string,
  appId: number,
  privateKey: string,
  installationId: number,
): Promise<string> {
  const octokit = new Octokit({
    baseUrl: apiBase,
    authStrategy: createAppAuth,
    auth: { appId, privateKey },
    userAgent: 'everlit',
  });
  const r = await octokit.request('GET /app/installations/{installation_id}', {
    installation_id: installationId,
  });
  return (
    z.looseObject({ account: z.looseObject({ login: z.string() }).nullish() }).parse(r.data).account
      ?.login ?? 'unknown'
  );
}

/** Environment that hands git a token for one command, without touching disk or git config. */
export function gitTokenEnv(token: string, host = 'github.com'): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}
