import Anthropic from '@anthropic-ai/sdk';
import { encodeVector, type Db, type Embedder } from '@aobtd/core';
import { describe, expect, it, vi } from 'vitest';
import { createApi, type AccidentReader, type SearchPort } from '../src/app.js';
import { MAX_TURNS, memoryMessages, type MemoryTurn } from '../src/search/memory.js';
import { claudeSearchModel, SearchModelError, type SearchModel } from '../src/search/model.js';
import { normalizePlan, type SearchPlan } from '../src/search/plan.js';
import { buildSearchQuery, type Candidate } from '../src/search/retrieve.js';
import { pickContext, searchAccidents } from '../src/search/service.js';

const EMPTY: SearchPlan = {
  intent: 'search', area: null, country: null, dateFrom: null, dateTo: null,
  aircraft: [], minFatalities: null, topic: null, keywords: [],
};
const plan = (p: Partial<SearchPlan>): SearchPlan => ({ ...EMPTY, ...p });
const MINAS = { name: 'Minas Gerais', south: -22.9, west: -51.1, north: -14.2, east: -39.8 };

describe('normalizePlan', () => {
  it('turns days into UTC dates and keeps the end exclusive', () => {
    const f = normalizePlan(plan({ dateFrom: '2025-01-01', dateTo: '2026-01-01' }));
    expect(f.from).toEqual(new Date('2025-01-01T00:00:00Z'));
    expect(f.to).toEqual(new Date('2026-01-01T00:00:00Z'));
  });

  it('swaps reversed dates, widens a single day and drops malformed ones', () => {
    expect(normalizePlan(plan({ dateFrom: '2025-03-01', dateTo: '2025-02-01' })).from).toEqual(new Date('2025-02-01T00:00:00Z'));
    expect(normalizePlan(plan({ dateFrom: '2025-03-01', dateTo: '2025-03-01' })).to).toEqual(new Date('2025-03-02T00:00:00Z'));
    expect(normalizePlan(plan({ dateFrom: 'March 2025', dateTo: '2025-13-45' }))).toMatchObject({ from: null, to: null });
  });

  it('clamps the box, fixes swapped latitudes and validates the country code', () => {
    const f = normalizePlan(plan({ area: { name: 'x', south: 95, west: -200, north: -10, east: 10 }, country: 'br' }));
    expect(f.area).toEqual({ south: -10, north: 90, west: -180, east: 10 });
    expect(f.country).toBe('BR');
    expect(normalizePlan(plan({ country: 'Brazil' })).country).toBeNull();
  });

  it('ignores keywords without a topic and caps the term lists', () => {
    expect(normalizePlan(plan({ keywords: ['storm'] })).keywords).toEqual([]);
    const f = normalizePlan(plan({ topic: 'bad weather', keywords: ['Storm', 'storm', 'x', ...Array.from({ length: 20 }, (_, i) => `word${i}`)] }));
    expect(f.keywords[0]).toBe('storm');
    expect(f.keywords).toHaveLength(12);
  });

  it('keeps only a positive whole minimum of deaths', () => {
    expect(normalizePlan(plan({ minFatalities: 0 })).minFatalities).toBeNull();
    expect(normalizePlan(plan({ minFatalities: 2.7 })).minFatalities).toBe(2);
  });
});

describe('buildSearchQuery', () => {
  it('binds every value as a parameter, never in the SQL text', () => {
    const f = normalizePlan(plan({ area: MINAS, country: 'BR', dateFrom: '2025-01-01', dateTo: '2026-01-01', aircraft: ["o'brien%"] }));
    const q = buildSearchQuery(f, { useKeywords: true });
    expect(q.text).not.toContain("o'brien");
    expect(q.values).toContain('%o\'brien\\%%');
    expect(q.values).toContain('BR');
    expect(q.text).toContain('a.lng BETWEEN');
    // Placeholders are numbered in order.
    expect(q.text).toContain(`$${q.values.length}`);
  });

  it('handles a box across the antimeridian', () => {
    const f = normalizePlan(plan({ area: { name: 'Fiji', south: -21, west: 176, north: -12, east: -178 } }));
    expect(buildSearchQuery(f, { useKeywords: true }).text).toMatch(/a\.lng >= \$\d+ OR a\.lng <= \$\d+/);
  });

  it('matches keywords in titles only when asked to', () => {
    const f = normalizePlan(plan({ topic: 'bad weather', keywords: ['storm'] }));
    expect(buildSearchQuery(f, { useKeywords: true }).text).toContain('lower(r.title) LIKE');
    expect(buildSearchQuery(f, { useKeywords: false }).text).not.toContain('lower(r.title) LIKE');
  });
});

