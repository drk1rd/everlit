import type { SessionView } from '@everlit/protocol';
import { CliError } from './io.js';

export interface RepoInfo {
  id: string;
  full_name: string;
  source_url: string;
  default_branch: string;
  environment: { status: string } | null;
}

/** The host's REST API with this laptop's device token. */
export class ApiClient {
  constructor(
    readonly hostUrl: string,
    private token?: string,
  ) {}

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.hostUrl), {
        method,
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      throw new CliError(
        `Cannot reach the Everlit host at ${this.hostUrl} (${(e as Error).message}). Is Tailscale up, and is the host running?`,
      );
    }
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : {};
    if (!res.ok) {
      const message =
        (json as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
      if (res.status === 401)
        throw new CliError(
          `${message}. This laptop's pairing may have been revoked; pair it again with everlit login.`,
        );
      throw new CliError(message);
    }
    return json as T;
  }

  get<T>(path: string) {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body: unknown = {}) {
    return this.request<T>('POST', path, body);
  }

  async repos(): Promise<RepoInfo[]> {
    return (await this.get<{ repos: RepoInfo[] }>('/v1/repos')).repos;
  }

  async sessions(query = ''): Promise<SessionView[]> {
    return (await this.get<{ sessions: SessionView[] }>(`/v1/sessions${query}`)).sessions;
  }

  async session(idOrName: string): Promise<SessionView> {
    return (
      await this.get<{ session: SessionView }>(`/v1/sessions/${encodeURIComponent(idOrName)}`)
    ).session;
  }
}
