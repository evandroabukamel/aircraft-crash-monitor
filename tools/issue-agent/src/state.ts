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
//
// Data reports (the site's "Wrong data: accident #N" issues, or the data-error label) skip the
// grilling and the spec. They go to `fix`: an agent compares the stored record with the report and
// reliable sources, then either asks the reporter (questions), explains why nothing changes (verdict),
// or opens a [agent:data-fix] PR with a SQL correction and/or an extraction rule fix. A reply from the
// reporter or a maintainer after a question or verdict starts another look. Merging the PR applies it
// to the database (.github/workflows/data-fix.yml). Reports from people without write access wait
// until a maintainer adds [agent:allowed], so strangers can't spend the agent's tokens.

export const LABELS = {
  working: 'agent:working',
  refining: 'agent:refining',
  readyToCode: 'agent:ready-to-code',
  inReview: 'agent:in-review',
  blocked: 'agent:blocked',
  off: 'agent:off',
  /** On a data-fix PR: merging it runs the database correction. */
  dataFix: 'agent:data-fix',
  /** Added by a maintainer: lets the agent handle a data report from someone without write access. */
  allowed: 'agent:allowed',
  /** Marks an issue as a report of wrong accident data. */
  dataError: 'data-error',
} as const;

/** Hidden markers the workflow puts in the agent's own comments, so the state survives between runs. */
export const MARKERS = {
  questions: '<!-- issue-agent:questions -->',
  summary: '<!-- issue-agent:summary -->',
  spec: '<!-- issue-agent:spec',
  progress: '<!-- issue-agent:progress -->',
  /** Data report checked and left as is (the stored data is right, or the report has no reliable source). */
  verdict: '<!-- issue-agent:verdict -->',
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
  /** GitHub login of the author. */
  author?: string;
}

export interface Comment {
  body: string;
  authorAssociation: string;
  createdAt: string;
  author?: string;
}

export type Action =
  | { kind: 'grill'; issue: number }
  | { kind: 'spec'; issue: number; branch: string; change: string }
  | { kind: 'code'; issue: number; branch: string; change: string }
  | { kind: 'fix'; issue: number; branch: string; accidentId: number | null };

/** Login of the workflow's GITHUB_TOKEN. With ISSUE_AGENT_TOKEN the agent posts as that token's owner instead. */
export const ACTIONS_BOT = 'github-actions[bot]';

/**
 * The agent's own comments: a hidden marker, posted by the Actions bot or with write access. Anyone can type
 * a marker, so a stranger's comment that carries one is still a stranger's comment (never "Agent" context).
 */
export const isAgentComment = (c: Comment) =>
  c.body.includes('<!-- issue-agent:') && (c.author === ACTIONS_BOT || TRUSTED_ASSOCIATIONS.has(c.authorAssociation));

const isTrustedHuman = (c: Comment) => !isAgentComment(c) && TRUSTED_ASSOCIATIONS.has(c.authorAssociation);

/** A refinement round or the spec report: the comments a person replies to. Error and progress notes don't count. */
const isRoundComment = (c: Comment) =>
  isAgentComment(c) && [MARKERS.questions, MARKERS.summary, MARKERS.spec, MARKERS.verdict].some((m) => c.body.includes(m));

/** The person who opened a data report may answer the agent's questions even without write access. */
const isReporter = (issue: Issue, c: Comment) => !isAgentComment(c) && !!issue.author && c.author === issue.author;

/** A report of wrong accident data: the title the site's "report an error" link writes, or the data-error label. */
export function isDataReport(issue: Pick<Issue, 'title' | 'labels'>): boolean {
  return issue.labels.includes(LABELS.dataError) || /^\s*wrong data\b/i.test(issue.title);
}

/** Accident id named by a report: "accident #345" in the title, "Accident: #345" or an /accidents/345 link in the body. */
export function parseAccidentId(issue: Pick<Issue, 'title' | 'body'>): number | null {
  const m =
    /\baccident\s*#(\d+)/i.exec(issue.title) ??
    /\baccident:?\s*#(\d+)/i.exec(issue.body ?? '') ??
    /\/accidents?\/(\d+)\b/i.exec(issue.body ?? '');
  return m ? Number(m[1]) : null;
}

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
/** Only the agent's own spec comment counts, and only names namesFor() could produce: never main or another branch. */
export function parseSpecMarker(comments: Comment[]): { branch: string; change: string } | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    if (!isAgentComment(comments[i]!)) continue;
    const m = /<!-- issue-agent:spec branch=(\S+) change=(\S+) -->/.exec(comments[i]!.body);
    if (m && /^issue-\d+-[a-z0-9-]+$/.test(m[2]!) && m[1] === `feat/${m[2]}`) return { branch: m[1]!, change: m[2]! };
  }
  return null;
}

