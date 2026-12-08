import type { Db, Embedder, SourceRow } from '@aobtd/core';
import { propagateAttributes, startActiveObservation } from '@langfuse/tracing';
import { embedPending } from './embeddings.js';
import { analyzeItem, cleanTitle, extractOccurredAt } from './extract.js';
import type { Geocoder } from './geocode.js';
import { fetchText, type FetchFn } from './http.js';
import { parseAsnList } from './parsers/asn.js';
import { parseFeed } from './parsers/rss.js';
import type { RawItem } from './parsers/types.js';
import { isDue, periodStart } from './schedule.js';
import { knownUrls, saveArticle } from './store.js';

export interface ScanDeps {
  db: Db;
  geocoder: Geocoder;
  fetchFn?: FetchFn;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Workers AI embedder: when set, accidents are embedded for the semantic search after each scan. */
  embedder?: Embedder;
}

export interface ScanSummary {
  source: string;
  status: 'ok' | 'not_modified' | 'error' | 'skipped';
  seen: number;
  relevant: number;
  newArticles: number;
  newAccidents: number;
  unlocated: number;
  error?: string;
}

/** Items older than this are ignored: the monitor covers the present, not history. */
const MAX_AGE_DAYS = 7;

export async function loadSources(db: Db): Promise<SourceRow[]> {
  const { rows } = await db.query<SourceRow>('SELECT * FROM sources ORDER BY scan_slot, id');
  return rows;
}

/**
 * Claims the source for this period atomically: if another process already scanned it
 * (or is scanning it) in this period, returns false. Ensures one daily scan per source.
 */
export async function claimSource(db: Db, source: SourceRow, now: Date, force = false): Promise<boolean> {
  const res = await db.query(
    `UPDATE sources SET last_scan_at = $2
      WHERE id = $1 AND ($4::boolean OR last_scan_at IS NULL OR last_scan_at < $3)`,
    [source.id, now, periodStart(source.scan_slot, now), force],
  );
  return res.rowCount === 1;
}

function parse(source: SourceRow, body: string): RawItem[] {
  return source.parser === 'asn_html' ? parseAsnList(body, source.feed_url) : parseFeed(body);
}

async function locate(geocoder: Geocoder, candidates: string[]) {
  for (const place of candidates.slice(0, 3)) {
    const hit = await geocoder.geocode(place);
    if (hit) return { place, ...hit };
  }
  return null;
}

/** Backfill options: another URL of the same source and another date window. */
export interface ScanOptions {
  /** Alternative URL (e.g. a Google News search limited to a period). Turns off the conditional GET. */
  url?: string;
  /** Items before this date are ignored. Default: the last MAX_AGE_DAYS days. */
  since?: Date;
  /** Langfuse tag for what started the scan. Default: 'backfill' with `url`, else 'manual'. */
  trigger?: 'scheduled' | 'backfill' | 'manual';
  /** Langfuse session that groups the traces of one batch (cron tick, backfill run). */
  sessionId?: string;
}

export async function scanSource(deps: ScanDeps, source: SourceRow, opts: ScanOptions = {}): Promise<ScanSummary> {
  const trigger = opts.trigger ?? (opts.url ? 'backfill' : 'manual');
  // One trace per source scan; a batch of scans (cron tick, backfill run) shares a session.
  return propagateAttributes(
    {
      traceName: 'scan-source',
      sessionId: opts.sessionId,
      tags: ['collector', trigger],
      metadata: { source: source.slug, parser: source.parser, scanSlot: source.scan_slot },
    },
    () =>
      startActiveObservation('scan-source', async (root) => {
        root.update({ input: { source: source.slug, url: opts.url ?? source.feed_url, since: opts.since?.toISOString() } });
        const summary = await scanSourceTraced(deps, source, opts);
        root.update({
          output: formatSummary(summary),
          metadata: { summary },
          level: summary.status === 'error' ? 'ERROR' : 'DEFAULT',
          statusMessage: summary.error,
        });
        return summary;
      }),
  );
}

