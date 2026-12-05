#!/usr/bin/env node
/**
 * Extractor evals. Usage (from apps/collector):
 *
 *   npm run eval -- draft <export.json> [size=30]   add unvalidated items drafted from a DB export
 *   npm run eval -- run [--all] [--min-f1=0.9]       score the rules on the validated items
 *   npm run eval -- push                             upload the dataset to Langfuse (for review in the UI)
 *
 * The dataset is evals/accidents.json (in git: the validations are part of the code review).
 * With LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY set, `run` is recorded as a Langfuse
 * experiment (one trace and scores per item, plus run-level scores); without them it only prints.
 * No LLM is called: the scorers are deterministic.
 */
import { LangfuseClient } from '@langfuse/client';
import { fileURLToPath } from 'node:url';
import { initTracingFromProcess, shutdownTracing } from '../tracing.js';
import {
  draftItems, evaluate, loadDataset, runExtractor, saveDataset, scoreItem,
  type DbExport, type EvalDataset, type EvalExpected, type EvalInput, type EvalItem, type Report,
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

async function run(all: boolean, minF1: number | undefined) {
  const items = load().items.filter((i) => all || i.metadata.validated);
  if (!items.length) {
    console.log('No validated items yet: set metadata.validated = true after checking each item (or pass --all).');
    return;
  }
  const report = evaluate(items);
  print(report);

  if (hasKeys()) {
    initTracingFromProcess();
    const langfuse = new LangfuseClient();
    const field = (name: keyof ReturnType<typeof scoreItem>) => async ({ output, expectedOutput }: { output: ReturnType<typeof runExtractor>; expectedOutput?: EvalExpected }) => {
      const value = scoreItem(output, expectedOutput!)[name];
      return value === null ? [] : [{ name, value }];
    };
    const result = await langfuse.experiment.run<EvalInput, EvalExpected>({
      name: 'extractor-rules',
      description: 'Rule-based extract.ts against the validated titles',
      metadata: { validatedOnly: !all, items: items.length },
      data: items.map((i: EvalItem) => ({ input: i.input, expectedOutput: i.expectedOutput, metadata: { id: i.id, source: i.input.source } })),
      task: async ({ input }) => runExtractor(input as EvalInput),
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
  console.error('usage: eval draft <export.json> [size] | eval run [--all] [--min-f1=0.9] | eval push');
  process.exitCode = 2;
};
main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
