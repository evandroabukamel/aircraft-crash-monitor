// Entry point used by .github/workflows/issue-agent.yml.
//
//   node tools/issue-agent/src/cli.ts plan [--issue=N] [--max=N]   prints the actions as a JSON array
//   node tools/issue-agent/src/cli.ts context <N> <file>           writes the issue and its discussion as Markdown;
//                                                                  for a data report, also the stored accident,
//                                                                  read from the public API (AOBTD_API_URL)
//   node tools/issue-agent/src/cli.ts check-fix <N> <file.sql>...  exits 1 unless every file is a safe
//                                                                  single-row correction for issue N
//   node tools/issue-agent/src/cli.ts progress <file>              replaces the progress comment (id in
//                                                                  ISSUE_AGENT_PROGRESS_COMMENT) with the file
//
// Node 22.18+ runs it directly (type stripping), so the workflow needs no npm install.
// Needs GITHUB_REPOSITORY and GH_TOKEN (or GITHUB_TOKEN), except check-fix.
import { readFileSync, writeFileSync } from 'node:fs';
import { GitHub } from './github.ts';
import { MARKERS, checkFixSql, isDataReport, parseAccidentId, plan, renderContext } from './state.ts';

const [command, ...args] = process.argv.slice(2);

if (command === 'check-fix') {
  const issue = Number(args[0]);
  const files = args.slice(1);
  if (!issue || files.length === 0) throw new Error('usage: check-fix <issue> <file.sql>...');
  let failed = false;
  for (const file of files) {
    const problems = checkFixSql(readFileSync(file, 'utf8'), issue);
    for (const p of problems) console.error(`::error file=${file}::${p}`);
    failed ||= problems.length > 0;
    if (!problems.length) console.log(`${file}: ok`);
  }
  process.exit(failed ? 1 : 0);
}

/** The accident as the site shows it, so the agent sees what is stored without database credentials. */
async function storedAccident(id: number): Promise<string> {
  const base = process.env.AOBTD_API_URL?.replace(/\/+$/, '');
  if (!base) return '_AOBTD_API_URL is not set, so the stored record was not fetched._';
  const res = await fetch(`${base}/api/accidents/${id}`, { headers: { Accept: 'application/json' } });
  if (res.status === 404) return `_Accident #${id} does not exist (the API answered 404)._`;
  if (!res.ok) return `_The API answered ${res.status} for accident #${id}._`;
  return '```json\n' + JSON.stringify(await res.json(), null, 2) + '\n```';
}

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
if (!repo || !token) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are required');
const gh = new GitHub(repo, token);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];

if (command === 'plan') {
  const only = Number(flag('issue')) || undefined;
  const max = Number(flag('max') ?? 3);
  const issues = only ? [await gh.issue(only)] : await gh.openIssues();
  const items = [];
  for (const issue of issues) {
    if (issue.isPullRequest) continue;
    items.push({ issue, comments: await gh.comments(issue.number) });
  }
  console.log(JSON.stringify(plan(items, max)));
} else if (command === 'context') {
  const n = Number(args[0]);
  const file = args[1];
  if (!n || !file) throw new Error('usage: context <issue> <file>');
  const issue = await gh.issue(n);
  let md = renderContext(issue, await gh.comments(n));
  const id = isDataReport(issue) ? parseAccidentId(issue) : null;
  if (id !== null) md += `\n## Stored record of accident #${id} (from the API)\n\n${await storedAccident(id)}\n`;
  writeFileSync(file, md);
} else if (command === 'progress') {
  const id = Number(process.env.ISSUE_AGENT_PROGRESS_COMMENT);
  const file = args[0];
  if (!id || !file) throw new Error('usage: progress <file>, with ISSUE_AGENT_PROGRESS_COMMENT set');
  const text = readFileSync(file, 'utf8').replace(/<!-- issue-agent:[^>]*-->/g, '').trim();
  await gh.updateComment(id, `${MARKERS.progress}\n${text}\n`);
  console.log(`progress comment ${id} updated`);
} else {
  throw new Error(`unknown command: ${command ?? '(none)'}`);
}