async function scanSourceTraced(deps: ScanDeps, source: SourceRow, opts: ScanOptions): Promise<ScanSummary> {
  const { db, geocoder } = deps;
  const now = deps.now?.() ?? new Date();
  const summary: ScanSummary = {
    source: source.slug, status: 'ok', seen: 0, relevant: 0, newArticles: 0, newAccidents: 0, unlocated: 0,
  };
  const run = await db.query<{ id: number }>(
    `INSERT INTO scan_runs (source_id, status) VALUES ($1, 'running') RETURNING id`,
    [source.id],
  );
  const runId = run.rows[0]!.id;

  try {
    const url = opts.url ?? source.feed_url;
    const res = await startActiveObservation(
      'fetch-feed',
      async (obs) => {
        obs.update({ input: { url } });
        const r = await fetchText(url, {
          etag: opts.url ? null : source.etag,
          lastModified: opts.url ? null : source.last_modified,
          fetchFn: deps.fetchFn,
        });
        obs.update({ output: { status: r.status, bytes: r.status === 'ok' ? r.body.length : 0 } });
        return r;
      },
      { asType: 'retriever' },
    );
    if (res.status === 'not_modified') {
      summary.status = 'not_modified';
    } else {
      const minDate = opts.since?.getTime() ?? now.getTime() - MAX_AGE_DAYS * 24 * 3600_000;
      const items = parse(source, res.body).filter(
        (i) => (i.occurredAt ?? i.publishedAt ?? now).getTime() >= minDate,
      );
      summary.seen = items.length;
      const known = await knownUrls(db, items.map((i) => i.url));

      for (const item of items) {
        if (known.has(item.url)) continue;
        await startActiveObservation('analyze-article', async (obs) => {
          obs.update({ input: { title: item.title, publishedAt: item.publishedAt?.toISOString() }, metadata: { url: item.url } });
          const a = analyzeItem(item);
          obs.update({ output: { verdict: a.verdict, locations: a.locations, fatalities: a.fatalities, aircraft: a.aircraft } });
          if (!a.relevant) return;
          summary.relevant++;

          const where = await startActiveObservation(
            'geocode-location',
            async (tool) => {
              tool.update({ input: { candidates: a.locations.slice(0, 3) } });
              const hit = await locate(geocoder, a.locations);
              tool.update({ output: hit });
              return hit;
            },
            { asType: 'tool' },
          );
          if (!where) {
            summary.unlocated++;
            obs.update({ metadata: { url: item.url, outcome: 'unlocated' } });
            return;
          }
          const text = `${cleanTitle(item.title)}. ${item.summary ?? ''}`;
          const saved = await saveArticle(
            db,
            {
              occurredAt: item.occurredAt ?? extractOccurredAt(text, item.publishedAt, now),
              location: where.place,
              lat: where.lat,
              lng: where.lng,
              country: where.country,
              aircraft: a.aircraft,
              fatalities: a.fatalities,
            },
            { sourceId: source.id, url: item.url, title: item.title, publishedAt: item.publishedAt },
          );
          const outcome = !saved ? 'duplicate' : saved.created ? 'new_accident' : 'merged';
          obs.update({ metadata: { url: item.url, outcome, country: where.country } });
          if (saved) {
            summary.newArticles++;
            if (saved.created) summary.newAccidents++;
          }
        });
      }
    }
    if (!opts.url) {
      await db.query(
        `UPDATE sources SET etag = $2, last_modified = $3, last_status = $4, last_error = NULL WHERE id = $1`,
        [source.id, res.etag, res.lastModified, summary.status],
      );
    }
  } catch (err) {
    summary.status = 'error';
    summary.error = err instanceof Error ? err.message : String(err);
    await db.query(`UPDATE sources SET last_status = 'error', last_error = $2 WHERE id = $1`, [source.id, summary.error]);
  }

  await db.query(
    `UPDATE scan_runs SET finished_at = now(), status = $2, items_seen = $3, items_new = $4, error = $5 WHERE id = $1`,
    [runId, summary.status, summary.seen, summary.newArticles, summary.error ?? null],
  );
  deps.log?.(formatSummary(summary));
  return summary;
}

/** Scans, one by one, the sources whose daily window has come and that were not scanned yet in the period. */
export async function runDueScans(deps: ScanDeps): Promise<ScanSummary[]> {
  const now = deps.now?.() ?? new Date();
  const sessionId = `scheduled-${now.toISOString().slice(0, 13)}h`;
  const results: ScanSummary[] = [];
  for (const source of await loadSources(deps.db)) {
    if (!source.enabled || !isDue(source.scan_slot, source.last_scan_at, now)) continue;
    if (!(await claimSource(deps.db, source, now))) continue;
    results.push(await scanSource(deps, source, { trigger: 'scheduled', sessionId }));
  }
  if (deps.embedder && results.some((r) => r.newArticles > 0)) {
    // Best effort: the map does not depend on embeddings, so a failure here never fails the scan.
    try {
      const { embedded } = await embedPending(deps.db, deps.embedder, 100);
      deps.log?.(`embeddings: ${embedded} accident(s)`);
    } catch (err) {
      deps.log?.(`embeddings failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return results;
}

/** One short line per source: keeps MCP replies small (saves tokens). */
export function formatSummary(s: ScanSummary): string {
  if (s.status === 'error') return `${s.source}: error (${s.error})`;
  if (s.status === 'not_modified') return `${s.source}: nothing new`;
  if (s.status === 'skipped') return `${s.source}: already scanned in this period`;
  return `${s.source}: ${s.seen} items, ${s.relevant} relevant, ${s.newArticles} new articles, ${s.newAccidents} new accidents, ${s.unlocated} without location`;
}
