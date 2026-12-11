// Entry point used by .github/workflows/issue-agent.yml.
//
//   node tools/issue-agent/src/cli.ts plan [--issue=N] [--max=N]   prints the actions as a JSON array
//   node tools/issue-agent/src/cli.ts context <N> <file>           writes the issue and its discussion as Markdown
//   node tools/issue-agent/src/cli.ts progress <file>              replaces the progress comment (id in
//                                                                  ISSUE_AGENT_PROGRESS_COMMENT) with the file
//
// Node 22.18+ runs it directly (type stripping), so the workflow needs no npm install.
// Needs GITHUB_REPOSITORY and GH_TOKEN (or GITHUB_TOKEN).
import { readFileSync, writeFileSync } from 'node:fs';
import { GitHub } from './github.ts';
import { MARKERS, plan, renderContext } from './state.ts';

const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
if (!repo || !token) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are required');
const gh = new GitHub(repo, token);

const [command, ...args] = process.argv.slice(2);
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
  writeFileSync(file, renderContext(await gh.issue(n), await gh.comments(n)));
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
