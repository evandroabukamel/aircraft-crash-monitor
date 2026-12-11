// Minimal GitHub REST client for the issue agent. The workflow does most writes through `gh`;
// this file only edits the progress comment, so the coding agent can report without broad `gh` access.
import type { Comment, Issue } from './state.ts';

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  labels: ({ name?: string } | string)[];
  author_association: string;
  pull_request?: unknown;
  user?: { login?: string } | null;
}
interface RawComment {
  body?: string;
  author_association: string;
  created_at: string;
  user?: { login?: string } | null;
}

export class GitHub {
  private readonly repo: string;
  private readonly token: string;
  private readonly api: string;

  // No parameter properties: Node runs this file with type stripping, which doesn't support them.
  constructor(repo: string, token: string, api = process.env.GITHUB_API_URL ?? 'https://api.github.com') {
    this.repo = repo;
    this.token = token;
    this.api = api;
  }

  private async request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(`${this.api}/repos/${this.repo}${path}`, {
      method: init.method ?? 'GET',
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'aobtd-issue-agent',
      },
    });
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>(path);
  }

  /** Every page of a list endpoint (100 per page). */
  private async all<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const batch = await this.get<T[]>(`${path}${sep}per_page=100&page=${page}`);
      out.push(...batch);
      if (batch.length < 100) return out;
    }
  }

  async openIssues(): Promise<Issue[]> {
    return (await this.all<RawIssue>('/issues?state=open')).map(toIssue);
  }

  async issue(n: number): Promise<Issue> {
    return toIssue(await this.get<RawIssue>(`/issues/${n}`));
  }

  async updateComment(id: number, body: string): Promise<void> {
    await this.request(`/issues/comments/${id}`, { method: 'PATCH', body: { body } });
  }

  async comments(n: number): Promise<Comment[]> {
    return (await this.all<RawComment>(`/issues/${n}/comments`)).map((c) => ({
      body: c.body ?? '',
      authorAssociation: c.author_association,
      createdAt: c.created_at,
      author: c.user?.login,
    }));
  }
}

function toIssue(r: RawIssue): Issue {
  return {
    number: r.number,
    title: r.title,
    body: r.body,
    labels: r.labels.map((l) => (typeof l === 'string' ? l : (l.name ?? ''))),
    authorAssociation: r.author_association,
    isPullRequest: r.pull_request !== undefined,
    author: r.user?.login,
  };
}
