/**
 * Evals for the rule-based extractor: a dataset of real news titles, validated by a person,
 * and scorers that compare `analyzeItem` with what the person said is right.
 *
 * The loop: export -> draft items (prefilled with what the pipeline stored) -> a person
 * validates or corrects each item -> `eval` scores the current rules -> fix the rules in
 * extract.ts (with a test) -> `eval` again. Validated items never change once validated, so
 * every correction keeps guarding the rules against regressions.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { analyzeItem, type Analysis } from '../extract.js';

export interface EvalInput {
  /** The title exactly as the feed gave it (with the " - Outlet" suffix). */
  title: string;
  /** Source slug (`sources.slug`). */
  source: string;
  publishedAt?: string;
}

/** Ground truth, judged from the title alone (what a reader of the title could know). */
export interface EvalExpected {
  /** A real, recent crash of a manned aircraft. Follow-ups (reports, funerals, lawsuits) are false. */
  relevant: boolean;
  /** Most specific place in the title (city, region or country), or null when the title has none. */
  location: string | null;
  /** Deaths stated in the title, or null when it doesn't say. */
  fatalities: number | null;
  /** Make and model in the title (e.g. "Cessna 172"), or null. */
  aircraft: string | null;
}

export interface EvalItem {
  id: string;
  input: EvalInput;
  expectedOutput: EvalExpected;
  metadata: {
    /** false until a person has checked expectedOutput. Only validated items are scored. */
    validated: boolean;
    /** Free text from the reviewer: why the item is tricky, what was corrected. */
    note?: string;
    accidentId?: string;
    url?: string;
    /** What the pipeline stored for the accident when the item was drafted. */
    stored?: { location: string | null; country: string | null; fatalities: number | null; aircraft: string | null; occurredAt: string };
  };
}

export interface EvalDataset {
  name: string;
  description: string;
  items: EvalItem[];
}

export const loadDataset = (path: string): EvalDataset => JSON.parse(readFileSync(path, 'utf8')) as EvalDataset;
export const saveDataset = (path: string, ds: EvalDataset) => writeFileSync(path, `${JSON.stringify(ds, null, 2)}\n`);

/** The task under evaluation: the same function the scanner runs. */
export const runExtractor = (input: EvalInput): Analysis =>
  analyzeItem({ title: input.title, publishedAt: input.publishedAt ? new Date(input.publishedAt) : undefined });

const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();

export interface ItemScores {
  /** 1 when the relevance decision is right. */
  relevance: number;
  /** null when the item is not relevant (nothing to extract). */
  location: number | null;
  fatalities: number | null;
  aircraft: number | null;
}

/**
 * Location: right when the expected place is among the first 3 candidates (the ones the
 * scanner geocodes), comparing without accents or case, and allowing "Austin" for "Austin, Texas".
 */
export function scoreItem(output: Analysis, expected: EvalExpected): ItemScores {
  const relevance = Number(output.relevant === expected.relevant);
  if (!expected.relevant) return { relevance, location: null, fatalities: null, aircraft: null };
  const want = expected.location && fold(expected.location);
  const location = want
    ? Number(output.locations.slice(0, 3).some((c) => fold(c) === want || fold(c).startsWith(`${want},`) || want.startsWith(`${fold(c)},`)))
    : Number(output.locations.length === 0);
  const fatalities = Number((output.fatalities ?? null) === expected.fatalities);
  const aircraft = Number(fold(output.aircraft ?? '') === fold(expected.aircraft ?? ''));
  return { relevance, location, fatalities, aircraft };
}

export interface Report {
  items: number;
  precision: number;
  recall: number;
  f1: number;
  location: number;
  fatalities: number;
  aircraft: number;
  /** Share of stored-as-relevant items a person confirmed as relevant, per source. */
  sourcePrecision: Record<string, { items: number; precision: number }>;
  failures: Array<{ id: string; title: string; field: keyof ItemScores; expected: unknown; got: unknown }>;
}

const ratio = (a: number, b: number) => (b === 0 ? 1 : a / b);
const mean = (xs: Array<number | null>) => {
  const v = xs.filter((x): x is number => x !== null);
  return ratio(v.reduce((a, b) => a + b, 0), v.length);
};

