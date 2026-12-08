/**
 * Scores the question interpreter on apps/api/evals/search.json. Calls Claude once per item
 * (about 24 calls at low effort), so it needs ANTHROPIC_API_KEY and spends tokens:
 *
 *   cd apps/api && npx tsx --env-file=../../.env src/evals/cli.ts [--all] [--min=0.9] [--only=id,id]
 *
 * Only validated items are scored unless --all. With LANGFUSE_* keys each call is traced too.
 */
import { readFileSync } from 'node:fs';
import { initTracingFromProcess, shutdownTracing } from '@aobtd/core';
import { claudeSearchModel, DEFAULT_SEARCH_MODEL } from '../search/model.js';
import { runSearchEval, selectItems, type SearchEvalItem } from './lib.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}`))?.split('=')[1];
const min = Number(flag('min') ?? 0);
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error('ANTHROPIC_API_KEY is not set: the eval calls Claude.');
  process.exit(2);
}
const dataset = JSON.parse(readFileSync(new URL('../../evals/search.json', import.meta.url), 'utf8')) as SearchEvalItem[];
const items = selectItems(dataset, { all: args.includes('--all'), only: flag('only')?.split(',') });
if (items.length === 0) {
  console.error('No items to score. Validate items in evals/search.json, or pass --all to score the drafts.');
  process.exit(2);
}

initTracingFromProcess();
const modelId = process.env.SEARCH_MODEL || DEFAULT_SEARCH_MODEL;
console.log(`model ${modelId}, ${items.length} items`);
const { passRate } = await runSearchEval(items, claudeSearchModel({ apiKey, model: modelId }));
await shutdownTracing();
if (passRate < min) {
  console.error(`\nItem pass rate ${passRate.toFixed(2)} is below --min=${min}`);
  process.exit(1);
}
