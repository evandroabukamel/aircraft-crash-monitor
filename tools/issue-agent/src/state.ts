// Decides what the issue agent does next for each open issue. Pure functions only: the GitHub
// calls live in github.ts, and the workflow (.github/workflows/issue-agent.yml) runs the jobs.
//
// Lifecycle of an issue (labels in brackets):
//   new issue ──grill──▶ [agent:refining] ◀──grill── human answers the questions
//        │                        │
//        └── human comments /approve (usually after the agent's "shared understanding" summary)
//                                 ▼
//                               spec ──▶ [agent:ready-to-code] ──code──▶ [agent:in-review] (PR open)
//
// [agent:working] is a lock held while a job runs, [agent:blocked] marks a failed job, and
// [agent:off] opts an issue out. Remove agent:blocked to retry.

export const LABELS = {
  working: 'agent:working',
  refining: 'agent:refining',
  readyToCode: 'agent:ready-to-code',
  inReview: 'agent:in-review',
  blocked: 'agent:blocked',
  off: 'agent:off',
} as const;

/** Hidden markers the workflow puts in the agent's own comments, so the state survives between runs. */
export const MARKERS = {
  questions: '<!-- issue-agent:questions -->',
  summary: '<!-- issue-agent:summary -->',
  spec: '<!-- issue-agent:spec',
  progress: '<!-- issue-agent:progress -->',
} as const;

/** Only people with write access can drive the agent: their issues and comments are the only input it reads. */
export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export const APPROVE_COMMAND = /^\s*\/approve\b/im;

export interface Issue {
  number: number;
  title: string;
  body: string | null;
  labels: string[];
  authorAssociation: string;
  isPullRequest: boolean;
}

export interface Comment {
  body: string;
  authorAssociation: string;
  createdAt: string;
}

export type Action =
  | { kind: 'grill'; issue: number }
  | { kind: 'spec'; issue: number; branch: string; change: string }
  | { kind: 'code'; issue: number; branch: string; change: string };

export const isAgentComment = (c: Comment) => c.body.includes('<!-- issue-agent:');

const isTrustedHuman = (c: Comment) => !isAgentComment(c) && TRUSTED_ASSOCIATIONS.has(c.authorAssociation);

/** A refinement round or the spec report: the comments a person replies to. Error and progress notes don't count. */
const isRoundComment = (c: Comment) => [MARKERS.questions, MARKERS.summary, MARKERS.spec].some((m) => c.body.includes(m));

/** Kebab-case slug for branch and OpenSpec change names (ASCII only, at most `max` characters). */
export function slugify(text: string, max = 40): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, max).replace(/-+$/, '') || 'change';
}

export function namesFor(issue: Pick<Issue, 'number' | 'title'>) {
  const change = `issue-${issue.number}-${slugify(issue.title)}`;
  return { change, branch: `feat/${change}` };
}

/** Reads `<!-- issue-agent:spec branch=... change=... -->` from the agent's spec comment. */
export function parseSpecMarker(comments: Comment[]): { branch: string; change: string } | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const m = /<!-- issue-agent:spec branch=(\S+) change=(\S+) -->/.exec(comments[i]!.body);
    if (m) return { branch: m[1]!, change: m[2]! };
  }
  return null;
}

/** What to do with one issue now, or null when it waits on a person (or on nothing). */
export function decide(issue: Issue, comments: Comment[]): Action | null {
  if (issue.isPullRequest || !TRUSTED_ASSOCIATIONS.has(issue.authorAssociation)) return null;
  const halted = [LABELS.working, LABELS.blocked, LABELS.off, LABELS.inReview];
  if (issue.labels.some((l) => (halted as string[]).includes(l))) return null;

  if (issue.labels.includes(LABELS.readyToCode)) {
    const spec = parseSpecMarker(comments);
    return spec ? { kind: 'code', issue: issue.number, ...spec } : null;
  }

  const lastRound = comments.findLastIndex(isRoundComment);
  const newHuman = comments.slice(lastRound + 1).filter(isTrustedHuman);

  if (newHuman.some((c) => APPROVE_COMMAND.test(c.body))) {
    return { kind: 'spec', issue: issue.number, ...namesFor(issue) };
  }
  // First round, or the person answered the last round of questions.
  if (lastRound === -1 || newHuman.length > 0) return { kind: 'grill', issue: issue.number };
  return null;
}

/** Actions for every issue, oldest first, capped so one manual run never starts too many agents. */
export function plan(items: { issue: Issue; comments: Comment[] }[], max: number): Action[] {
  return [...items]
    .sort((a, b) => a.issue.number - b.issue.number)
    .map(({ issue, comments }) => decide(issue, comments))
    .filter((a): a is Action => a !== null)
    .slice(0, Math.max(0, max));
}

/** Markdown the agents read: the issue and its trusted discussion, in order. Untrusted comments are left out. */
export function renderContext(issue: Issue, comments: Comment[]): string {
  const parts = [`# Issue #${issue.number}: ${issue.title}`, '', issue.body?.trim() || '_(no description)_'];
  const kept = comments.filter((c) => isAgentComment(c) || TRUSTED_ASSOCIATIONS.has(c.authorAssociation));
  if (kept.length) parts.push('', '## Discussion');
  for (const c of kept) {
    const who = isAgentComment(c) ? 'Agent' : `Maintainer (${c.authorAssociation.toLowerCase()})`;
    parts.push('', `### ${who}, ${c.createdAt}`, '', c.body.replace(/<!-- issue-agent:[^>]*-->/g, '').trim());
  }
  return parts.join('\n') + '\n';
}