/** What to do with one issue now, or null when it waits on a person (or on nothing). */
export function decide(issue: Issue, comments: Comment[]): Action | null {
  if (issue.isPullRequest) return null;
  const halted = [LABELS.working, LABELS.blocked, LABELS.off, LABELS.inReview];
  if (issue.labels.some((l) => (halted as string[]).includes(l))) return null;
  if (isDataReport(issue)) return decideDataReport(issue, comments);
  if (!TRUSTED_ASSOCIATIONS.has(issue.authorAssociation)) return null;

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

function decideDataReport(issue: Issue, comments: Comment[]): Action | null {
  if (!TRUSTED_ASSOCIATIONS.has(issue.authorAssociation) && !issue.labels.includes(LABELS.allowed)) return null;
  const lastRound = comments.findLastIndex(isRoundComment);
  const replies = comments.slice(lastRound + 1).filter((c) => isTrustedHuman(c) || isReporter(issue, c));
  if (lastRound !== -1 && replies.length === 0) return null;
  return { kind: 'fix', issue: issue.number, branch: `fix/issue-${issue.number}-${slugify(issue.title)}`, accidentId: parseAccidentId(issue) };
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
  const data = isDataReport(issue);
  const kept = comments.filter((c) => isAgentComment(c) || isTrustedHuman(c) || (data && isReporter(issue, c)));
  if (kept.length) parts.push('', '## Discussion');
  for (const c of kept) {
    const who = isAgentComment(c)
      ? 'Agent'
      : isTrustedHuman(c)
        ? `Maintainer (${c.authorAssociation.toLowerCase()})`
        : 'Reporter';
    parts.push('', `### ${who}, ${c.createdAt}`, '', c.body.replace(/<!-- issue-agent:[^>]*-->/g, '').trim());
  }
  return parts.join('\n') + '\n';
}

// ── SQL corrections ─────────────────────────────────────────────────────────────────────────
// A data-fix PR writes its correction as a migration, applied by `npm run db:migrate` after the merge.
// The agent read an issue anyone could write, so the workflow only accepts single-row edits of
// accidents and articles: no other tables, no subqueries, no statement without an id (or url) filter.

const NUM = String.raw`-?\d+(?:\.\d+)?`;
const STR = String.raw`'(?:[^']|'')*'`;
const VALUE = String.raw`(?:${NUM}|${STR}|NULL|TRUE|FALSE|now\(\))`;
const ID_FILTER = String.raw`id\s*(?:=\s*\d+|IN\s*\(\s*\d+(?:\s*,\s*\d+)*\s*\))`;
const URL_FILTER = String.raw`url\s*=\s*${STR}`;
const ACCIDENT_COLS = 'occurred_at|location_name|country|lat|lng|aircraft|fatalities|corrected_by_issue|updated_at';
const assignments = (cols: string) => String.raw`(?:${cols})\s*=\s*(?:${VALUE}|${STR}::timestamptz)(?:\s*,\s*(?:${cols})\s*=\s*(?:${VALUE}|${STR}::timestamptz))*`;
const ALLOWED_STATEMENTS = [
  new RegExp(String.raw`^UPDATE\s+accidents\s+SET\s+${assignments(ACCIDENT_COLS)}\s+WHERE\s+${ID_FILTER}$`, 'i'),
  new RegExp(String.raw`^UPDATE\s+articles\s+SET\s+accident_id\s*=\s*\d+\s+WHERE\s+(?:${ID_FILTER}|${URL_FILTER})$`, 'i'),
  new RegExp(String.raw`^DELETE\s+FROM\s+(?:accidents\s+WHERE\s+${ID_FILTER}|articles\s+WHERE\s+(?:${ID_FILTER}|${URL_FILTER}))$`, 'i'),
];

/** Splits SQL into statements on semicolons outside quotes, dropping `--` comments. Null on an open quote. */
function splitStatements(sql: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (inStr) {
      cur += ch;
      if (ch === "'") inStr = false; // '' re-enters the string on the next quote
    } else if (ch === "'") {
      inStr = true;
      cur += ch;
    } else if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      cur += ' ';
    } else if (ch === ';') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inStr) return null;
  out.push(cur);
  return out.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Problems with a correction migration for `issue`; an empty list means it may run. */
export function checkFixSql(sql: string, issue: number): string[] {
  const statements = splitStatements(sql);
  if (!statements) return ['unterminated quote'];
  if (statements.length === 0) return ['no statements'];
  const problems: string[] = [];
  for (const st of statements) {
    if (!ALLOWED_STATEMENTS.some((re) => re.test(st))) {
      problems.push(`not allowed: ${st}`);
    } else if (/^UPDATE\s+accidents\b/i.test(st) && !new RegExp(String.raw`\bcorrected_by_issue\s*=\s*${issue}\b`, 'i').test(st.replace(/'(?:[^']|'')*'/g, "''"))) {
      problems.push(`an UPDATE of accidents must set corrected_by_issue = ${issue}: ${st}`);
    }
  }
  return problems;
}
