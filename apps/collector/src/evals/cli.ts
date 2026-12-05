#!/usr/bin/env node
/**
 * Extractor evals. Usage (from apps/collector):
 *
 *   npm run eval -- draft <export.json> [size=30]   add unvalidated items drafted from a DB export
 *   npm run eval -- run [--all] [--min-f1=0.9]       score the rules on the validated items
 *   npm run eval -- push                             upload the dataset to Langfuse (for review in the UI)
 *   npm run eval -- pull [--force]                   bring items created or edited in Langfuse into the file
 *
 * The dataset is evals/accidents.json (in git: the validations are part of the code review).
 * With LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY set, `run` scores the Langfuse dataset and
 * records a Langfuse experiment linked to its items (one trace and scores per item, plus
 * run-level scores); without them it scores the local file and only prints.
 * No LLM is called: the scorers are deterministic.
 */
import { LangfuseClient } from '@langfuse/client';
import { fileURLToPath } from 'node:url';
import { initTracingFromProcess, shutdownTracing } from '../tracing.js';
import type { DatasetItem } from '@langfuse/core';
import type { Analysis } from '../extract.js';
import {
  draftItems, evaluate, fromRemote, loadDataset, mergeRemote, runExtractor, saveDataset, scoreItem,
  type DbExport, type EvalDataset, type EvalExpected, type EvalItem, type ItemScores, type Report,
} from './lib.js';
import { readFileSync } from 'node:fs';

const DATASET = fileURLToPath(new URL('../../evals/accidents.json', import.meta.url));
const LANGFUSE_DATASET = 'aobtd-extractor';
const hasKeys = () => Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function load(): EvalDataset {
  try {
    return loadDataset(DATASET);
  } catch {
    return {
      name: LANGFUSE_DATASET,
      description: 'News titles about aircraft crashes, validated by a person. Ground truth for extract.ts.',
      items: [],
    };
  }
}

function draft(exportPath: string, size: number) {
  const ds = load();
  const dump = JSON.parse(readFileSync(exportPath, 'utf8')) as DbExport;
  const added = draftItems(dump, size, new Set(ds.items.map((i) => i.id)));
  ds.items.push(...added);
  saveDataset(DATASET, ds);
  console.log(`${added.length} draft items added (${ds.items.length} in total, ${ds.items.filter((i) => i.metadata.validated).length} validated): ${DATASET}`);
}

function print(r: Report) {
  console.log(
    `items ${r.items} | relevance precision ${pct(r.precision)} recall ${pct(r.recall)} F1 ${pct(r.f1)} | ` +
      `location ${pct(r.location)} | fatalities ${pct(r.fatalities)} | aircraft ${pct(r.aircraft)}`,
  );
  const sources = Object.entries(r.sourcePrecision).sort((a, b) => a[1].precision - b[1].precision);
  if (sources.length) console.log(`source precision: ${sources.map(([s, v]) => `${s} ${pct(v.precision)} (${v.items})`).join(', ')}`);
  for (const f of r.failures) console.log(`  ✗ ${f.id} ${f.field}: expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.got)} | ${f.title}`);
}

const expectedOf = (raw: unknown): EvalExpected => {
  const e = (raw ?? {}) as Partial<EvalExpected>;
  return { relevant: Boolean(e.relevant), location: e.location ?? null, fatalities: e.fatalities ?? null, aircraft: e.aircraft ?? null };
};