export function evaluate(items: EvalItem[]): Report {
  let tp = 0, fp = 0, fn = 0;
  const scored = items.map((item) => {
    const output = runExtractor(item.input);
    const scores = scoreItem(output, item.expectedOutput);
    if (output.relevant && item.expectedOutput.relevant) tp++;
    if (output.relevant && !item.expectedOutput.relevant) fp++;
    if (!output.relevant && item.expectedOutput.relevant) fn++;
    return { item, output, scores };
  });
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);

  const sourcePrecision: Report['sourcePrecision'] = {};
  for (const { item } of scored.filter((s) => s.item.metadata.stored)) {
    const s = (sourcePrecision[item.input.source] ??= { items: 0, precision: 0 });
    s.precision = (s.precision * s.items + Number(item.expectedOutput.relevant)) / (s.items + 1);
    s.items++;
  }

  const got = (o: Analysis, field: keyof ItemScores) =>
    field === 'relevance' ? o.relevant : field === 'location' ? o.locations.slice(0, 3) : (o[field] ?? null);
  const want = (e: EvalExpected, field: keyof ItemScores) => (field === 'relevance' ? e.relevant : e[field]);
  const failures = scored.flatMap(({ item, output, scores }) =>
    (Object.keys(scores) as Array<keyof ItemScores>)
      .filter((f) => scores[f] === 0)
      .map((field) => ({ id: item.id, title: item.input.title, field, expected: want(item.expectedOutput, field), got: got(output, field) })),
  );

  return {
    items: items.length,
    precision,
    recall,
    f1: ratio(2 * precision * recall, precision + recall),
    location: mean(scored.map((s) => s.scores.location)),
    fatalities: mean(scored.map((s) => s.scores.fatalities)),
    aircraft: mean(scored.map((s) => s.scores.aircraft)),
    sourcePrecision,
    failures,
  };
}

// ---------------------------------------------------------------------------------------------
// Drafting items from a database export (reports/export-YYYY.json, see build-dataset.ts).

export interface ExportedAccident {
  id: string;
  occurred_at: string;
  location_name: string | null;
  country: string | null;
  aircraft: string | null;
  fatalities: number | null;
}
export interface ExportedArticle {
  accident_id: string;
  url: string;
  title: string;
  published_at: string | null;
  slug: string;
}
export interface DbExport {
  accidents: ExportedAccident[];
  articles: ExportedArticle[];
}

/** Small deterministic hash, so the same export always yields the same sample. */
const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);

/**
 * Picks `size` accidents spread over the months (in proportion to how many each month has)
 * and over the sources (a source not used yet wins), one article per accident.
 */
