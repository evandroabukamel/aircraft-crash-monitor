/**
 * Scores the question interpreter on apps/api/evals/search.json. Calls Claude once per item
 * (about 24 calls at low effort), so it needs ANTHROPIC_API_KEY and spends tokens:
 *
 *   cd apps/api && npx tsx --env-file=../../.env src/evals/cli.ts [--all] [--min=0.9] [--only=id,id]
 *
 * Only validated items are scored unless --all. With LANGFUSE_* keys each call is traced too
 * (generation `interpret-question`), tagged with the item id.
 */
import { readFileSync } from 'node:fs';
import { propagateAttributes } from '@langfuse/tracing';
import { claudeSearchModel, DEFAULT_SEARCH_MODEL } from '../search/model.js';
import { initTracingFromProcess, shutdownTracing } from '../tracing.js';
import { passed, scoreItem, summarize, type ItemScore, type SearchEvalItem } from './lib.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}`))?.split('=')[1];
const all = args.includes('--all');
const min = Number(flag('min') ?? 0);
const only = flag('only')?.split(',');

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error('ANTHROPIC_API_KEY is not set: the eval calls Claude.');
  process.exit(2);
}

const items = (JSON.parse(readFileSync(new URL('../../evals/search.json', import.meta.url), 'utf8')) as SearchEvalItem[]).filter(
  (i) => (all || i.metadata.validated) && (!only || only.includes(i.id)),
);
if (items.length === 0) {
  console.error('No items to score. Validate items in evals/search.json, or pass --all to score the drafts.');
  process.exit(2);
}

initTracingFromProcess();
const modelId = process.env.SEARCH_MODEL || DEFAULT_SEARCH_MODEL;
const model = claudeSearchModel({ apiKey, model: modelId });
const scores: ItemScore[] = [];
for (const item of items) {
  const plan = await propagateAttributes({ traceName: 'search-eval', tags: ['eval', 'search'], metadata: { item: item.id } }, () =>
    model.interpret(item.input.question, item.input.history ?? [], item.input.today),
  ).catch((err: unknown) => {
    console.log(`ERROR ${item.id}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  const score: ItemScore = plan ? scoreItem(item, plan) : { intent: false };
  scores.push(score);
  const failed = Object.entries(score).filter(([, ok]) => !ok).map(([k]) => k);
  console.log(`${passed(score) ? 'PASS' : 'FAIL'} ${item.id}${failed.length ? `  (${failed.join(', ')})` : ''}`);
  if (!passed(score) && plan) console.log(`     ${JSON.stringify(plan)}`);
}
await shutdownTracing();

const summary = summarize(scores);
console.log(`\nmodel ${modelId}, ${items.length} items`);
for (const [k, v] of Object.entries(summary)) console.log(`${k.padEnd(11)} ${v.pass}/${v.total} (${((100 * v.pass) / v.total).toFixed(0)}%)`);
const rate = summary.items.pass / summary.items.total;
if (rate < min) {
  console.error(`\nItem pass rate ${rate.toFixed(2)} is below --min=${min}`);
  process.exit(1);
}