describe('memory', () => {
  const turn = (i: number): MemoryTurn => ({ question: `q${i}`, plan: plan({ dateFrom: `20${10 + i}-01-01` }) });

  it('replays only the last turns, as user question + assistant plan', () => {
    const history = Array.from({ length: 7 }, (_, i) => turn(i));
    const messages = memoryMessages(history);
    expect(messages).toHaveLength(MAX_TURNS * 2);
    expect(messages[0]).toEqual({ role: 'user', content: 'q3' });
    expect(messages[1]!.role).toBe('assistant');
    expect(JSON.parse(messages[1]!.content as string).dateFrom).toBe('2013-01-01');
  });

  it('serialises a plan the same way whatever the key order it came in', () => {
    const a = memoryMessages([turn(1)])[1]!.content;
    const reordered = Object.fromEntries(Object.entries(turn(1).plan).reverse()) as SearchPlan;
    expect(memoryMessages([{ question: 'q1', plan: reordered }])[1]!.content).toBe(a);
  });
});

const candidate = (id: number, t: number, fatalities: number | null): Candidate => ({
  id, lat: -19.9, lng: -43.9, fatalities, t, location: 'Belo Horizonte', country: 'BR', aircraft: null,
});

describe('pickContext', () => {
  it('keeps the deadliest half and fills with the most recent', () => {
    const list = Array.from({ length: 30 }, (_, i) => candidate(i, 1000 - i, i === 29 ? 50 : 0));
    const picked = pickContext(list, 4);
    expect(picked.map((c) => c.id)).toContain(29);
    expect(picked.map((c) => c.id)).toContain(0);
    expect(picked).toHaveLength(4);
  });
});

/** Database fake: the candidate query returns `rows`, the titles query returns one title per id. */
function fakeDb(rows: Candidate[], opts: { vectors?: Record<number, number[]>; lexicalIds?: number[] } = {}): Db {
  return {
    query: vi.fn(async (text: string, values: unknown[]) => {
      if (text.includes('FROM accident_embeddings')) {
        const ids = values.slice(1) as number[];
        return { rows: ids.filter((id) => opts.vectors?.[id]).map((id) => ({ accident_id: id, vector: encodeVector(Float32Array.from(opts.vectors![id]!)) })) };
      }
      if (text.includes('FROM articles\n')) return { rows: values.map((id) => ({ accident_id: id, title: `Plane crash ${id}` })) };
      // The candidate query: with the title EXISTS clause it is the keyword (lexical) query.
      if (text.includes('lower(r.title) LIKE')) return { rows: rows.filter((r) => opts.lexicalIds?.includes(r.id)) };
      return { rows };
    }),
  } as unknown as Db;
}

const fakeModel = (p: SearchPlan, answer = { answer: 'Two accidents.', citedIds: [1, 999] }): SearchModel => ({
  interpret: vi.fn(async () => p),
  answer: vi.fn(async () => answer),
});