export function draftItems(dump: DbExport, size: number, skip = new Set<string>()): EvalItem[] {
  const firstArticle = new Map<string, ExportedArticle>();
  for (const a of dump.articles) if (!firstArticle.has(a.accident_id)) firstArticle.set(a.accident_id, a);
  const pool = dump.accidents.filter((a) => firstArticle.has(a.id) && !skip.has(`acc-${a.id}`));
  const byMonth = new Map<string, ExportedAccident[]>();
  for (const a of pool) {
    const m = a.occurred_at.slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), a]);
  }
  const months = [...byMonth.keys()].sort((a, b) => a.localeCompare(b));
  const quota = new Map(months.map((m) => [m, Math.max(1, Math.round((size * byMonth.get(m)!.length) / pool.length))]));
  const usedSources = new Map<string, number>();
  const picked: ExportedAccident[] = [];
  for (const m of months) {
    const candidates = [...byMonth.get(m)!].sort((a, b) => hash(a.id) - hash(b.id));
    for (let i = 0; i < quota.get(m)! && candidates.length; i++) {
      candidates.sort((a, b) => (usedSources.get(firstArticle.get(a.id)!.slug) ?? 0) - (usedSources.get(firstArticle.get(b.id)!.slug) ?? 0));
      const a = candidates.shift()!;
      const slug = firstArticle.get(a.id)!.slug;
      usedSources.set(slug, (usedSources.get(slug) ?? 0) + 1);
      picked.push(a);
    }
  }
  // Rounding can leave the sample short: top it up with the remaining accidents, in hash order.
  const rest = pool.filter((a) => !picked.includes(a)).sort((a, b) => hash(a.id) - hash(b.id));
  picked.push(...rest.slice(0, Math.max(0, size - picked.length)));
  return picked.slice(0, size).map((a) => {
    const art = firstArticle.get(a.id)!;
    return {
      id: `acc-${a.id}`,
      input: { title: art.title, source: art.slug, ...(art.published_at ? { publishedAt: art.published_at } : {}) },
      // Prefilled with what the pipeline concluded: the reviewer only fixes what is wrong.
      expectedOutput: {
        relevant: true,
        location: a.location_name,
        fatalities: a.fatalities,
        aircraft: a.aircraft,
      },
      metadata: {
        validated: false,
        note: '',
        accidentId: a.id,
        url: art.url,
        stored: { location: a.location_name, country: a.country, fatalities: a.fatalities, aircraft: a.aircraft, occurredAt: a.occurred_at },
      },
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Syncing with a Langfuse dataset (see cli.ts `pull` and `run`).

/** The fields `pull` reads from a Langfuse dataset item. */
export interface RemoteItem {
  id: string;
  status: 'ACTIVE' | 'ARCHIVED';
  input?: unknown;
  expectedOutput?: unknown;
  metadata?: unknown;
  sourceTraceId?: string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Turns a Langfuse dataset item into an eval item. Items made in the Langfuse UI, or added
 * from an `analyze-article` trace, may lack fields: the title is required (null when missing),
 * the source defaults to "langfuse", and an incomplete expected output is prefilled from the
 * current rules and left unvalidated, so a person still has to check it.
 */
export function fromRemote(remote: RemoteItem): EvalItem | null {
  const input = isObject(remote.input) ? remote.input : {};
  const meta = isObject(remote.metadata) ? remote.metadata : {};
  const title = str(input.title);
  if (!title) return null;
  const evalInput: EvalInput = {
    title,
    source: str(input.source) ?? str(meta.source) ?? 'langfuse',
    ...(str(input.publishedAt) ? { publishedAt: str(input.publishedAt)! } : {}),
  };
  const exp = isObject(remote.expectedOutput) ? remote.expectedOutput : null;
  const complete = exp !== null && typeof exp.relevant === 'boolean'
    && ['location', 'fatalities', 'aircraft'].every((k) => k in exp);
  let expectedOutput: EvalExpected;
  if (complete) {
    expectedOutput = { relevant: exp.relevant as boolean, location: str(exp.location), fatalities: num(exp.fatalities), aircraft: str(exp.aircraft) };
  } else {
    const out = runExtractor(evalInput);
    expectedOutput = { relevant: out.relevant, location: out.locations[0] ?? null, fatalities: out.fatalities ?? null, aircraft: out.aircraft ?? null };
  }
  return {
    id: remote.id,
    input: evalInput,
    expectedOutput,
    metadata: {
      ...(meta as Partial<EvalItem['metadata']>),
      validated: complete && meta.validated === true,
      note: str(meta.note) ?? (remote.sourceTraceId ? `Added from trace ${remote.sourceTraceId}` : ''),
    },
  };
}

export interface PullResult {
  dataset: EvalDataset;
  added: string[];
  updated: string[];
  /** Local item validated, remote different: kept local (use --force to take the remote one). */
  conflicts: string[];
  /** Archived in Langfuse: left in the file, listed so a person can decide. */
  archived: string[];
  /** Remote items without a title: skipped. */
  invalid: string[];
}

const same = (a: EvalItem, b: EvalItem) =>
  JSON.stringify([a.input, a.expectedOutput, a.metadata.validated]) === JSON.stringify([b.input, b.expectedOutput, b.metadata.validated]);

/**
 * Merges Langfuse items into the local dataset. A validated local item is ground truth: a
 * different remote copy never replaces it unless `force` is set (the person edited it in the UI
 * on purpose). Nothing is deleted.
 */
export function mergeRemote(local: EvalDataset, remote: RemoteItem[], force = false): PullResult {
  const items = [...local.items];
  const index = new Map(items.map((item, i) => [item.id, i]));
  const result: Omit<PullResult, 'dataset'> = { added: [], updated: [], conflicts: [], archived: [], invalid: [] };
  for (const r of remote) {
    if (r.status === 'ARCHIVED') {
      if (index.has(r.id)) result.archived.push(r.id);
      continue;
    }
    const item = fromRemote(r);
    if (!item) {
      result.invalid.push(r.id);
      continue;
    }
    const at = index.get(r.id);
    if (at === undefined) {
      index.set(item.id, items.push(item) - 1);
      result.added.push(item.id);
      continue;
    }
    const current = items[at]!;
    if (same(current, item)) continue;
    if (current.metadata.validated && !force) {
      result.conflicts.push(item.id);
      continue;
    }
    // Keep local-only metadata (e.g. what the database stored) under the remote values.
    items[at] = { ...item, metadata: { ...current.metadata, ...item.metadata } };
    result.updated.push(item.id);
  }
  return { dataset: { ...local, items }, ...result };
}
