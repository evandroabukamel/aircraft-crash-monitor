import type { SearchPlan, SearchTurn } from '@aobtd/core';
import { propagateAttributes } from '@langfuse/tracing';
import type { SearchModel } from '../search/model.js';

/**
 * Evals of the question interpreter (structured output + memory). Each item states only what
 * must hold for the question; fields it leaves out are not scored. All checks are deterministic:
 * the place is scored by points that must (or must not) fall inside the box the model returned,
 * so a reasonable box passes without matching a reference box to the decimal.
 */
export interface SearchEvalItem {
  id: string;
  input: { question: string; today: string; history?: SearchTurn[] };
  expected: {
    intent: SearchPlan['intent'];
    dateFrom?: string | null;
    dateTo?: string | null;
    country?: string | null;
    /** [lat, lng] that must be inside the area. */
    point?: [number, number];
    /** [lat, lng] that must be outside the area. */
    outside?: [number, number];
    /** The question names no place: area must be null. */
    noArea?: boolean;
    /** At least one aircraft term must contain one of these (case-insensitive). */
    aircraftAny?: string[];
    minFatalities?: number | null;
    /** true: a topic and keywords must be set; false: topic must be null. */
    topic?: boolean;
  };
  metadata: { validated: boolean; note?: string };
}

export type Check = 'intent' | 'period' | 'country' | 'area' | 'aircraft' | 'fatalities' | 'topic';
export type ItemScore = Partial<Record<Check, boolean>>;

export function inBox(area: NonNullable<SearchPlan['area']>, [lat, lng]: [number, number]): boolean {
  if (lat < Math.min(area.south, area.north) || lat > Math.max(area.south, area.north)) return false;
  return area.west <= area.east ? lng >= area.west && lng <= area.east : lng >= area.west || lng <= area.east;
}

export function scoreItem(item: SearchEvalItem, plan: SearchPlan): ItemScore {
  const e = item.expected;
  const s: ItemScore = { intent: plan.intent === e.intent };
  if (e.intent === 'unsupported') return s;
  if (e.dateFrom !== undefined || e.dateTo !== undefined) {
    s.period = (e.dateFrom === undefined || plan.dateFrom === e.dateFrom) && (e.dateTo === undefined || plan.dateTo === e.dateTo);
  }
  if (e.country !== undefined) s.country = (plan.country?.toUpperCase() ?? null) === e.country;
  if (e.noArea) s.area = plan.area === null;
  else if (e.point || e.outside) {
    s.area = !!plan.area && (!e.point || inBox(plan.area, e.point)) && (!e.outside || !inBox(plan.area, e.outside));
  }
  if (e.aircraftAny) {
    const terms = plan.aircraft.map((a) => a.toLowerCase());
    s.aircraft = e.aircraftAny.some((want) => terms.some((t) => t.includes(want.toLowerCase())));
  }
  if (e.minFatalities !== undefined) s.fatalities = plan.minFatalities === e.minFatalities;
  if (e.topic !== undefined) s.topic = e.topic ? !!plan.topic && plan.keywords.length > 0 : plan.topic === null;
  return s;
}

export const passed = (s: ItemScore) => Object.values(s).every(Boolean);

/** Share of passing checks per kind, plus the share of items whose every check passed. */
export function summarize(scores: ItemScore[]): Record<Check | 'items', { pass: number; total: number }> {
  const out = {} as Record<Check | 'items', { pass: number; total: number }>;
  const bump = (k: Check | 'items', ok: boolean) => {
    out[k] ??= { pass: 0, total: 0 };
    out[k].total++;
    if (ok) out[k].pass++;
  };
  for (const s of scores) {
    for (const [k, ok] of Object.entries(s)) bump(k as Check, ok);
    bump('items', passed(s));
  }
  return out;
}

/** Which items to score: validated ones (or all), optionally only some ids. */
export const selectItems = (items: SearchEvalItem[], opts: { all?: boolean; only?: string[] }) =>
  items.filter((i) => (opts.all || i.metadata.validated) && (!opts.only || opts.only.includes(i.id)));

/**
 * Runs the interpreter on each item, one at a time, and scores it. A model error scores the item
 * as failed. Each call is traced as `search-eval` with the item id when Langfuse is on.
 */
export async function runSearchEval(items: SearchEvalItem[], model: SearchModel, log: (line: string) => void = console.log) {
  const scores: ItemScore[] = [];
  for (const item of items) {
    const plan = await propagateAttributes({ traceName: 'search-eval', tags: ['eval', 'search'], metadata: { item: item.id } }, () =>
      model.interpret(item.input.question, item.input.history ?? [], item.input.today),
    ).catch((err: unknown) => {
      log(`ERROR ${item.id}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    const score: ItemScore = plan ? scoreItem(item, plan) : { intent: false };
    scores.push(score);
    const failed = Object.entries(score).filter(([, ok]) => !ok).map(([k]) => k);
    log(`${passed(score) ? 'PASS' : 'FAIL'} ${item.id}${failed.length ? `  (${failed.join(', ')})` : ''}`);
    if (!passed(score) && plan) log(`     ${JSON.stringify(plan)}`);
  }
  const summary = summarize(scores);
  for (const [k, v] of Object.entries(summary)) log(`${k.padEnd(11)} ${v.pass}/${v.total} (${((100 * v.pass) / v.total).toFixed(0)}%)`);
  return { scores, summary, passRate: summary.items.pass / summary.items.total };
}