describe('searchAccidents', () => {
  it('queries with the plan and keeps only citations of retrieved accidents', async () => {
    const model = fakeModel(plan({ area: MINAS, country: 'BR' }));
    const res = await searchAccidents({ db: fakeDb([candidate(1, 2000, 2), candidate(2, 1000, null)]), model, now: () => new Date('2026-12-08T10:00:00Z') }, 'acidentes em Minas', []);
    expect(model.interpret).toHaveBeenCalledWith('acidentes em Minas', [], '2026-12-08');
    expect(res).toMatchObject({ supported: true, total: 2, answer: 'Two accidents.', citedIds: [1] });
    expect(res.markers[1]).toEqual([2, -19.9, -43.9, -1, 1000]);
  });

  it('does not search when the question is off-topic', async () => {
    const db = fakeDb([]);
    const res = await searchAccidents({ db, model: fakeModel(plan({ intent: 'unsupported' })) }, 'write me a poem', []);
    expect(res.supported).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('still returns the markers when the answer step fails', async () => {
    const model = fakeModel(plan({}));
    vi.mocked(model.answer).mockRejectedValue(new SearchModelError('x', 'max_tokens'));
    const res = await searchAccidents({ db: fakeDb([candidate(1, 1, 0)]), model }, 'crashes', []);
    expect(res).toMatchObject({ total: 1, answer: null, citedIds: [] });
  });
});

describe('semantic retrieval', () => {
  const topicPlan = plan({ topic: 'bad weather', keywords: ['storm'] });
  const embedder: Embedder = { model: 'm', embed: vi.fn(async () => [Float32Array.from([1, 0])]) };
  const rows = [candidate(1, 3000, 0), candidate(2, 2000, 0), candidate(3, 1000, 0), candidate(4, 500, 0)];
  // 1: close to the topic; 2: far; 3: far but a keyword hit; 4: no vector, no keyword.
  const vectors = { 1: [0.9, 0.1], 2: [0, 1], 3: [0.1, 1] };

  it('keeps accidents close to the topic or with a keyword hit, best first', async () => {
    const res = await searchAccidents({ db: fakeDb(rows, { vectors, lexicalIds: [3] }), model: fakeModel(topicPlan), embedder }, 'crashes in storms', []);
    expect(res.markers.map(([id]) => id)).toEqual([1, 3]);
    expect(embedder.embed).toHaveBeenCalledWith(['bad weather']);
  });

  it('falls back to keywords when the embedder fails, and uses keywords alone without one', async () => {
    const broken: Embedder = { model: 'm', embed: async () => { throw new Error('AI down'); } };
    const db = fakeDb(rows, { vectors, lexicalIds: [3] });
    expect((await searchAccidents({ db, model: fakeModel(topicPlan), embedder: broken }, 'q', [])).markers.map(([id]) => id)).toEqual([3]);
    expect((await searchAccidents({ db, model: fakeModel(topicPlan) }, 'q', [])).markers.map(([id]) => id)).toEqual([3]);
  });

  it('ignores the embedder when the question has no topic', async () => {
    const embed = vi.fn();
    const res = await searchAccidents({ db: fakeDb(rows), model: fakeModel(plan({})), embedder: { model: 'm', embed } }, 'q', []);
    expect(res.total).toBe(4);
    expect(embed).not.toHaveBeenCalled();
  });
});

describe('POST /api/search', () => {
  const reader = {} as AccidentReader;
  const post = (api: ReturnType<typeof createApi>, body: unknown, headers: Record<string, string> = {}) =>
    api.request('/api/search', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  const result = { plan: EMPTY, supported: true, total: 0, markers: [], answer: null, citedIds: [] };

  it('answers 503 without an LLM key', async () => {
    const res = await post(createApi(reader), { question: 'acidentes em 2025' });
    expect(res.status).toBe(503);
  });

  it('validates the body and passes question and history through', async () => {
    const search: SearchPort = { run: vi.fn(async () => result) };
    const api = createApi(reader, undefined, { search });
    expect((await post(api, { question: 'x' })).status).toBe(400);
    expect((await post(api, { question: 'a'.repeat(301) })).status).toBe(400);
    expect((await post(api, { question: 'ok?', history: [{ question: 'q', plan: { intent: 'drop tables' } }] })).status).toBe(400);
    const history = [{ question: 'acidentes em Minas', plan: plan({ area: MINAS }) }];
    const res = await post(api, { question: '  e em 2024?  ', history });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(search.run).toHaveBeenCalledWith('e em 2024?', history);
  });

  it('limits searches per caller', async () => {
    const allow = vi.fn(async () => false);
    const api = createApi(reader, undefined, { search: { run: vi.fn(async () => result), allow } });
    const res = await post(api, { question: 'acidentes hoje' }, { 'cf-connecting-ip': '203.0.113.9' });
    expect(res.status).toBe(429);
    expect(allow).toHaveBeenCalledWith('203.0.113.9');
  });

  it('maps model failures to 422 (refusal) and 502 (anything else)', async () => {
    const failing = (reason: string) =>
      createApi(reader, undefined, { search: { run: async () => { throw new SearchModelError('x', reason); } }, logError: () => {} });
    expect((await post(failing('refusal'), { question: 'acidentes hoje' })).status).toBe(422);
    expect((await post(failing('max_tokens'), { question: 'acidentes hoje' })).status).toBe(502);
  });
});

describe('claudeSearchModel', () => {
  /** A client whose fetch returns one canned Messages API response and records the request. */
  function clientReturning(body: object) {
    const requests: Record<string, unknown>[] = [];
    const client = new Anthropic({
      apiKey: 'test',
      fetch: (async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    return { client, requests };
  }
  const message = (text: string, stop_reason = 'end_turn') => ({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason, stop_sequence: null,
    content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 },
  });

  it('sends structured output, memory and today, and parses the plan', async () => {
    const expected = plan({ dateFrom: '2024-01-01', dateTo: '2025-01-01', area: MINAS, country: 'BR' });
    const { client, requests } = clientReturning(message(JSON.stringify(expected)));
    const model = claudeSearchModel({ apiKey: 'test', client });
    const history = [{ question: 'acidentes em Minas em 2025', plan: plan({ area: MINAS }) }];
    expect(await model.interpret('e no ano anterior?', history, '2026-12-08')).toEqual(expected);
    const req = requests[0]!;
    expect(req.model).toBe('claude-opus-5-5');
    expect((req.output_config as { format: { type: string } }).format.type).toBe('json_schema');
    expect(req.fallbacks).toBe('default');
    const messages = req.messages as { role: string; content: string }[];
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[2]!.content).toContain('Today is 2026-12-08.');
  });

  it('raises a typed error on a refusal', async () => {
    const { client } = clientReturning(message('', 'refusal'));
    await expect(claudeSearchModel({ apiKey: 'test', client }).answer('q', 0, [])).rejects.toMatchObject({ reason: 'refusal' });
  });
});

describe('search evals', async () => {
  const { inBox, scoreItem, summarize } = await import('../src/evals/lib.js');
  const { readFileSync } = await import('node:fs');
  const items = JSON.parse(readFileSync(new URL('../evals/search.json', import.meta.url), 'utf8')) as import('../src/evals/lib.js').SearchEvalItem[];

  it('has unique ids and well-formed expectations', () => {
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    for (const i of items) expect(['search', 'unsupported']).toContain(i.expected.intent);
  });

  it('scores the box by the points it must and must not contain, across the antimeridian too', () => {
    const fiji = { name: 'Fiji', south: -21, west: 176, north: -12, east: -178 };
    expect(inBox(fiji, [-18.14, 178.44])).toBe(true);
    expect(inBox(fiji, [-18.14, 170])).toBe(false);
    const item = items.find((i) => i.id === 'pt-state-year')!;
    const good = plan({ area: MINAS, country: 'BR', dateFrom: '2025-01-01', dateTo: '2026-01-01' });
    expect(scoreItem(item, good)).toEqual({ intent: true, period: true, country: true, area: true });
    const tooWide = plan({ ...good, area: { ...MINAS, south: -25, west: -48 } });
    expect(scoreItem(item, tooWide).area).toBe(false);
    expect(summarize([scoreItem(item, good), scoreItem(item, tooWide)]).items).toEqual({ pass: 1, total: 2 });
  });
});

describe('search eval runner', async () => {
  const { runSearchEval, selectItems } = await import('../src/evals/lib.js');
  const item = (id: string, validated: boolean) => ({
    id, input: { question: id, today: '2026-12-08' }, expected: { intent: 'search' as const, country: 'BR' }, metadata: { validated },
  });

  it('scores validated items, counting a model error as a failure', async () => {
    const items = [item('a', true), item('b', true), item('c', false)];
    expect(selectItems(items, {}).map((i) => i.id)).toEqual(['a', 'b']);
    expect(selectItems(items, { all: true, only: ['c'] }).map((i) => i.id)).toEqual(['c']);
    const model: SearchModel = {
      interpret: vi.fn(async (q: string) => {
        if (q === 'b') throw new Error('boom');
        return plan({ country: 'BR' });
      }),
      answer: vi.fn(),
    };
    const lines: string[] = [];
    const res = await runSearchEval(selectItems(items, {}), model, (l) => lines.push(l));
    expect(res.passRate).toBe(0.5);
    expect(lines).toContain('PASS a');
    expect(lines).toContain('ERROR b: boom');
  });
});

describe('searchFor', async () => {
  const { searchFor } = await import('../src/search/wiring.js');
  const db = fakeDb([]);

  it('is off without a key, and limits through the rate limit binding', async () => {
    expect(searchFor(db, {})).toBeUndefined();
    const limiter = { limit: vi.fn(async () => ({ success: false })) };
    const port = searchFor(db, { ANTHROPIC_API_KEY: 'k' }, limiter)!;
    expect(await port.allow!('1.2.3.4')).toBe(false);
    expect(limiter.limit).toHaveBeenCalledWith({ key: '1.2.3.4' });
    expect(searchFor(db, { ANTHROPIC_API_KEY: 'k' })!.allow).toBeUndefined();
  });
});
