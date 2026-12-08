import type { Db, MarkerTuple } from '@aobtd/core';
import type { SearchFilters } from './plan.js';

/** Most matches a search returns (the map's own limit is 5000 per period). */
export const SEARCH_LIMIT = 2000;

export interface Candidate {
  id: number;
  lat: number;
  lng: number;
  fatalities: number | null;
  /** occurred_at, epoch seconds. */
  t: number;
  location: string | null;
  country: string | null;
  aircraft: string | null;
}

/** What the answer step reads about one accident: its facts and the titles of its news reports. */
export interface AccidentContext {
  id: number;
  date: string;
  location: string | null;
  country: string | null;
  aircraft: string | null;
  fatalities: number | null;
  titles: string[];
}

/** LIKE pattern that matches `term` literally anywhere in the text. */
const contains = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * SQL for the filters. Plain `lower(x) LIKE $n` and one parameter per term, no arrays or ILIKE,
 * so it runs the same on PostgreSQL and on TiDB's PostgreSQL-compatible gateway.
 */
export function buildSearchQuery(f: SearchFilters, opts: { useKeywords: boolean; limit?: number }): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const p = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };
  const where = ['a.lat IS NOT NULL'];
  if (f.from) where.push(`a.occurred_at >= ${p(f.from)}`);
  if (f.to) where.push(`a.occurred_at < ${p(f.to)}`);
  if (f.area) {
    where.push(`a.lat BETWEEN ${p(f.area.south)} AND ${p(f.area.north)}`);
    // west > east: the box crosses the antimeridian (e.g. Fiji, Alaska's Aleutians).
    where.push(
      f.area.west <= f.area.east
        ? `a.lng BETWEEN ${p(f.area.west)} AND ${p(f.area.east)}`
        : `(a.lng >= ${p(f.area.west)} OR a.lng <= ${p(f.area.east)})`,
    );
  }
  // The country only narrows a box (a state's box can spill over a border); alone it is the filter.
  if (f.country) where.push(`(a.country IS NULL OR upper(a.country) = ${p(f.country)})`);
  if (f.minFatalities !== null) where.push(`a.fatalities >= ${p(f.minFatalities)}`);
  const titleMatches = (terms: string[]) => {
    const likes = terms.map((t) => `lower(r.title) LIKE ${p(contains(t))}`).join(' OR ');
    return `EXISTS (SELECT 1 FROM articles r WHERE r.accident_id = a.id AND (${likes}))`;
  };
  if (f.aircraft.length > 0) {
    const onColumn = f.aircraft.map((t) => `lower(coalesce(a.aircraft, '')) LIKE ${p(contains(t))}`).join(' OR ');
    where.push(`(${onColumn} OR ${titleMatches(f.aircraft)})`);
  }
  if (opts.useKeywords && f.keywords.length > 0) where.push(titleMatches(f.keywords));

  const text = `SELECT a.id, a.lat, a.lng, a.fatalities, extract(epoch FROM a.occurred_at)::int AS t,
         a.location_name AS location, a.country, a.aircraft
    FROM accidents a
   WHERE ${where.join('\n     AND ')}
   ORDER BY a.occurred_at DESC
   LIMIT ${p(opts.limit ?? SEARCH_LIMIT)}`;
  return { text, values };
}

export async function findCandidates(db: Db, f: SearchFilters, useKeywords: boolean): Promise<Candidate[]> {
  const q = buildSearchQuery(f, { useKeywords });
  const { rows } = await db.query<Candidate>(q.text, q.values);
  return rows;
}

/** Titles of the given accidents, for the grounded answer. One query, at most 3 titles each. */
export async function loadContext(db: Db, candidates: Candidate[]): Promise<AccidentContext[]> {
  if (candidates.length === 0) return [];
  const ids = candidates.map((c) => c.id);
  const { rows } = await db.query<{ accident_id: number; title: string }>(
    `SELECT accident_id, title FROM articles
      WHERE accident_id IN (${ids.map((_, i) => `$${i + 1}`).join(', ')})
      ORDER BY accident_id, published_at`,
    ids,
  );
  const titles = new Map<number, string[]>();
  for (const r of rows) {
    const list = titles.get(r.accident_id) ?? [];
    if (list.length < 3) list.push(r.title);
    titles.set(r.accident_id, list);
  }
  return candidates.map((c) => ({
    id: c.id,
    date: new Date(c.t * 1000).toISOString().slice(0, 10),
    location: c.location,
    country: c.country,
    aircraft: c.aircraft,
    fatalities: c.fatalities,
    titles: titles.get(c.id) ?? [],
  }));
}

export const toMarker = (c: Candidate): MarkerTuple => [
  c.id,
  Math.round(c.lat * 1e4) / 1e4,
  Math.round(c.lng * 1e4) / 1e4,
  c.fatalities ?? -1,
  c.t,
];
