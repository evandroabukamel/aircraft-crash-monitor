import {
  last24h, monthRange, type AccidentDetailResponse, type Db, type MarkersResponse, type Range, type StatsResponse,
  type StatusResponse,
} from '@aobtd/core';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { etag } from 'hono/etag';
import { z } from 'zod';
import { consoleErrorLogger, errorRecord, type ErrorLogger } from './errorLog.js';
import { getAccident, getMarkers, getStats, getStatus } from './queries.js';
import { HistorySchema, MAX_QUESTION, type MemoryTurn } from './search/memory.js';
import { SearchModelError } from './search/model.js';
import type { SearchResponse } from './search/service.js';

/**
 * Web-standard (Request -> Response) API, so the same app runs as a Cloudflare Worker
 * and, through @hono/node-server, in Node (Docker). Static files are not served here.
 */

/** Outbound port: what the API reads. `readerFor(db)` is the PostgreSQL implementation. */
export interface AccidentReader {
  markers(range: Range): Promise<MarkersResponse>;
  stats(year: number): Promise<StatsResponse>;
  accident(id: number): Promise<AccidentDetailResponse | null>;
  status(): Promise<StatusResponse>;
  health(): Promise<void>;
}

export const readerFor = (db: Db): AccidentReader => ({
  markers: (range) => getMarkers(db, range),
  stats: (year) => getStats(db, year),
  accident: (id) => getAccident(db, id),
  status: () => getStatus(db),
  health: async () => void (await db.query('SELECT 1')),
});

/** Data changes at most 4 times a day (one collection window every 6h). */
const CACHE = 'public, max-age=300, stale-while-revalidate=600';
const SHORT_CACHE = 'public, max-age=60';

/** Query strings are text: accept only plain integers in range. */
const int = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
const year = int(1900, 2100);

const MarkersQuery = z.strictObject({ period: z.enum(['24h', 'month']), year: year.optional(), month: int(1, 12).optional() });
const StatsQuery = z.strictObject({ year: year.optional() });
const AccidentId = int(1, Number.MAX_SAFE_INTEGER);

/** Parses outside input once, at the edge; a failure becomes a 400. */
function parse<T>(c: Context, schema: z.ZodType<T>, input: unknown): T | Response {
  const result = schema.safeParse(input);
  return result.success ? result.data : c.json({ error: 'Invalid parameters', issues: z.flattenError(result.error).fieldErrors }, 400);
}

/** Comma-separated origins (ALLOWED_ORIGINS) -> list; blanks dropped. */
export const parseOrigins = (value: string | undefined): string[] =>
  (value ?? '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);

export interface ApiOptions {
  /** Sites on another origin allowed to call the API from the browser (CORS). Empty: same origin only. */
  allowedOrigins?: string[];
  /** Where errors go; console.error by default (Workers Logs / Logpush on Cloudflare). */
  logError?: ErrorLogger;
  /** Natural-language search (POST /api/search). Absent when no LLM key is configured: the route answers 503. */
  search?: SearchPort;
}

/** Inbound port of the search route. */
export interface SearchPort {
  run(question: string, history: MemoryTurn[]): Promise<SearchResponse>;
  /** Spends one unit of the caller's quota; false means "too many requests". Absent: no limit. */
  allow?(callerKey: string): Promise<boolean>;
}

const SearchBody = z.strictObject({
  question: z.string().trim().min(3).max(MAX_QUESTION),
  history: HistorySchema.default([]),
});

export function createApi(reader: AccidentReader, now: () => Date = () => new Date(), options: ApiOptions = {}): Hono {
  const app = new Hono();
  const logError = options.logError ?? consoleErrorLogger;
  // Request start, for the error's duration (no Hono context variables: the app type stays plain).
  const startedAt = new WeakMap<Request, number>();
  app.use('/api/*', async (c, next) => {
    startedAt.set(c.req.raw, Date.now());
    await next();
  });
  const origins = options.allowedOrigins ?? [];
  if (origins.length > 0) app.use('/api/*', cors({ origin: origins, allowMethods: ['GET', 'HEAD', 'POST', 'OPTIONS'], allowHeaders: ['content-type'], maxAge: 86400 }));
  app.use('/api/*', etag());

  app.get('/api/accidents', async (c) => {
    const q = parse(c, MarkersQuery, c.req.query());
    if (q instanceof Response) return q;
    const t = now();
    const range =
      q.period === '24h'
        ? last24h(t)
        : // Without year and month: the current month; with a year only: the whole year.
          monthRange(q.year ?? t.getUTCFullYear(), q.year === undefined && q.month === undefined ? t.getUTCMonth() + 1 : q.month);
    // "Last 24h" is a moving window: shorter cache.
    c.header('cache-control', q.period === '24h' ? SHORT_CACHE : CACHE);
    return c.json(await reader.markers(range));
  });

  app.get('/api/stats', async (c) => {
    const q = parse(c, StatsQuery, c.req.query());
    if (q instanceof Response) return q;
    c.header('cache-control', SHORT_CACHE);
    return c.json(await reader.stats(q.year ?? now().getUTCFullYear()));
  });

  app.get('/api/accidents/:id', async (c) => {
    const id = parse(c, AccidentId, c.req.param('id'));
    if (id instanceof Response) return id;
    const accident = await reader.accident(id);
    if (!accident) return c.json({ error: 'Accident not found' }, 404);
    c.header('cache-control', CACHE);
    return c.json(accident);
  });

  app.get('/api/status', async (c) => {
    c.header('cache-control', CACHE);
    return c.json(await reader.status());
  });

  app.post('/api/search', async (c) => {
    // Every search costs LLM tokens: never cached, and limited per caller when a limiter is set.
    c.header('cache-control', 'no-store');
    const search = options.search;
    if (!search) return c.json({ error: 'Search is not configured' }, 503);
    const body = parse(c, SearchBody, await c.req.json().catch(() => null));
    if (body instanceof Response) return body;
    const caller = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'anonymous';
    if (search.allow && !(await search.allow(caller))) return c.json({ error: 'Too many searches, try again in a minute' }, 429);
    try {
      return c.json(await search.run(body.question, body.history));
    } catch (err) {
      if (!(err instanceof SearchModelError)) throw err;
      logError(errorRecord(err, 'handler', c.req.raw, startedAt.get(c.req.raw)));
      return err.reason === 'refusal'
        ? c.json({ error: 'Question not supported' }, 422)
        : c.json({ error: 'Search is temporarily unavailable' }, 502);
    }
  });

  app.get('/api/health', async (c) => {
    await reader.health();
    return c.json({ ok: true });
  });

  // A route, not app.notFound: it must still answer when this app is mounted in the Node site.
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));
  // Logged for the operator; the client never sees database details, only the request id to quote.
  app.onError((err, c) => {
    const record = errorRecord(err, 'handler', c.req.raw, startedAt.get(c.req.raw));
    logError(record);
    return c.json({ error: 'Internal error', ...(record.request?.ray ? { requestId: record.request.ray } : {}) }, 500);
  });
  return app;
}