async function run(all: boolean, minF1: number | undefined) {
  const local = load();
  let langfuse: LangfuseClient | undefined;
  let remote: Array<{ raw: DatasetItem; item: EvalItem }> | undefined;
  if (hasKeys()) {
    // With keys, the Langfuse dataset is what gets scored, so each result links to its item.
    langfuse = new LangfuseClient();
    let ds = await langfuse.dataset.get(local.name).catch(() => null);
    if (!ds) {
      // First run (e.g. the daily workflow right after setup): seed the dataset from the file.
      console.log(`Langfuse dataset "${local.name}" not found: creating it from accidents.json.`);
      await push();
      ds = await langfuse.dataset.get(local.name);
    }
    remote = ds.items.filter((r) => r.status === 'ACTIVE').flatMap((raw) => {
      const item = fromRemote(raw);
      return item ? [{ raw, item }] : [];
    });
    const localById = new Map(local.items.map((i) => [i.id, JSON.stringify([i.input, i.expectedOutput, i.metadata.validated])]));
    const differ = remote.filter(({ item }) => localById.get(item.id) !== JSON.stringify([item.input, item.expectedOutput, item.metadata.validated])).length
      + local.items.filter((i) => !remote!.some((r) => r.item.id === i.id)).length;
    if (differ) console.warn(`Note: Langfuse and accidents.json differ on ${differ} item(s). "eval pull" brings Langfuse edits here, "eval push" sends local ones there.`);
  }

  const pool = remote ? remote.map((r) => r.item) : local.items;
  const items = pool.filter((i) => all || i.metadata.validated);
  if (!items.length) {
    console.log('No validated items yet: set metadata.validated = true after checking each item (or pass --all).');
    return;
  }
  const report = evaluate(items);
  print(report);

  if (langfuse && remote) {
    initTracingFromProcess();
    const chosen = new Set(items.map((i) => i.id));
    const byId = new Map(items.map((i) => [i.id, i]));
    const field = (name: keyof ItemScores) => async ({ output, expectedOutput }: { output: Analysis; expectedOutput?: unknown }) => {
      const value = scoreItem(output, expectedOf(expectedOutput))[name];
      return value === null ? [] : [{ name, value }];
    };
    const result = await langfuse.experiment.run({
      name: 'extractor-rules',
      description: 'Rule-based extract.ts against the validated titles',
      metadata: { validatedOnly: !all, items: items.length },
      data: remote.filter((r) => chosen.has(r.item.id)).map((r) => r.raw),
      // The raw item may come from the UI or a trace: score the normalised input.
      task: async (params) => runExtractor(byId.get((params as DatasetItem).id)!.input),
      evaluators: [field('relevance'), field('location'), field('fatalities'), field('aircraft')],
      runEvaluators: [
        async () => [
          { name: 'precision', value: report.precision },
          { name: 'recall', value: report.recall },
          { name: 'f1', value: report.f1 },
        ],
      ],
    });
    await langfuse.flush();
    await shutdownTracing();
    console.log(result.experimentUrl ? `Langfuse: ${result.experimentUrl}` : 'Langfuse: experiment recorded');
  }

  if (minF1 !== undefined && report.f1 < minF1) {
    console.error(`F1 ${pct(report.f1)} is below --min-f1=${minF1}`);
    process.exitCode = 1;
  }
}

/** Brings items created or edited in Langfuse into accidents.json (the reviewed copy in git). */
async function pull(force: boolean) {
  if (!hasKeys()) throw new Error('Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY (pass the env file with --env-file).');
  const local = load();
  const ds = await new LangfuseClient().dataset.get(local.name);
  const r = mergeRemote(local, ds.items, force);
  saveDataset(DATASET, r.dataset);
  const list = (label: string, ids: string[]) => ids.length && console.log(`${label} (${ids.length}): ${ids.join(', ')}`);
  console.log(`${ds.items.length} items read from Langfuse "${local.name}"; ${r.added.length} added, ${r.updated.length} updated.`);
  list('added', r.added);
  list('updated', r.updated);
  list('kept local (validated here, different in Langfuse; --force takes Langfuse)', r.conflicts);
  list('archived in Langfuse, still in the file', r.archived);
  list('skipped (no input.title)', r.invalid);
  const drafts = r.dataset.items.filter((i) => !i.metadata.validated).length;
  if (drafts) console.log(`${drafts} item(s) still need validation (metadata.validated = true).`);
}

/** Upserts every item (validated or not) by id, so the dataset can be reviewed in the Langfuse UI. */
async function push() {
  if (!hasKeys()) throw new Error('Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY (pass the env file with --env-file).');
  const ds = load();
  const langfuse = new LangfuseClient();
  await langfuse.api.datasets.get(ds.name).catch(() => langfuse.api.datasets.create({ name: ds.name, description: ds.description }));
  for (const item of ds.items) {
    await langfuse.dataset.createItem({
      datasetName: ds.name,
      id: item.id,
      input: item.input,
      expectedOutput: item.expectedOutput,
      metadata: item.metadata,
    });
  }
  console.log(`${ds.items.length} items pushed to the Langfuse dataset "${ds.name}"`);
}

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}`));
const main = async () => {
  if (cmd === 'draft' && args[0]) return draft(args[0], Number(args[1] ?? 30));
  if (cmd === 'run') return run(Boolean(flag('all')), flag('min-f1') ? Number(flag('min-f1')!.split('=')[1]) : undefined);
  if (cmd === 'push') return push();
  if (cmd === 'pull') return pull(Boolean(flag('force')));
  console.error('usage: eval draft <export.json> [size] | eval run [--all] [--min-f1=0.9] | eval push | eval pull [--force]');
  process.exitCode = 2;
};
main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
