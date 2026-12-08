import type { SearchPlan as SearchPlanContract } from '@aobtd/core';
import { z } from 'zod';

/**
 * Structured output of the question interpreter: the filters the LLM extracts from a question
 * such as "quais acidentes aconteceram em Minas Gerais em 2025?". The database is queried with
 * these filters only, so the LLM never writes SQL and never invents accidents.
 *
 * Structured outputs support a subset of JSON Schema (no numeric ranges, no string formats), so
 * the schema sent to the model is loose and `normalizePlan` enforces the ranges afterwards.
 */
export const SearchPlanSchema = z.object({
  /** `search` for questions about aircraft accidents; `unsupported` for anything else. */
  intent: z.enum(['search', 'unsupported']),
  /** Area the question names, as a bounding box in decimal degrees (west > east crosses the antimeridian). */
  area: z
    .object({
      name: z.string(),
      south: z.number(),
      west: z.number(),
      north: z.number(),
      east: z.number(),
    })
    .nullable(),
  /** ISO 3166-1 alpha-2 code when the area is a whole country (or lies inside one), e.g. "BR". */
  country: z.string().nullable(),
  /** First day of the period, inclusive (YYYY-MM-DD, UTC). */
  dateFrom: z.string().nullable(),
  /** Day after the period, exclusive (YYYY-MM-DD, UTC). */
  dateTo: z.string().nullable(),
  /**
   * Aircraft make, model or category the question asks for, written as news titles would write it,
   * in each title language when it is a common noun: ["Cessna"], ["Boeing 737"],
   * ["helicopter", "helicóptero", "hélicoptère", "hubschrauber", "helikopter"]. Empty when not asked.
   */
  aircraft: z.array(z.string()),
  /** Only accidents with at least this many deaths ("fatal" = 1). */
  minFatalities: z.number().nullable(),
  /** What the question asks about beyond place, time, aircraft and deaths, e.g. "bad weather", or null. */
  topic: z.string().nullable(),
  /** Words for `topic` in the languages of the titles (PT, EN, ES, FR, DE, NO, SV, DA), lowercase, at most 12. */
  keywords: z.array(z.string()),
});

export type SearchPlan = z.infer<typeof SearchPlanSchema>;

/** Compile-time check: the schema and the contract shared with the site describe the same object. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const planMatchesContract: Same<SearchPlan, SearchPlanContract> = true;

/** Filters the database query accepts, after validation. */
export interface SearchFilters {
  area: { south: number; west: number; north: number; east: number } | null;
  country: string | null;
  from: Date | null;
  to: Date | null;
  aircraft: string[];
  minFatalities: number | null;
  keywords: string[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function day(value: string | null): Date | null {
  if (!value || !DAY.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Distinct lowercase terms within the length limits, at most `max`. */
const terms = (list: string[], minLen: number, maxLen: number, max: number) =>
  [...new Set(list.map((k) => k.trim().toLowerCase()).filter((k) => k.length >= minLen && k.length <= maxLen))].slice(0, max);

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * Turns the model's plan into safe query filters: drops out-of-range values instead of trusting
 * them, swaps reversed dates, and caps text lengths. Never throws.
 */
export function normalizePlan(plan: SearchPlan): SearchFilters {
  let area: SearchFilters['area'] = null;
  if (plan.area) {
    const { south, west, north, east } = plan.area;
    if ([south, west, north, east].every(Number.isFinite)) {
      const s = clamp(Math.min(south, north), -90, 90);
      const n = clamp(Math.max(south, north), -90, 90);
      area = { south: s, north: n, west: clamp(west, -180, 180), east: clamp(east, -180, 180) };
    }
  }
  let from = day(plan.dateFrom);
  let to = day(plan.dateTo);
  if (from && to && from > to) [from, to] = [to, from];
  if (from && to && from.getTime() === to.getTime()) to = new Date(to.getTime() + 24 * 3600_000);

  const country = plan.country && /^[A-Za-z]{2}$/.test(plan.country) ? plan.country.toUpperCase() : null;
  const aircraft = terms(plan.aircraft, 2, 60, 8);
  const minFatalities =
    plan.minFatalities !== null && Number.isFinite(plan.minFatalities) && plan.minFatalities > 0
      ? Math.min(1000, Math.floor(plan.minFatalities))
      : null;
  const keywords = plan.topic ? terms(plan.keywords, 3, 40, 12) : [];

  return { area, country, from, to, aircraft, minFatalities, keywords };
}
